'use client';

import Link from '@/components/IntentLink';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { Bell, CircleDollarSign, History, LocateFixed, Sparkles } from 'lucide-react';
import SearchBar from './SearchBar';
import AppHomeHero from './app/AppHomeHero';
import AppListingCard from './app/AppListingCard';
import AppRailCard from './app/AppRailCard';
import AppPromoCarousel from './app/AppPromoCarousel';
import AppMapWarmup from './app/AppMapWarmup';
import RecentlyViewed from './RecentlyViewed';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { frNumber } from '@/lib/format';
import { ALL_CITIES, DEFAULT_CITY, communeLabel } from '@/lib/cities';
import { cityCommuneChips, communeResultsHref } from '@/lib/placeSuggestions';
import { useLocale, useT } from '@/lib/i18n/client';
import { localizeHref } from '@/lib/localePaths';
import { getEmptyRecentSearches, readRecentSearches, subscribeRecentSearches } from '@/lib/searchHistory';

// No entrance on the home's first screen (2026-12-03). The server HTML drew
// the search card 18px low and the rail 36px to the right until the motion
// code arrived, then they sprang into place 1–7 s later on 3G, under a finger
// already reaching for the search box (measured with the fix-layout-shift
// skill's recordings on Slow 4G). The hero keeps its scroll parallax.
const RAIL_SIZE = 5;
// Commune chips under the search card: the chosen city's busiest.
const CHIP_COUNT = 8;
// After the guides: three more homes, then a button to all of them.
const MORE_SIZE = 3;
// The short rent list: this many communes, 2 bedrooms.
const MEDIAN_COMMUNES = 5;
const MEDIAN_BEDS = 2;
const SECTION_TITLE = 'text-[1.0625rem] font-bold text-ink';

/**
 * The app's home screen (app mode, app/(site)/(home)/page.js), rebuilt
 * 2026-11-12 from the owner's reference layouts so homes carry it: the
 * website's hero photograph with the title and the real number of live
 * listings (AppHomeHero), the compact search card on its lower edge, the
 * newest listings as a rail of large photos, then (regrouped 2026-12-04,
 * owner: "flow all over the place", "zoomed in") in this order: one chip
 * row under the search (near me, resume, the popular communes with counts),
 * the newest homes, the guides and news, the median 2-bedroom rent of five
 * communes, three shortcut tiles, three more homes and a button to all of
 * them. Prices 20 px, list photos 16:10.
 *
 * Every figure is real: the search button's count is the live search's, the
 * saved search is the customer's own, the cards are live listings with their own
 * photos, the communes come from the database. Each part renders nothing
 * when its data is missing.
 */
export default function AppHomeTop({
  propertyTypes = [],
  communes = [],
  initialCount = null,
  // Each city's live count per tab, for the card's city select ("Lubumbashi (21)").
  cityCounts = null,
  savedSearch = null,
  listings = [],
  heroImage = null,
  // "Le marché locatif en chiffres": the website's own figures (HomeMarketBand).
  market = [],
  // The card slot's items (today the latest guides and news).
  promo = [],
}) {
  const t = useT();
  const locale = useLocale();
  // The city chosen on the search card (SearchBar reports it): the commune
  // chips are that city's, busiest first ("Toutes les villes": the busiest
  // anywhere). `communes` holds every city's, most listings first.
  const [ville, setVille] = useState(DEFAULT_CITY);
  const chips = useMemo(() => cityCommuneChips(communes, ville, CHIP_COUNT), [communes, ville]);
  const rail = listings.slice(0, RAIL_SIZE);
  // "Reprendre" (app design 2026-11-26, the mockup's "continue where you left
  // off"): the latest saved search when the customer has one, else the last
  // search made on this phone (lib/searchHistory.js, written by FilterBar).
  // The server and the first render see no local history, so a guest's line
  // appears just after hydration; it never replaces a saved search.
  const recent = useSyncExternalStore(subscribeRecentSearches, readRecentSearches, getEmptyRecentSearches);
  const resume = savedSearch
    ? { href: `/listings?${savedSearch.query || ''}`, label: savedSearch.label || t('appShell.home.continueFallback') }
    : recent[0]?.href?.startsWith('/listings?')
      ? { href: recent[0].href, label: recent[0].label }
      : null;
  const more = listings.slice(RAIL_SIZE, RAIL_SIZE + MORE_SIZE);
  // Busiest first (marketCommunes sorts them); only a commune with a real
  // 2-bedroom guide, never an estimate.
  const medians = market
    .map((c) => ({ commune: c.commune, label: c.label, row: c.rows.find((r) => r.beds === MEDIAN_BEDS && Number(r.median) > 0 && r.slug) }))
    .filter((c) => c.row)
    .slice(0, MEDIAN_COMMUNES)
    .map((c) => ({ commune: c.commune, label: c.label, median: Number(c.row.median), slug: c.row.slug }));
  const shortcuts = [
    { href: '/favoris?onglet=recherches', Icon: Bell, label: t('appShell.home.shortcuts.searches') },
    { href: '/trouver-pour-moi', Icon: Sparkles, label: t('appShell.home.shortcuts.find') },
    { href: '/combien-coute', Icon: CircleDollarSign, label: t('appShell.home.shortcuts.prices') },
  ];

  return (
    <>
      <AppHomeHero image={heroImage} />
      {/* Opening the map no longer waits for its code and Google's script. */}
      <AppMapWarmup />

      <div className="relative z-20 -mt-14 px-4">
        <SearchBar
          propertyTypes={propertyTypes}
          communes={communes}
          initialCount={initialCount}
          cityCounts={cityCounts}
          onVilleChange={setVille}
          compact
        />
      </div>

      {/* ONE row of chips right under the search card (2026-12-04, the
          regrouped home): "Biens près de moi", which opens the map and
          locates the phone there (ListingsMap, ?pres=1; the position never
          leaves the phone), back to the latest saved search or the last
          search made here, then the popular communes with their live count
          (cachedPopularCommunes) of the city chosen on the card. One of
          Kinshasa's 24 opens its guide (/commune/<slug>); a commune of another
          city opens its results in that city. The row fades at its right edge
          so a cut-off chip reads as "more". */}
      <nav
        aria-label={ville === ALL_CITIES ? t('home.search.popularCommunes') : t('home.search.popularCommunesIn', { city: ville })}
        className="no-scrollbar fade-end mt-3 flex gap-2 overflow-x-auto pl-4 pr-8"
      >
        <Link
          href={localizeHref('/listings?view=map&pres=1', locale)}
          className="u-press u-chip border-blue-tint bg-blue-tint font-semibold text-blue-deep"
        >
          <LocateFixed strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none" />
          <span className="whitespace-nowrap">{t('appShell.home.nearMe')}</span>
        </Link>
        {resume ? (
          <Link href={localizeHref(resume.href, locale)} className="u-press u-chip max-w-[14rem]">
            <History strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none text-ink-45" />
            {/* The clock says "resume"; the word stays for screen readers so the
                search's own name gets the room. */}
            <span className="min-w-0 truncate">
              <span className="sr-only">{t('appShell.home.resume')} </span>
              {resume.label}
            </span>
          </Link>
        ) : null}
        {chips.map(({ commune, count, guideSlug }) => (
          <Link
            key={commune}
            href={localizeHref(guideSlug ? `/commune/${guideSlug}` : communeResultsHref(commune), locale)}
            className="u-press u-chip"
          >
            {communeLabel(commune)}
            {Number.isFinite(Number(count)) && Number(count) > 0 ? (
              <span className="u-tabular font-normal text-ink-45">{frNumber(Number(count))}</span>
            ) : null}
          </Link>
        ))}
      </nav>

      {/* "Récemment consultés" (2026-11-27): the homes opened on this phone,
          the website home's slim strip, from two up (components/RecentlyViewed.js,
          local only — nothing on the server). */}
      <RecentlyViewed variant="app" minItems={2} className="px-4 pt-5" />

      {rail.length ? (
        <section className="pt-5">
          <div className="mb-3 flex items-baseline justify-between px-4">
            <h2 className={SECTION_TITLE}>{t('appShell.home.latest')}</h2>
            <Link href={localizeHref('/listings', locale)} className="u-hit relative text-[0.875rem] font-semibold text-blue-deep">
              {t('appShell.home.seeAll')}
            </Link>
          </div>
          {/* Swiped sideways; each card stops on the left gutter. The last
              one leaves a gutter too, so it can come fully into view. */}
          <div className="no-scrollbar flex snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto px-4 pb-1">
            {rail.map((listing, index) => (
              <div key={listing.id} className="flex-none snap-start">
                <AppRailCard listing={listing} priority={index === 0} />
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* The card slot, right after the first homes (owner, 2026-12-04: the
          blog sat under the price chart, two screens down): Lukka Place's
          guides and news today, partner agencies later. */}
      {promo.length ? (
        <div className="pt-7">
          <AppPromoCarousel title={t('appShell.home.promoTitle')} moreHref="/guides" moreLabel={t('appShell.home.seeAll')} items={promo} />
        </div>
      ) : null}

      {/* The rental market, short (2026-12-04, the regrouped home): the median
          asking rent for 2 bedrooms in the busiest communes the price guide
          speaks for, each row opening that guide. The full chart is one tap
          away ("Tous les prix"). Nothing when no commune has a 2-bedroom
          guide. */}
      {medians.length ? (
        <section className="px-4 pt-7">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 className={SECTION_TITLE}>{t('appShell.home.mediansTitle')}</h2>
            <Link href={localizeHref('/combien-coute', locale)} className="u-hit relative flex-none text-[0.875rem] font-semibold text-blue-deep">
              {t('appShell.home.marketAll')}
            </Link>
          </div>
          <ul className="divide-y divide-line rounded-card bg-surface px-4 shadow-[var(--shadow-card)]">
            {medians.map(({ commune, label, median, slug }) => (
              <li key={commune}>
                <Link href={localizeHref(`/combien-coute/${slug}`, locale)} className="u-press flex min-h-11 items-center justify-between gap-3 py-2.5 text-[0.9375rem]">
                  <span className="truncate text-ink">{label}</span>
                  <span className="u-tabular flex-none font-semibold text-ink">
                    {t('appShell.home.medianPerMonth', { amount: frNumber(median) })}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[0.75rem] leading-snug text-ink-45">{t('home.market.note')}</p>
        </section>
      ) : null}

      <div className="space-y-7 px-4 pb-6 pt-7">
        {/* Shortcuts, always there: three small tiles. */}
        <nav aria-label={t('appShell.home.shortcuts.label')} className="grid grid-cols-3 gap-2.5">
          {shortcuts.map(({ href, Icon, label }) => (
            <Link
              key={href}
              href={localizeHref(href, locale)}
              className="u-press flex min-h-[5.25rem] flex-col justify-between rounded-card bg-surface p-3 shadow-[var(--shadow-card)] active:bg-canvas-alt"
            >
              <Icon strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-5 w-5 text-ink" />
              <span className="text-[0.8125rem] font-semibold leading-tight text-ink">{label}</span>
            </Link>
          ))}
        </nav>

        {/* Three more homes, then the way to all of them (2026-12-04: the
            list used to run on to the bottom of the page). */}
        {more.length ? (
          <section>
            <h2 className={`mb-3 ${SECTION_TITLE}`}>{t('appShell.home.more')}</h2>
            <div className="space-y-3.5">
              {more.map((listing) => (
                <AppListingCard key={listing.id} listing={listing} />
              ))}
            </div>
            <Link
              href={localizeHref('/listings', locale)}
              className="u-press mt-4 flex h-12 items-center justify-center rounded-card border border-blue-tint bg-blue-tint text-[0.9375rem] font-bold text-blue-deep"
            >
              {t('appShell.home.allListings')}
            </Link>
          </section>
        ) : null}

      </div>
    </>
  );
}
