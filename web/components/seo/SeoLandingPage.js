import { Fragment, cache } from 'react';
import Link from '@/components/LocaleLink';
import { notFound } from 'next/navigation';
import { ArrowRight } from 'lucide-react';
import Breadcrumb from '@/components/Breadcrumb';
import PropertyCard from '@/components/PropertyCard';
import JsonLd from '@/components/seo/JsonLd';
import { getListings, getListingStats } from '@/lib/listings';
import { cachedSeoFacets } from '@/lib/listingsCached';
import { getT, getUrlLocale, localizedAlternates } from '@/lib/i18n/server';
import { formatPrice, frNumber } from '@/lib/format';
import { SITE_URL, ICON_STROKE_WIDTH } from '@/lib/constants';
import { KINSHASA_COMMUNE_CENTROIDS } from '@/lib/geocoding';
import { distanceKm } from '@/lib/mapViewport';
import { GUIDES } from '@/lib/guides';
import { DEFAULT_CITY, provinceOfCity } from '@/lib/cities';
import { localizeHref } from '@/lib/localePaths';
import { listingPath } from '@/lib/listingSlug';
import { listingImages } from '@/lib/listingView';
import { cachedPriceGuides } from '@/lib/browseFeatures';
import { guidesForCommune } from '@/lib/priceGuideSeo';
import {
  SEO_PROPERTY_TYPES,
  OVERLAY_PROPERTY_TYPES,
  SEO_TRANSACTIONS,
  SEO_CITIES,
  facetCity,
  landingIndexable,
  landingPageHref,
  landingPageNumber,
  landingTitleTypes,
  LANDING_PAGE_SIZE,
  budgetLinks,
  listingsHrefFor,
  parseSeoSegments,
  seoPath,
  typeSlugFor,
} from '@/lib/seoPages';

/** A median drawn from fewer listings than this is not shown — same floor as the market benchmarks. */
const MIN_MEDIAN_SAMPLE = 5;

const base = SITE_URL.replace(/\/+$/, '');

/**
 * An all-types page is named after the kinds it really lists ("Maisons et
 * appartements à louer à Limete", lib/seoPages.js landingTitleTypes); a typed
 * page after its type; the generic "Biens immobiliers" only when no kind has
 * enough listings to name.
 */
function typeLabel(page, t, facets) {
  if (page.typeSlug) return t(SEO_PROPERTY_TYPES[page.typeSlug].pluralKey);
  const kinds = landingTitleTypes(page, facets).map((value) => t(SEO_PROPERTY_TYPES[typeSlugFor(value)].pluralKey));
  if (kinds.length === 0) return t('seo.allTypes');
  if (kinds.length === 1) return kinds[0];
  // French sentence case lowers the second noun; English Title Case keeps it.
  const second = t.locale === 'en' ? kinds[1] : kinds[1].charAt(0).toLowerCase() + kinds[1].slice(1);
  return t('seo.typesPair', { first: kinds[0], second });
}

/** A landing page's own heading, for links to it from elsewhere (listing pages). */
export function landingHeadingFor(page, t, facets = []) {
  return labels(page, t, facets).heading;
}

/** 300 → "300" / "1 000" (fr) or "1,000" (en): the amount in a budget label. */
function budgetAmount(amount, t) {
  return Number(amount).toLocaleString(t.locale === 'en' ? 'en-US' : 'fr-FR');
}

/** "… à Limete" + a budget → "… à Limete à moins de 300 $ par mois" (lib/rentBudget.js). */
function withBudget(text, page, t) {
  return page.budget ? t('seo.budgetUnder', { heading: text, amount: budgetAmount(page.budget, t) }) : text;
}

function labels(page, t, facets = []) {
  const type = typeLabel(page, t, facets);
  const transaction = t(SEO_TRANSACTIONS[page.transaction].labelKey);
  const place = page.commune ? (page.commune === 'Kinshasa' ? t('seo.communeKinshasa') : page.commune) : page.city || t('seo.city');
  const baseHeading = t('seo.heading', { type, transaction, place });
  const heading = withBudget(baseHeading, page, t);
  const lowerType = type.charAt(0).toLowerCase() + type.slice(1);
  const headingLower = withBudget(t('seo.headingLower', { type: lowerType, transaction, place }), page, t);
  return { type, transaction, place, heading, headingLower, baseHeading };
}

/**
 * One set of reads per request: generateMetadata and the page both call this
 * with the same key, and React's per-request cache runs it once.
 */
const loadPage = cache(async (transaction, slugKey, pageNumber = 1) => {
  const page = parseSeoSegments(transaction, slugKey ? slugKey.split('/') : []);
  if (!page || !pageNumber) return null;
  // ville only on another city's page: without it a feed runs in Kinshasa.
  // monthlyRentMax: a budget page (lib/rentBudget.js) — monthly rent at or under it.
  const filters = { transactionType: page.transactionType, propertyType: page.propertyType, commune: page.commune, ville: page.city, monthlyRentMax: page.budget };
  const [stats, results, facets, priceGuides] = await Promise.all([
    getListingStats(filters),
    getListings({ ...filters, limit: LANDING_PAGE_SIZE, offset: (pageNumber - 1) * LANDING_PAGE_SIZE, sort: 'complete' }),
    cachedSeoFacets().catch(() => []),
    // The commune's price-guide pages (2026-11-21): only slugs that exist.
    cachedPriceGuides(),
  ]);
  const pages = Math.max(1, Math.ceil((stats.total || 0) / LANDING_PAGE_SIZE));
  // Page 2+ past the last page is not a page (a 404, never page 1 again).
  if (pageNumber > pages) return null;
  return { page, filters, stats, listings: results.data, facets, priceGuides, pageNumber, pages };
});

async function slugKeyOf(params) {
  const { slug } = await params;
  return (slug || []).join('/');
}

async function pageNumberOf(searchParams) {
  const sp = (await searchParams) || {};
  return landingPageNumber(sp.page);
}

/** Every alternate URL of page N carries ?page=N (each page is its own canonical). */
function paginateAlternates(alternates, n) {
  if (n <= 1) return alternates;
  const withPage = (href) => landingPageHref(href, n);
  return {
    ...alternates,
    canonical: withPage(alternates.canonical),
    ...(alternates.languages
      ? { languages: Object.fromEntries(Object.entries(alternates.languages).map(([k, v]) => [k, withPage(v)])) }
      : {}),
  };
}

export async function seoLandingMetadata(transaction, params, searchParams) {
  const data = await loadPage(transaction, await slugKeyOf(params), await pageNumberOf(searchParams));
  if (!data) return {};
  const { page, pageNumber } = data;
  const { total } = data.stats;
  const t = await getT();
  const { heading, baseHeading } = labels(page, t, data.facets);
  const path = seoPath(page);
  const description = total > 0
    ? t('seo.metaDescription', { count: total, heading })
    : t('seo.metaDescriptionNone', { heading });
  // "Maisons et appartements à louer à Limete, Kinshasa · 162 annonces": the
  // words people type first, then the city the searcher names, then a count
  // no competitor's title carries. A commune of Kinshasa adds the city.
  const where = page.commune && page.commune !== 'Kinshasa' ? withBudget(t('seo.titleInKinshasa', { heading: baseHeading }), page, t) : heading;
  const baseTitle = total > 0 ? t('seo.metaTitleListed', { heading: where, count: total }) : t('seo.metaTitle', { heading });
  const title = pageNumber > 1 ? t('seo.metaTitlePage', { title: baseTitle, page: pageNumber }) : baseTitle;
  // A link shared on WhatsApp or Facebook shows a photo: the first listing on
  // the page that has one (2026-11-21; it showed none before). Nothing when no
  // listing has a photo — the site's default card applies.
  const cover = (data.listings || []).map((l) => listingImages(l)[0]).find(Boolean) || null;
  return {
    title,
    description,
    alternates: paginateAlternates(await localizedAlternates(path), pageNumber),
    // An empty page, or a type in one place with fewer than
    // MIN_NARROW_LANDING_LISTINGS, is thin content: kept out of the index,
    // still followed so its links count (lib/seoPages.js landingIndexable).
    robots: landingIndexable(page, total) ? undefined : { index: false, follow: true },
    openGraph: {
      title: heading,
      description,
      url: landingPageHref((await getUrlLocale()) === 'en' ? localizeHref(path, 'en') : path, pageNumber),
      type: 'website',
      ...(cover ? { images: [{ url: cover, alt: heading }] } : {}),
    },
    ...(cover ? { twitter: { card: 'summary_large_image', title: heading, description, images: [cover] } } : {}),
  };
}

/** Facet rows of one purpose, every city. */
function samePurposeAllCities(facets, purpose) {
  return facets.filter((f) => f.purpose === purpose);
}

/** Group facet rows by one key, summing counts. */
function sumBy(rows, key) {
  const out = new Map();
  for (const row of rows) {
    const k = row[key];
    if (!k) continue;
    out.set(k, (out.get(k) || 0) + row.count);
  }
  return [...out.entries()].map(([value, count]) => ({ value, count }));
}

function LinkList({ title, links }) {
  if (!links.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <h2 className="u-h2 text-ink">{title}</h2>
      <ul className="flex flex-wrap gap-2">
        {links.map(({ href, label, count }) => (
          <li key={href}>
            <Link
              href={href}
              className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 py-1.5 text-[0.8125rem] font-medium text-ink-70 transition-colors hover:border-ink-25 hover:text-ink"
            >
              {label}
              {count != null ? <span className="text-ink-35">{count}</span> : null}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * "Le marché en chiffres" → the price guide (2026-11-21). On a commune page:
 * one link per published guide of that commune (median per bedroom count,
 * the guide's own figure). Anywhere else: the guide's index. A commune with
 * no guide yet shows nothing — never a link to a page that 404s.
 */
function PriceGuideLinks({ guides, place, commune, t }) {
  if (commune) {
    if (!guides.length) return null;
    return (
      <div className="flex flex-col gap-2 pt-1">
        <p className="text-[0.875rem] text-ink-70">{t('seo.priceGuidesLead', { place })}</p>
        <ul className="flex flex-wrap gap-2">
          {guides.map((guide) => (
            <li key={guide.slug}>
              <Link
                href={`/combien-coute/${guide.slug}`}
                className="inline-flex items-center rounded-full border border-line bg-surface px-3.5 py-1.5 text-[0.8125rem] font-medium text-blue-deep transition-colors hover:border-ink-25"
              >
                {t('seo.priceGuideLink', { count: guide.beds, median: `${frNumber(guide.median)} $` })}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <p className="text-[0.875rem]">
      <Link href="/combien-coute" className="font-semibold text-blue-deep hover:underline">{t('seo.priceGuideIndex')}</Link>
    </p>
  );
}

/**
 * Plain <a href="?page=N"> links to every page of the results (SEO plan
 * 2026-11-26): before them a landing page linked its first 24 listings only,
 * so a commune with 162 left 138 listings reachable through the sitemap
 * alone — and Google had never seen most of them. Every page number is
 * printed (≤ 10 pages in practice), so a crawler reaches each in one hop.
 */
function LandingPager({ path, pageNumber, pages, t }) {
  const numbers = Array.from({ length: pages }, (_, i) => i + 1);
  const cell = 'inline-flex h-11 min-w-11 items-center justify-center rounded-lg border px-3 text-sm font-semibold';
  const idle = `${cell} border-line bg-surface text-ink-70 hover:text-ink`;
  return (
    <nav aria-label={t('seo.pagerLabel')} className="mt-8 flex flex-wrap items-center gap-2">
      {pageNumber > 1 ? (
        <Link href={landingPageHref(path, pageNumber - 1)} rel="prev" className={idle}>
          {t('seo.pagerPrev')}
        </Link>
      ) : null}
      {numbers.map((n) => (n === pageNumber ? (
        <span key={n} aria-current="page" className={`${cell} border-blue bg-blue text-white`}>{n}</span>
      ) : (
        <Link key={n} href={landingPageHref(path, n)} aria-label={t('seo.pagerPage', { page: n })} className={idle}>
          {n}
        </Link>
      )))}
      {pageNumber < pages ? (
        <Link href={landingPageHref(path, pageNumber + 1)} rel="next" className={idle}>
          {t('seo.pagerNext')}
        </Link>
      ) : null}
    </nav>
  );
}

function Stat({ label, value, note }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-line bg-surface p-4">
      <dt className="text-[0.75rem] font-semibold uppercase tracking-[0.06em] text-ink-45">{label}</dt>
      <dd className="u-tabular text-lg font-semibold text-ink">{value}</dd>
      {note ? <dd className="text-xs text-ink-45">{note}</dd> : null}
    </div>
  );
}

export default async function SeoLandingPage({ transaction, params, searchParams }) {
  const data = await loadPage(transaction, await slugKeyOf(params), await pageNumberOf(searchParams));
  if (!data) notFound();

  const { page, filters, stats, listings, facets, priceGuides, pageNumber, pages } = data;
  const firstPosition = (pageNumber - 1) * LANDING_PAGE_SIZE;
  const t = await getT();
  const { type, transaction: txLabel, place, heading, headingLower } = labels(page, t, facets);
  // Links in the reader's language: an English reader stays on /en pages
  // (lib/localePaths.js), so Google crawls the English site as a whole.
  const locale = t.locale === 'en' ? 'en' : 'fr';
  const seoHref = (args) => {
    const p = seoPath(args);
    return p ? localizeHref(p, locale) : p;
  };
  const path = seoHref(page);
  // A budget page sits under the same page without the budget (breadcrumb, "Par budget" line).
  const basePage = { ...page, budget: null };
  const basePath = seoHref(basePage);
  const purpose = page.purpose;
  const price = (v) => formatPrice(v, purpose, null);

  // ---- link graph, from real counts only (never a link to an empty page) ----
  // Parcelle and "locaux commerciaux" rows are second axes over the same
  // listings (a parcelle is also a Maison or a Terrain, a commercial row sums
  // the Bureau / Boutique / Entrepôt rows), so they are left out of any
  // all-types total.
  const matchesType = (f, propertyType) => (propertyType ? f.propertyType === propertyType : !OVERLAY_PROPERTY_TYPES.has(f.propertyType));
  // Only this page's city counts: Lubumbashi's appartements are not links
  // from Kinshasa's page, nor part of its totals.
  const pageCity = page.city || DEFAULT_CITY;
  const cityFacets = facets.filter((f) => facetCity(f) === pageCity);
  const samePurpose = cityFacets.filter((f) => f.purpose === purpose);
  const sameType = samePurpose.filter((f) => matchesType(f, page.propertyType));

  const communeCounts = sumBy(sameType, 'commune').filter((c) => c.value !== page.commune);
  let otherCommunes;
  if (stats.total === 0 && page.commune && KINSHASA_COMMUNE_CENTROIDS[page.commune]) {
    const origin = KINSHASA_COMMUNE_CENTROIDS[page.commune];
    otherCommunes = communeCounts
      .filter((c) => KINSHASA_COMMUNE_CENTROIDS[c.value])
      .sort((a, b) => distanceKm(origin, KINSHASA_COMMUNE_CENTROIDS[a.value]) - distanceKm(origin, KINSHASA_COMMUNE_CENTROIDS[b.value]))
      .slice(0, 8);
  } else {
    otherCommunes = communeCounts.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  }
  const communeLinks = otherCommunes
    .map((c) => ({ href: seoHref({ transaction, propertyType: page.propertyType, commune: c.value }), label: c.value === 'Kinshasa' ? t('seo.communeKinshasa') : c.value, count: c.count }))
    .filter((l) => l.href);

  const inPlace = page.commune ? samePurpose.filter((f) => f.commune === page.commune) : samePurpose;
  const typeLinks = sumBy(inPlace, 'propertyType')
    .filter((f) => f.value !== page.propertyType && typeSlugFor(f.value))
    .sort((a, b) => b.count - a.count)
    .map((f) => ({
      href: seoHref({ transaction, propertyType: f.value, commune: page.commune, city: page.city }),
      label: t(SEO_PROPERTY_TYPES[typeSlugFor(f.value)].pluralKey),
      count: f.count,
    }));
  if (page.propertyType) {
    typeLinks.unshift({ href: seoHref({ transaction, commune: page.commune, city: page.city }), label: t('seo.allTypes') });
  }

  const otherTransaction = transaction === 'location' ? 'vente' : 'location';
  const otherPurpose = SEO_TRANSACTIONS[otherTransaction].purpose;
  const otherCount = cityFacets
    .filter((f) => f.purpose === otherPurpose && (!page.commune || f.commune === page.commune) && matchesType(f, page.propertyType))
    .reduce((sum, f) => sum + f.count, 0);
  const seeAlso = otherCount > 0
    ? [{
        href: seoHref({ transaction: otherTransaction, propertyType: page.propertyType, commune: page.commune, city: page.city }),
        label: t('seo.heading', { type, transaction: t(SEO_TRANSACTIONS[otherTransaction].labelKey), place }),
        count: otherCount,
      }]
    : [];

  // Other cities with listings of this kind, for a page that names no
  // commune — the link that lets a crawler reach /location/lubumbashi from
  // /location, and a Lubumbashi visitor back to Kinshasa.
  const cityLinks = page.commune
    ? []
    : sumBy(
        samePurposeAllCities(facets, purpose).filter((f) => matchesType(f, page.propertyType)).map((f) => ({ ...f, city: facetCity(f) })),
        'city',
      )
        .filter((c) => c.value !== pageCity && (c.value === DEFAULT_CITY || SEO_CITIES.includes(c.value)))
        .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
        .map((c) => ({ href: seoHref({ transaction, propertyType: page.propertyType, city: c.value }), label: c.value, count: c.count }))
        .filter((l) => l.href);

  // ---- the price guide (2026-11-21, marketing plan) ----
  // A commune page links to each of its /combien-coute pages (only those that
  // exist, lib/browseFeatures.js); a page with no commune to the index.
  const communeGuides = guidesForCommune(priceGuides, page.commune);

  // ---- figures ----
  const showMedian = Boolean(page.propertyType) && stats.pricedCount >= MIN_MEDIAN_SAMPLE && stats.priceMedian != null;
  const showRange = stats.pricedCount >= 2 && stats.priceMin != null && stats.priceMin !== stats.priceMax;
  const depositMonths = stats.depositMedian != null ? Math.round(stats.depositMedian * 10) / 10 : null;

  // ---- FAQ: every answer is either a figure from the page's own listings or
  // a true description of how the site works ----
  const faq = [];
  if (stats.pricedCount >= 1 && stats.priceMin != null) {
    const answer = showRange
      ? [t('seo.faqPriceA', { min: price(stats.priceMin), max: price(stats.priceMax) }),
         showMedian ? t('seo.faqPriceMedian', { median: price(stats.priceMedian), count: stats.pricedCount }) : null]
          .filter(Boolean).join(' ')
      : t('seo.faqPriceSingle', { min: price(stats.priceMin) });
    faq.push({ q: t('seo.faqPriceQ', { headingLower }), a: answer });
  }
  if (purpose === 'rent') {
    faq.push({
      q: t('seo.faqDepositQ'),
      a: [depositMonths != null && stats.depositCount > 0 ? t('seo.faqDepositA', { count: stats.depositCount, months: depositMonths }) : null,
          t('seo.faqDepositExplain')].filter(Boolean).join(' '),
    });
  }
  faq.push({ q: t('seo.faqContactQ'), a: t('seo.faqContactA') });
  faq.push({ q: t('seo.faqAlertQ'), a: t('seo.faqAlertA') });

  // ---- breadcrumb ----
  const crumbs = [
    { label: t('breadcrumb.home'), href: localizeHref('/', locale) },
    { label: transaction === 'location' ? t('seo.breadcrumbRent') : t('seo.breadcrumbSale'), href: localizeHref(`/${transaction}`, locale) },
  ];
  if (page.city) {
    // Home > Louer > Lubumbashi > Appartements: the city is the wider page.
    crumbs.push({ label: place, href: seoHref({ transaction, city: page.city }) });
    if (page.propertyType) crumbs.push({ label: type, href: basePath });
  } else {
    if (page.propertyType) crumbs.push({ label: type, href: seoHref({ transaction, propertyType: page.propertyType }) });
    if (page.commune) crumbs.push({ label: place, href: basePath });
  }
  // … > Limete > Moins de 300 $: the budget is the last, narrowest step.
  if (page.budget) crumbs.push({ label: t('seo.budgetCrumb', { amount: budgetAmount(page.budget, t) }) });
  crumbs[crumbs.length - 1] = { label: crumbs[crumbs.length - 1].label };

  // "Par budget : moins de 200 $ · 300 $ · 500 $ · 1 000 $" — a discreet line
  // at the very bottom of every rent page (owner, 2026-12-05: found from
  // Google, not in the visitor's way). Only bands with enough listings
  // (lib/seoPages.js budgetLinks), so it never links a near-empty page.
  const budgetRow = budgetLinks(basePage, facets).map((b) => ({ ...b, href: localizeHref(b.path, locale) }));

  const refineHref = listingsHrefFor({ ...filters, priceMax: page.budget });
  // The one guide left (2026-11-11) is about renting.
  const guideOrder = purpose === 'sale' ? [] : ['garantie-3-1-1-kinshasa'];
  const guides = guideOrder.map((s) => GUIDES.find((g) => g.slug === s)).filter(Boolean);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          ...crumbs.slice(0, -1).map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c.label, item: `${base}${c.href === '/' ? '' : c.href}` })),
          { '@type': 'ListItem', position: crumbs.length, name: crumbs[crumbs.length - 1].label, item: `${base}${path}` },
        ],
      },
      {
        '@type': 'CollectionPage',
        name: heading,
        url: `${base}${landingPageHref(path, pageNumber)}`,
        inLanguage: t.locale === 'en' ? 'en' : 'fr',
        about: page.city
          ? { '@type': 'Place', name: page.city, address: { '@type': 'PostalAddress', addressLocality: page.city, addressRegion: provinceOfCity(page.city) || undefined, addressCountry: 'CD' } }
          : { '@type': 'Place', name: page.commune ? `${page.commune}, Kinshasa` : 'Kinshasa', address: { '@type': 'PostalAddress', addressLocality: page.commune || 'Kinshasa', addressRegion: 'Kinshasa', addressCountry: 'CD' } },
        mainEntity: listings.length
          ? {
              '@type': 'ItemList',
              numberOfItems: stats.total,
              itemListElement: listings.map((l, i) => ({ '@type': 'ListItem', position: firstPosition + i + 1, url: `${base}${localizeHref(listingPath(l), locale)}` })),
            }
          : undefined,
      },
      {
        '@type': 'FAQPage',
        mainEntity: faq.map(({ q, a }) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })),
      },
    ],
  };

  return (
    <div className="pb-16">
      <JsonLd data={jsonLd} />
      <div className="mx-auto max-w-[1600px] px-4 pt-6 sm:px-6 sm:pt-8 lg:px-8">
        <Breadcrumb className="mb-5" items={crumbs} />

        <header className="flex flex-col gap-3">
          <h1 className="font-bold text-[1.875rem] leading-[1.15] tracking-[-0.01em] text-ink sm:text-[2.5rem]">
            {heading}
          </h1>
          <p className="max-w-3xl text-[1.0625rem] leading-relaxed text-ink-45">
            {stats.total > 0 ? t('seo.lead', { count: stats.total }) : t('seo.leadNone')}
            {pageNumber > 1 ? ` ${t('seo.pageOf', { page: pageNumber, pages })}` : ''}
          </p>
          <div className="mt-1 flex flex-wrap gap-3">
            <Link
              href={refineHref}
              className="u-press inline-flex items-center gap-2 rounded-lg bg-blue px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-blue-deep"
            >
              {stats.total > 0 ? t('seo.refine') : t('seo.createAlert')}
              <ArrowRight strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
            </Link>
          </div>
        </header>

        {listings.length > 0 ? (
          <ul className="mt-8 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {listings.map((listing, i) => (
              <li key={listing.id}>
                <PropertyCard listing={listing} priority={pageNumber === 1 && i < 4} />
              </li>
            ))}
          </ul>
        ) : null}

        {pages > 1 ? <LandingPager path={path} pageNumber={pageNumber} pages={pages} t={t} /> : null}

        {stats.total > listings.length ? (
          <div className="mt-6">
            <Link href={refineHref} className="inline-flex items-center gap-1.5 text-sm font-semibold text-blue-deep hover:underline">
              {t('seo.refine')}
              <ArrowRight strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
            </Link>
          </div>
        ) : null}

        <div className="mt-12 grid gap-12 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <div className="flex min-w-0 flex-col gap-10">
            {stats.total > 0 ? (
              <section className="flex flex-col gap-3">
                <h2 className="u-h2 text-ink">{t('seo.statsTitle')}</h2>
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <Stat label={t('seo.statsListings')} value={stats.total} />
                  {showRange ? <Stat label={t('seo.statsRange')} value={`${price(stats.priceMin)} – ${price(stats.priceMax)}`} /> : null}
                  {showMedian ? (
                    <Stat label={t('seo.statsMedian')} value={price(stats.priceMedian)} note={t('seo.statsMedianNote', { count: stats.pricedCount })} />
                  ) : null}
                  {purpose === 'rent' && depositMonths != null ? (
                    <Stat label={t('seo.statsDeposit')} value={t('seo.statsDepositValue', { months: depositMonths })} note={t('seo.statsMedianNote', { count: stats.depositCount })} />
                  ) : null}
                  {stats.bedsMin != null && stats.bedsMax != null && stats.bedsMin !== stats.bedsMax ? (
                    <Stat label={t('seo.statsBeds')} value={t('seo.statsBedsRange', { min: stats.bedsMin, max: stats.bedsMax })} />
                  ) : null}
                </dl>
                <p className="text-xs text-ink-45">{t('seo.statsSource')}</p>
                <PriceGuideLinks guides={communeGuides} place={place} commune={page.commune} t={t} />
              </section>
            ) : null}

            {stats.quartiers.length > 0 ? (
              <section className="flex flex-col gap-3">
                <h2 className="u-h2 text-ink">{t('seo.quartiersTitle')}</h2>
                <p className="text-[0.9375rem] leading-relaxed text-ink-70">
                  {stats.quartiers.map((q) => `${q.name} (${q.count})`).join(' · ')}
                </p>
              </section>
            ) : null}

            <section className="flex flex-col gap-4">
              <h2 className="u-h2 text-ink">{t('seo.faqTitle')}</h2>
              <div className="flex flex-col divide-y divide-line rounded-xl border border-line bg-surface">
                {faq.map(({ q, a }) => (
                  <div key={q} className="flex flex-col gap-1.5 p-4 sm:p-5">
                    <h3 className="text-[0.9375rem] font-semibold text-ink">{q}</h3>
                    <p className="text-[0.9375rem] leading-relaxed text-ink-70">{a}</p>
                  </div>
                ))}
              </div>
            </section>
          </div>

          <aside className="flex min-w-0 flex-col gap-8">
            <LinkList title={stats.total === 0 && page.commune ? t('seo.nearbyCommunes') : t('seo.otherCommunes')} links={communeLinks} />
            <LinkList title={t('seo.otherTypes', { transaction: txLabel, place })} links={typeLinks.filter((l) => l.href)} />
            <LinkList title={t('seo.otherTransaction')} links={seeAlso.filter((l) => l.href)} />
            <LinkList title={t('seo.otherCities')} links={cityLinks} />
            {guides.length ? (
              <section className="flex flex-col gap-3">
                <h2 className="u-h2 text-ink">{t('seo.guidesTitle')}</h2>
                <ul className="flex flex-col gap-2">
                  {guides.map((g) => (
                    <li key={g.slug}>
                      <Link href={`/guides/${g.slug}`} className="text-[0.9375rem] font-medium text-blue-deep hover:underline">
                        {g.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </aside>
        </div>

        {budgetRow.length > 0 ? (
          <nav aria-label={t('seo.byBudgetLabel')} className="mt-12 border-t border-line pt-4 text-[0.8125rem] leading-relaxed text-ink-45">
            {t('seo.byBudget')}{' '}
            {budgetRow.map((b, i) => {
              const label = t(i === 0 ? 'seo.budgetFirst' : 'seo.budgetAmount', { amount: budgetAmount(b.amount, t) });
              return (
                <Fragment key={b.amount}>
                  {i > 0 ? ' · ' : ''}
                  {b.amount === page.budget ? (
                    <span aria-current="page" className="font-semibold text-ink-70">{label}</span>
                  ) : (
                    <Link href={b.href} className="hover:text-ink hover:underline">{label}</Link>
                  )}
                </Fragment>
              );
            })}
          </nav>
        ) : null}
      </div>
    </div>
  );
}
