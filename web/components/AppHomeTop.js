'use client';

import Link from '@/components/IntentLink';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { m } from 'motion/react';
import { Bell, CircleDollarSign, History, LocateFixed, Sparkles } from 'lucide-react';
import SearchBar from './SearchBar';
import AppHomeHero from './app/AppHomeHero';
import AppListingCard from './app/AppListingCard';
import AppRailCard from './app/AppRailCard';
import AppPromoCarousel from './app/AppPromoCarousel';
import RecentlyViewed from './RecentlyViewed';
import HomeMarketExplorer from './HomeMarketExplorer';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { ALL_CITIES, DEFAULT_CITY, communeLabel } from '@/lib/cities';
import { cityCommuneChips, communeResultsHref } from '@/lib/placeSuggestions';
import { useLocale, useT } from '@/lib/i18n/client';
import { localizeHref } from '@/lib/localePaths';
import { getEmptyRecentSearches, readRecentSearches, subscribeRecentSearches } from '@/lib/searchHistory';

// The screen's one entrance: the title and its line (AppHomeHero), then the
// search card settling onto the photo, then the rail's cards sliding in from
// the right, one after the other. Transform only, never opacity (the same
// rule as the website hero's .u-hero-settle): the server HTML is what a phone
// on 3G shows until the JavaScript arrives, and opacity 0 there would be a
// blank search screen.
const rise = {
  hidden: { y: 18 },
  shown: (i = 0) => ({ y: 0, transition: { delay: 0.06 * i, type: 'spring', stiffness: 260, damping: 30 } }),
};
const slide = {
  hidden: { x: 36 },
  shown: (i = 0) => ({ x: 0, transition: { delay: 0.16 + 0.05 * i, type: 'spring', stiffness: 220, damping: 28 } }),
};
const RAIL_SIZE = 5;
// Commune chips under the shortcuts: the chosen city's busiest.
const CHIP_COUNT = 8;
const SECTION_TITLE = 'text-[1.0625rem] font-bold text-ink';

/**
 * The app's home screen (app mode, app/(site)/(home)/page.js), rebuilt
 * 2026-11-12 from the owner's reference layouts so homes carry it: the
 * website's hero photograph with the title and the real number of live
 * listings (AppHomeHero), the compact search card on its lower edge, the
 * newest listings as a rail of large photos, three small shortcut tiles
 * (alerts, "Trouver pour moi", the price guide), the popular communes as a
 * quiet row with each one's count, then more recent listings.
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
  const more = listings.slice(RAIL_SIZE);
  const shortcuts = [
    { href: '/favoris?onglet=recherches', Icon: Bell, label: t('appShell.home.shortcuts.searches') },
    { href: '/trouver-pour-moi', Icon: Sparkles, label: t('appShell.home.shortcuts.find') },
    { href: '/combien-coute', Icon: CircleDollarSign, label: t('appShell.home.shortcuts.prices') },
  ];

  return (
    <>
      <AppHomeHero image={heroImage} />

      <m.div variants={rise} initial="hidden" animate="shown" custom={2} className="relative z-20 -mt-14 px-4">
        <SearchBar
          propertyTypes={propertyTypes}
          communes={communes}
          initialCount={initialCount}
          cityCounts={cityCounts}
          onVilleChange={setVille}
          compact
        />
      </m.div>

      {/* One row under the search card (2026-12-03: two full rows pushed the
          first listing below the screen): back to the latest saved search or
          the last search made here, and "Autour de moi", which opens the map
          and locates the phone there (ListingsMap, ?pres=1); the position
          never leaves the phone. With no search to resume, "Autour de moi"
          alone. */}
      <div className="mx-4 mt-3 flex gap-2">
        {resume ? (
          <Link
            href={localizeHref(resume.href, locale)}
            className="u-press flex h-10 min-w-0 flex-1 items-center gap-1.5 rounded-full bg-surface px-3.5 text-[0.8125rem] text-ink-70 shadow-[var(--shadow-card)] active:bg-canvas-alt"
          >
            <History strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none text-ink-45" />
            {/* The clock says "resume"; the word stays for screen readers so the
                search's own name gets the room. */}
            <span className="min-w-0 truncate font-semibold text-ink">
              <span className="sr-only">{t('appShell.home.resume')} </span>
              {resume.label}
            </span>
          </Link>
        ) : null}
        <Link
          href={localizeHref('/listings?view=map&pres=1', locale)}
          className="u-press flex h-10 flex-none items-center gap-1.5 rounded-full bg-surface px-3.5 text-[0.8125rem] font-semibold text-blue-deep shadow-[var(--shadow-card)] active:bg-canvas-alt"
        >
          <LocateFixed strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none" />
          <span className="whitespace-nowrap">{t('appShell.home.nearMe')}</span>
        </Link>
      </div>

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
              <m.div key={listing.id} variants={slide} initial="hidden" animate="shown" custom={index} className="flex-none snap-start">
                <AppRailCard listing={listing} priority={index === 0} />
              </m.div>
            ))}
          </div>
        </section>
      ) : null}

      {/* The rental market in figures (owner, 2026-11-13): the website's own
          block — commune pills, the median, the middle half of the listings,
          the 1-to-4-bedroom bars, and the way to the full guide. */}
      {market.length ? (
        <section className="px-4 pt-8">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 className={SECTION_TITLE}>{t('home.market.title')}</h2>
            <Link href={localizeHref('/combien-coute', locale)} className="u-hit relative flex-none text-[0.875rem] font-semibold text-blue-deep">
              {t('appShell.home.marketAll')}
            </Link>
          </div>
          <HomeMarketExplorer communes={market} note={t('home.market.note')} />
        </section>
      ) : null}

      {/* The card slot: Lukka Place's guides and news today, partner agencies later. */}
      {promo.length ? (
        <div className="pt-8">
          <AppPromoCarousel title={t('appShell.home.promoTitle')} moreHref="/guides" moreLabel={t('appShell.home.seeAll')} items={promo} />
        </div>
      ) : null}

      <div className="space-y-8 px-4 pb-6 pt-8">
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

        {/* The popular communes: real names with listings behind them
            (cachedPopularCommunes), each with its live count ("Limete 316"),
            which replaced the "Où chercher" bar chart that repeated the same
            numbers further down (2026-12-03), of the city chosen on the card.
            One of Kinshasa's 24 opens its guide (/commune/<slug>); a commune
            of another city opens its results in that city. The row fades at
            its right edge so a cut-off chip reads as "more", never as a
            chopped word. */}
        {chips.length > 0 ? (
          <nav
            aria-label={ville === ALL_CITIES ? t('home.search.popularCommunes') : t('home.search.popularCommunesIn', { city: ville })}
            className="no-scrollbar fade-end -mx-4 flex gap-2 overflow-x-auto pl-4 pr-8"
          >
            {chips.map(({ commune, count, guideSlug }) => (
              <Link
                key={commune}
                href={localizeHref(guideSlug ? `/commune/${guideSlug}` : communeResultsHref(commune), locale)}
                className="u-press u-chip"
              >
                {communeLabel(commune)}
                {Number.isFinite(Number(count)) && Number(count) > 0 ? (
                  <span className="u-tabular font-normal text-ink-45">{Number(count)}</span>
                ) : null}
              </Link>
            ))}
          </nav>
        ) : null}

        {more.length ? (
          <section>
            <h2 className={`mb-3 ${SECTION_TITLE}`}>{t('appShell.home.more')}</h2>
            <div className="space-y-4">
              {more.map((listing) => (
                <AppListingCard key={listing.id} listing={listing} />
              ))}
            </div>
          </section>
        ) : null}

      </div>
    </>
  );
}
