import { isAppRequest } from '@/lib/appMode';
import { isAdLanding } from '@/lib/adLanding';
import FilterBar from '@/components/FilterBar';
import ActiveFilterChips from '@/components/ActiveFilterChips';
import ListingsSplitView from '@/components/ListingsSplitView';
import ResultsHeader from '@/components/ResultsHeader';
import NewSinceLastVisit from '@/components/NewSinceLastVisit';
import ListingsEmptyState from '@/components/ListingsEmptyState';
import FloatingControlBar from '@/components/FloatingControlBar';
import SearchTracker from '@/components/SearchTracker';
import { feedRequestHref } from '@/lib/guestRequestRules';
import { getListings } from '@/lib/listings';
import { completeExactBatch } from '@/lib/listingsFeed';
import { FEED_PAGE_SIZE } from '@/lib/listingsFeedCursor';
import {
  cachedCommuneShowcase,
  cachedPopularCommunes,
  cachedPriceRange,
  cachedPropertyTypeFacets,
} from '@/lib/listingsCached';
import { getLocationHierarchySafe } from '@/lib/locations';
import { parseListingsSearchParams } from '@/lib/searchQuery';
import { getPublicCities, publicVille } from '@/lib/publicCities';
import { DEFAULT_CITY, isAllCities, searchCityOf } from '@/lib/cities';
import { PROPERTY_TYPE_PLURAL_KEYS } from '@/lib/constants';
import { getT } from '@/lib/i18n/server';
import { MAP_BOUNDS_PARAMS } from '@/lib/mapViewport';
import { hrefWithoutKeys } from '@/lib/urlParams';
import { distanceKm } from '@/lib/mapViewport';
import { KINSHASA_COMMUNE_CENTROIDS } from '@/lib/geocoding';
import { seoPathForParams } from '@/lib/seoPages';
import { landmarkPoint, listingDistanceKm } from '@/lib/landmarks';

/** Filters worth logging as "a search" (sort/view/page are not). */
const SEARCH_LOG_KEYS = [
  'transaction_type', 'commune', 'communes', 'quartier', 'radius', 'property_type', 'parcelle_subtype',
  'price_min', 'price_max', 'beds_min', 'bath_min', 'deposit_max', 'deposit_range', 'lease_term', 'plot_min', 'plot_max', 'amenities', 'q', 'reference',
];

/**
 * Communes that have listings, nearest to the one searched first, each with
 * its distance — the empty state's escape routes. Distances are between real
 * geocoded commune centres (KINSHASA_COMMUNE_CENTROIDS), rounded, never below
 * 1 km. Without a searched commune, the busiest communes as before.
 */
function communesByDistance(allCommunes, from, limit = 6) {
  const origin = from ? KINSHASA_COMMUNE_CENTROIDS[from] : null;
  if (!origin) return allCommunes.slice(0, limit);
  return allCommunes
    .filter(({ commune }) => commune !== from && KINSHASA_COMMUNE_CENTROIDS[commune])
    .map((row) => ({ ...row, km: Math.max(1, Math.round(distanceKm(origin, KINSHASA_COMMUNE_CENTROIDS[row.commune]))) }))
    .sort((a, b) => a.km - b.km || b.count - a.count)
    .slice(0, limit);
}

/**
 * Search results are a tool, not a page Google should rank on its own: a
 * filter combination that a landing page already covers
 * (?transaction_type=location&commune=Gombe) names that page as canonical;
 * the bare /listings is indexable; anything narrower (budget, quartier, map
 * box, page 2) is noindex but followed, so its listing links still count.
 * lib/seoPages.js seoPathForParams.
 */
export async function generateMetadata({ searchParams }) {
  const params = await searchParams;
  const t = await getT();
  const landing = seoPathForParams(params);
  const hasFilters = Object.entries(params).some(([k, v]) => v && !['sort', 'view'].includes(k) && !k.startsWith('utm_'));
  // A city search (CityPicker, ?ville=) is titled for that city, so a shared
  // Goma link previews as "Immobilier à Goma" on WhatsApp. Next replaces a
  // nested openGraph object rather than merging it, so the card carries its
  // own image (the same one app/layout.js uses).
  const city = await publicVille(Array.isArray(params.ville) ? params.ville[0] : params.ville);
  // "Toutes les villes" (ville=toutes) takes the generic branch: noindex, as
  // any filtered search that matches no landing page.
  if (city && !isAllCities(city)) {
    const title = t('site.cityMetaTitle', { city });
    const description = t('site.cityMetaDescription', { city });
    return {
      title,
      description,
      openGraph: { title, description, type: 'website', images: [{ url: CITY_SHARE_IMAGE, width: 1200, height: 630, alt: title }] },
      twitter: { card: 'summary_large_image', title, description, images: [CITY_SHARE_IMAGE] },
      // A city's landing page (/location/lubumbashi) is the canonical when
      // the filters match one exactly, like a Kinshasa commune's.
      alternates: { canonical: landing || `/listings?ville=${encodeURIComponent(city)}` },
      robots: landing ? undefined : { index: false, follow: true },
    };
  }
  return {
    title: `${t('breadcrumb.listings')} — ${t('site.metaTitle')}`,
    alternates: { canonical: landing || '/listings' },
    robots: !hasFilters || landing ? undefined : { index: false, follow: true },
  };
}

/** app/layout.js's OG_IMAGE — the share card a city search previews with. */
const CITY_SHARE_IMAGE = '/og-image.png?v=2';

export default async function ListingsPage({ searchParams }) {
  const params = await searchParams;

  const page = Math.max(Number.parseInt(params.page, 10) || 1, 1);
  const limit = FEED_PAGE_SIZE;
  const offset = (page - 1) * limit;

  const filters = { ...parseListingsSearchParams(params), sort: params.sort };
  // A city that is not public yet (lib/publicCities.js) is no city: the page
  // shows Kinshasa, as it does for every link without one.
  filters.ville = await publicVille(filters.ville);
  const publicCities = await getPublicCities();
  // The city the results are in: `ville`, else the searched commune's city
  // (lib/listings.js buildFilters reads it the same way). A commune link such
  // as the homepage's "Lubumbashi" chip carries no `ville`, and the picker,
  // heading and suggestions must still say Lubumbashi, not Kinshasa.
  const searchCity = searchCityOf(filters);

  // The hierarchy comes from the engine and only feeds the filter bar, so a
  // failure there degrades the filters rather than 500-ing a page whose
  // actual results come from Postgres. Communes then fall back to the ones
  // the database can prove have approved listings.
  const [
    hierarchy,
    { total, count, data, locationRelaxed, relaxedFromCommune, requestedRadius, radiusExpanded, effectiveRadius, mapArea, relaxation },
    communeCounts,
    showcase,
    { maxPrice },
  ] = await Promise.all([
    getLocationHierarchySafe(),
    // allowRelax: an empty exact search falls back to the closest real
    // alternatives, each step named in `relaxation` (lib/listings.js
    // relaxSearch) and shown by ResultsHeader.
    getListings({ ...filters, limit, offset, allowRelax: true, agencyCap: true }),
    // Counts, showcase and price ceiling: 60-second copies. The results
    // above are always live.
    cachedPopularCommunes(24),
    cachedCommuneShowcase(24),
    cachedPriceRange(),
  ]);
  // The searched city's counts: the feed below is that one city.
  const propertyTypes = await cachedPropertyTypeFacets(searchCity);

  // "Près de UPN": each card says how far it is from the landmark, from the
  // listing's own stored point only (lib/landmarks.js).
  const nearPoint = landmarkPoint(params.commune, params.near);
  const withNearDistance = (rows) =>
    nearPoint && Array.isArray(rows)
      ? rows.map((row) => ({ ...row, near_distance_km: listingDistanceKm(row, nearPoint), near_label: params.near }))
      : rows;

  // The endless feed (lib/listingsFeed.js): where the next batch starts, and
  // — when the exact results run out in this first batch — the first nearby
  // listings under them. A failure there only ends the feed early.
  const feed = await completeExactBatch(
    filters,
    { total, count, mapArea, relaxation, locationRelaxed, radiusExpanded },
    offset,
    limit,
  ).catch((err) => {
    console.error(`[listings] feed continuation unavailable: ${err.message}`);
    return { similar: null, next: null };
  });

  const popularCommunes = communeCounts.slice(0, 6);
  const nearbyCommunes = communesByDistance(communeCounts, params.commune);

  // One line per search in the web process log — what people look for and
  // which searches come back empty. Structured filters only (what the URL
  // carries), no visitor identifier. Read with
  // `pm2 logs lukka-place-web --lines 5000 --nostream | grep '\[search\]'`.
  // The same search, recorded where it can be queried (search_events, via the
  // visitor's own beacon so bots and prefetches drop out — see
  // components/SearchTracker.js). `resultCount` is what matched EXACTLY: a
  // relaxed search that fell back to alternatives matched nothing, and that
  // zero is the unmet demand the market data is for.
  // An ad landing is not a search the visitor made (2026-11-21): from 11-19
  // the Facebook ads' filtered landing URL logged one "search" per paid
  // visitor and sent a Meta "Search" event for each. A URL carrying ad
  // parameters is skipped; FilterBar rebuilds the URL without them, so the
  // visitor's own next search is recorded as before.
  const adLanding = isAdLanding(params);
  const trackedSearch =
    page === 1 && !mapArea && !adLanding && SEARCH_LOG_KEYS.some((key) => params[key])
      ? {
          transactionType: params.transaction_type || null,
          communes: [filters.commune, ...(filters.communes || [])].filter(Boolean),
          quartier: params.quartier || null,
          propertyType: params.property_type || null,
          bedsMin: params.beds_min || null,
          priceMin: params.price_min || null,
          priceMax: params.price_max || null,
          amenities: filters.amenities,
          q: params.q || null,
          resultCount: !relaxation && !locationRelaxed && !radiusExpanded ? total : 0,
        }
      : null;

  if (page === 1 && !mapArea && SEARCH_LOG_KEYS.some((key) => params[key])) {
    const logged = {};
    for (const key of SEARCH_LOG_KEYS) if (params[key]) logged[key] = String(params[key]).slice(0, 120);
    console.log(
      `[search] ${JSON.stringify({
        ...logged,
        total,
        exact: !relaxation && !locationRelaxed && !radiusExpanded,
        relaxed: relaxation ? Object.keys(relaxation) : undefined,
        landing: adLanding || undefined,
      })}`,
    );
  }

  const { locations } = hierarchy;
  const communes = hierarchy.communes.length > 0 ? hierarchy.communes : showcase.map((c) => c.commune);

  // The results are the map's visible area (the visitor moved the map). The
  // location filters are still in the URL — clearing the area returns to them.
  const clearAreaHref = mapArea ? hrefWithoutKeys(params, [...MAP_BOUNDS_PARAMS, 'page']) : null;
  const isMapView = params.view === 'map';
  // The plural form is dictionary copy ("Appartements" / "Apartments"); the
  // facet fallback is a real category name out of the database, so it is used
  // verbatim in either language.
  const t = await getT();
  // Inside the store app: app cards, and the floating bar above the tab bar.
  const app = await isAppRequest();
  const pluralKey = params.property_type ? PROPERTY_TYPE_PLURAL_KEYS[params.property_type] : undefined;
  const propertyTypeLabel = params.property_type
    ? (pluralKey ? t(pluralKey) : undefined) ||
      propertyTypes.find((o) => o.value === params.property_type)?.label
    : undefined;

  return (
    <div>
      {trackedSearch ? <SearchTracker search={trackedSearch} /> : null}
      {/* Hidden on mobile once the immersive fullscreen map takes over
          (see ListingsSplitView's map wrapper) — FilterBar sticks at z-40,
          above the map's z-30, so left visible it would float on top of
          the map rather than being replaced by it. MobileMapChrome carries
          its own compact search/filter trigger for that mode instead.
          Desktop is unaffected: the split view always shows both panes
          there regardless of isMapView. */}
      {/* The app on a phone, list view: FilterBar is the screen's top bar.
          `display: contents` lets it stick to the page (a sticky box cannot
          leave its parent, and this one is only as tall as the bar), and
          `data-app-results` is what hides AppTopBar under it (globals.css). */}
      <div
        className={isMapView ? 'hidden lg:block' : app ? 'max-lg:contents' : ''}
        data-app-results={app && !isMapView ? '' : undefined}
      >
        <FilterBar
          locations={locations}
          propertyTypes={propertyTypes}
          initialTotal={total}
          priceCeiling={maxPrice}
          cities={publicCities}
          appMode={app}
          defaults={{
            ville: filters.ville,
            searchCity,
            transactionType: params.transaction_type,
            commune: params.commune,
            communes: params.communes,
            quartier: params.quartier,
            radius: params.radius,
            propertyType: params.property_type,
            parcelleSubtype: params.parcelle_subtype,
            priceMin: params.price_min,
            priceMax: params.price_max,
            bedsMin: params.beds_min,
            bedsMax: params.beds_max,
            bathMin: params.bath_min,
            depositMax: params.deposit_max,
            depositRange: params.deposit_range,
            leaseTerm: params.lease_term,
            plotMin: params.plot_min,
            plotMax: params.plot_max,
            // Same comma-separated-string -> array parsing as lib/searchQuery.js's
            // parseListingsSearchParams (kept in step with it manually since this
            // object is FilterBar's *initial client state* seed, not the query
            // options passed to getListings()).
            amenities: params.amenities ? params.amenities.split(',').filter(Boolean) : [],
            search: params.q,
            near: params.near,
            sort: params.sort,
            view: params.view,
          }}
        />
      </div>

      {/* hidden lg:block, unconditionally now — this used to be visible on
          mobile in list view (only map view hid it there), per an explicit
          "no chip row above the mobile feed, active filters live in
          FilterModal only" instruction. Desktop is unaffected: it always
          showed this regardless of isMapView, and still does. */}
      <div className="hidden lg:block">
        <ActiveFilterChips params={params} propertyTypeLabel={propertyTypeLabel} />
      </div>

      {/* pb-28 below lg clears FloatingControlBar, which floats over the
          last card and the pagination on a phone. pt-3 keeps the first card
          close to the top of the screen; desktop keeps its own spacing. */}
      <div className="mx-auto max-w-[1600px] px-4 pb-28 pt-3 sm:px-6 sm:pt-6 lg:px-8 lg:pb-8">
        <div className={isMapView ? 'hidden lg:block' : ''}>
          {/* "N nouveaux biens depuis votre dernière visite" — client-only,
              nothing on a first visit or when nothing is new. */}
          <NewSinceLastVisit className="mb-3 sm:mb-4" />
          <ResultsHeader
            total={total}
            commune={params.commune}
            communes={filters.communes}
            city={searchCity}
            quartier={params.quartier}
            transactionType={params.transaction_type}
            propertyTypeLabel={propertyTypeLabel}
            locationRelaxed={locationRelaxed}
            relaxedFromCommune={relaxedFromCommune}
            citywide={params.radius === 'citywide'}
            communeWide={params.radius === 'commune'}
            radiusExpanded={radiusExpanded}
            requestedRadius={requestedRadius}
            effectiveRadius={effectiveRadius}
            mapArea={Boolean(mapArea)}
            clearAreaHref={clearAreaHref}
            relaxation={relaxation}
            requestHref={feedRequestHref(params)}
            appMode={app}
          />
        </div>

        {/* An empty map area keeps the split view: the map is how the visitor
            gets out of it, and the full empty state would take it away. */}
        {count === 0 && !mapArea ? (
          <ListingsEmptyState
            // Inside another city (?ville=), Kinshasa's communes are no suggestion.
            popularCommunes={searchCity !== DEFAULT_CITY ? [] : nearbyCommunes}
            params={params}
            propertyTypeLabel={propertyTypeLabel}
            // The no-account request form's commune list (Kinshasa's, like the filters).
            communes={searchCity !== DEFAULT_CITY ? [] : communes}
          />
        ) : (
          <ListingsSplitView
            listings={withNearDistance(data)}
            isMapView={isMapView}
            page={page}
            params={params}
            popularCommunes={popularCommunes}
            communes={communes}
            clearAreaHref={clearAreaHref}
            similar={feed.similar ? { ...feed.similar, listings: withNearDistance(feed.similar.listings) } : null}
            nextCursor={feed.next}
            propertyTypes={propertyTypes}
            appMode={app}
          />
        )}
      </div>

      {/* List mode only — the mobile fullscreen map already has its own
          bottom-center floating control at this exact position
          (MobileMapBar.js's "← Liste" button). Rendered on an empty
          search too: its alert is the phone's only way to ask for one. */}
      {!isMapView ? <FloatingControlBar hasResults={count > 0} aboveTabBar={app} /> : null}
    </div>
  );
}
