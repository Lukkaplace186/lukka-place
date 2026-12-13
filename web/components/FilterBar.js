'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { CalendarClock, CalendarRange, ChevronLeft, SlidersHorizontal } from 'lucide-react';
import Link from '@/components/LocaleLink';
import FilterPill, { PillFieldLabel, PillOption } from './FilterPill';
import { facetLabel, groupTypeFacets } from '@/lib/commercialSpaces';
import FiltersDrawer from './FiltersDrawer';
import FilterModal from './FilterModal';
import LocationAutocomplete from './LocationAutocomplete';
import CityPicker from './CityPicker';
import SaveSearchButton from './SaveSearchButton';
import { Slider } from './ui/slider';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { buildSearchLabel } from '@/lib/searchLabel';
import { searchedPlaceLabel } from '@/lib/searchPlaceLabel';
import { useT } from '@/lib/i18n/client';
import {
  pushRecentSearch,
  readRecentSearches,
  subscribeRecentSearches,
  getEmptyRecentSearches,
} from '@/lib/searchHistory';
import { subscribeOpenFiltersDrawer } from '@/lib/mapFilterDrawer';
import { cn } from '@/lib/utils';
import { MAP_BOUNDS_PARAMS } from '@/lib/mapViewport';
import { LEASE_TERM_OPTIONS } from '@/lib/leaseTerm';
import { BUDGET_CHIPS, activeBudgetChip, budgetChipToggle, showBudgetChips } from '@/lib/budgetChips';
import { frNumber } from '@/lib/format';
import { bedsRangeLabel } from '@/lib/mapQuickFilters';

const LEASE_ICONS = { long: CalendarRange, short: CalendarClock };

const FORM_ID = 'listings-filter-form';
const ADVANCED_KEYS = ['quartier', 'parcelleSubtype', 'bathMin', 'plotMin', 'plotMax'];
// Recording a "recent search" only makes sense once at least one of these
// is set — a bare /listings visit with none of them isn't a search worth
// remembering. sort/view/page deliberately excluded: they don't filter the
// result set, so changing only those shouldn't spawn a new history entry.
const FILTER_PARAM_KEYS = [
  'transaction_type', 'commune', 'communes', 'quartier', 'radius', 'property_type', 'parcelle_subtype',
  'price_min', 'price_max', 'beds_min', 'beds_max', 'bath_min', 'deposit_max', 'deposit_range', 'lease_term', 'plot_min', 'plot_max', 'amenities', 'q', 'reference',
];
// Fallback only for the genuinely-empty-catalog case (lib/listings.js's
// getPriceRange() returns null) — otherwise the real ceiling comes from
// `priceCeiling` below, derived live from the highest approved-listing
// price (same "don't hardcode what the database can answer" principle as
// getPropertyTypeFacets()). Typing a higher value into the Max input still
// filters correctly regardless; this only sets where the slider's own top
// end sits.
const PRICE_SLIDER_FALLBACK_MAX = 500000;

const numberInputClass =
  'u-focus-ring w-full rounded-md border border-line bg-canvas px-3 py-2 text-sm text-ink placeholder:text-ink-25';

/**
 * Sticky search bar for /listings — the dense reference surface.
 *
 * Every filter value lives in React state here and is submitted through
 * hidden inputs rendered inside the form. That is deliberate: the pill
 * panels and the "Plus de filtres"/"Filtres" sheets all render through
 * Radix portals to document.body, so any field nested inside them would sit
 * outside the form element and never be submitted. Owning the state here
 * means the panels are pure UI and there is exactly one place a filter
 * value can come from.
 *
 * Two different mobile/desktop experiences share that one state now,
 * Rightmove/Zoopla-style: desktop (`lg:` and up) keeps the full pill row
 * (Chambres/Prix/Type de bien) plus a separate "Plus de filtres" trigger
 * (FiltersDrawer.js) it always had. Below `lg`, both are replaced by a
 * single compact "Filtres" button next to the location input, opening
 * FilterModal.js — one full-screen sheet covering every field from both of
 * desktop's surfaces at once. Carte, Trier and the alert live in
 * FloatingControlBar's pill on a phone, not here. FilterModal and FiltersDrawer share their non-primary fields via
 * AdvancedFilterFields.js rather than duplicating that markup.
 *
 * `sort` and `view` are carried through as hidden inputs too — previously,
 * changing any filter silently discarded the visitor's sort order and
 * map/list choice, because the form never included them. `page` is
 * deliberately not carried, so changing a filter returns to page 1.
 *
 * Sticks at top-16 to sit directly under the fixed h-16 Header.
 */
// `appMode`: inside the store app the filter sheet is the app design's (FilterModal `app`).
export default function FilterBar({ locations, propertyTypes = [], initialTotal, priceCeiling, defaults = {}, cities = [], appMode = false }) {
  const t = useT();
  const formRef = useRef(null);

  // Condenses this bar's own padding once the page has scrolled a few
  // pixels — a self-contained, single-boolean scroll listener, deliberately
  // NOT the multi-branch rAF-driven Header scroll listener that used to
  // exist and was removed on purpose (see Header.js's doc comment): this
  // reads one threshold into one boolean, not nine className branches into
  // an `overHero` flag. rAF-throttled all the same, so a fast scroll can't
  // queue more than one state update per frame.
  const [condensed, setCondensed] = useState(false);
  // The app on a phone (2026-11-12): the bar is the screen's top bar (see the
  // wrapper below). It slides away while the list scrolls down, so photos get
  // the whole screen, and comes back the moment the list scrolls up. Never
  // while someone is typing in it, and never near the top of the list.
  const [tucked, setTucked] = useState(false);
  const lastScrollY = useRef(0);
  useEffect(() => {
    let ticking = false;
    function onScroll() {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        const y = window.scrollY;
        setCondensed(y > 8);
        if (appMode) {
          const phone = window.matchMedia('(max-width: 1023.98px)').matches;
          const typing = document.activeElement?.tagName === 'INPUT' && formRef.current?.contains(document.activeElement);
          if (!phone || typing || y < 160) setTucked(false);
          else if (y > lastScrollY.current + 6) setTucked(true);
          else if (y < lastScrollY.current - 6) setTucked(false);
          lastScrollY.current = y;
        }
        ticking = false;
      });
    }
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [appMode]);

  // Real max price, rounded up to a clean $10,000 step for a tidy slider —
  // not padded with invented headroom above it, and never below what's
  // already visible in `defaults.priceMax` (a saved/bookmarked search for
  // more than today's current max shouldn't render its own value off the
  // end of the slider).
  const PRICE_SLIDER_MAX = Math.max(
    priceCeiling ? Math.ceil(priceCeiling / 10000) * 10000 : PRICE_SLIDER_FALLBACK_MAX,
    Number(defaults.priceMax) || 0,
  );

  const [transaction, setTransaction] = useState(defaults.transactionType || '');
  // Set from the location input above (a full navigation that remounts this
  // component with a new `defaults.commune`), the URL, or the Commune select
  // in the filter sheets (AdvancedFilterFields). The extra communes and the
  // landmark the search box resolved belong to the URL's commune only, so
  // they are dropped the moment the sheet picks a different one.
  const [commune, setCommune] = useState(defaults.commune || '');
  const sameCommune = commune === (defaults.commune || '');
  const [quartier, setQuartier] = useState(defaults.quartier || '');
  const [propertyType, setPropertyType] = useState(defaults.propertyType || '');
  const [parcelleSubtype, setParcelleSubtype] = useState(defaults.parcelleSubtype || '');
  const [bedsMin, setBedsMin] = useState(defaults.bedsMin || '');
  const [bathMin, setBathMin] = useState(defaults.bathMin || '');
  const [priceMin, setPriceMin] = useState(defaults.priceMin || '');
  const [priceMax, setPriceMax] = useState(defaults.priceMax || '');
  const [depositRange, setDepositRange] = useState(defaults.depositRange || '');
  // Longue durée (the standard) / courte durée, by the day or week — lib/leaseTerm.js.
  const [leaseTerm, setLeaseTermState] = useState(defaults.leaseTerm || '');
  // A lease term only exists on a rental, so picking one makes the search a rental.
  function setLeaseTerm(value) {
    setLeaseTermState(value);
    if (value) setTransaction('location');
  }
  // Hidden on a sale search: there is no lease to choose.
  const showLeaseTerm = transaction !== 'vente';
  // A legacy `deposit_max` link keeps filtering until the visitor picks an
  // Avance exigée band, which replaces it.
  const legacyDepositMax = depositRange ? '' : defaults.depositMax || '';
  // The phone map's "2 à 3 chambres" (MapQuickFilters) has no field here; it
  // rides along with every change, and goes when a new minimum passes it.
  const keptBedsMax =
    defaults.bedsMax && !(bedsMin && Number(defaults.bedsMax) < Number(bedsMin)) ? String(defaults.bedsMax) : '';
  const [amenities, setAmenities] = useState(defaults.amenities || []);
  // Taille du terrain, m² (lib/listingDetails.js).
  const [plotMin, setPlotMin] = useState(defaults.plotMin || '');
  const [plotMax, setPlotMax] = useState(defaults.plotMax || '');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [filterModalOpen, setFilterModalOpen] = useState(false);
  const router = useRouter();

  // The mobile fullscreen map's floating "Filtres" button opens this same
  // FilterModal instead of a second, duplicate filter sheet — see
  // lib/mapFilterDrawer.js.
  useEffect(() => subscribeOpenFiltersDrawer(() => setFilterModalOpen(true)), []);

  // Recent searches (lib/searchHistory.js) — a real, local-only history of
  // whatever filter combination was actually applied here, distinct from
  // LocationAutocomplete.js's own AI-mode-only history (raw typed
  // sentences for the homepage hero box; this is structured-filter
  // summaries for this page). useSyncExternalStore, not
  // useState+useEffect+readRecentSearches(): same pattern lib/
  // localFavorites.js/SaveSearchButton.js already use for this exact kind
  // of "read a browser-only store, re-render when it changes" case — it
  // also means the write effect below never needs to call setState itself,
  // since the CustomEvent it dispatches on write is what this subscription
  // reacts to. `() => []` server snapshot: localStorage doesn't exist
  // server-side, same reasoning FavoriteButton.js already documents.
  const recentSearches = useSyncExternalStore(subscribeRecentSearches, readRecentSearches, getEmptyRecentSearches);
  const searchParams = useSearchParams();

  useEffect(() => {
    const hasActiveFilter = FILTER_PARAM_KEYS.some((key) => searchParams.get(key));
    if (!hasActiveFilter) return;
    const href = `/listings?${searchParams.toString()}`;
    pushRecentSearch({ label: buildSearchLabel(searchParams, t), href });
  }, [searchParams, t]);

  // Live "Voir N résultats" count for the Prix popover's, the "Plus de
  // filtres" drawer's, and FilterModal's CTA buttons — all three stage
  // several field changes before one real submit, so a visitor benefits
  // from seeing the real result count update as they adjust, not just
  // after committing. Seeded from the
  // page's own already-known `total` (the current URL's real result count)
  // rather than starting unknown, so there's no wasted first fetch and no
  // flash of a generic label on mount. `resultPending` drives a subtle
  // opacity dip on the CTA while a fetch is in flight — the count itself
  // never blanks mid-fetch, it just holds the last real value.
  // The map's visible area, kept while the place is unchanged — the rule the
  // hidden inputs below follow too. A different commune or quartier is a new
  // place, and the area goes with the old one.
  const keepMapArea = commune === (defaults.commune || '') && quartier === (defaults.quartier || '');
  const areaQuery = keepMapArea
    ? new URLSearchParams(MAP_BOUNDS_PARAMS.map((key) => [key, searchParams.get(key) || '']).filter(([, v]) => v)).toString()
    : '';

  const [resultCount, setResultCount] = useState(initialTotal);
  const [resultPending, setResultPending] = useState(false);
  const isFirstRun = useRef(true);

  useEffect(() => {
    if (isFirstRun.current) {
      isFirstRun.current = false;
      return undefined;
    }

    const controller = new AbortController();
    setResultPending(true);

    const timer = setTimeout(() => {
      const qs = new URLSearchParams();
      if (transaction) qs.set('transaction_type', transaction);
      if (commune) qs.set('commune', commune);
      if (commune && sameCommune && defaults.communes) qs.set('communes', defaults.communes);
      if (quartier) qs.set('quartier', quartier);
      if (propertyType) qs.set('property_type', propertyType);
      if (propertyType === 'parcelle' && parcelleSubtype) qs.set('parcelle_subtype', parcelleSubtype);
      if (bedsMin) qs.set('beds_min', bedsMin);
      if (keptBedsMax) qs.set('beds_max', keptBedsMax);
      if (bathMin) qs.set('bath_min', bathMin);
      if (priceMin) qs.set('price_min', priceMin);
      if (priceMax) qs.set('price_max', priceMax);
      if (legacyDepositMax) qs.set('deposit_max', legacyDepositMax);
      if (depositRange) qs.set('deposit_range', depositRange);
      if (leaseTerm) qs.set('lease_term', leaseTerm);
      if (plotMin) qs.set('plot_min', plotMin);
      if (plotMax) qs.set('plot_max', plotMax);
      if (amenities.length) qs.set('amenities', amenities.join(','));
      for (const [key, value] of new URLSearchParams(areaQuery)) qs.set(key, value);

      fetch(`/api/listings/count?${qs.toString()}`, { signal: controller.signal })
        .then((res) => res.json())
        .then((json) => {
          setResultCount(json.total);
          setResultPending(false);
        })
        .catch(() => {
          // Aborted (a newer change superseded this request) or a real
          // network error — either way, keep showing the last known real
          // count rather than blanking the button to something fabricated.
        });
    }, 350);

    return () => {
      clearTimeout(timer);
      controller.abort();
      setResultPending(false);
    };
  }, [
    transaction,
    commune,
    quartier,
    propertyType,
    parcelleSubtype,
    bedsMin,
    keptBedsMax,
    bathMin,
    priceMin,
    priceMax,
    depositRange,
    leaseTerm,
    plotMin,
    plotMax,
    legacyDepositMax,
    amenities,
    areaQuery,
    sameCommune,
    defaults.communes,
  ]);

  // "résultats", not the previous "biens" — matches the literal wording
  // asked for in the mobile filter-modal spec, and also what this same
  // label already fell back to (FiltersDrawer/FilterModal's own hardcoded
  // "Voir les résultats" when `resultCount` is still null) — the two used
  // to say different things for the same button.
  // One dictionary entry for number + noun: the two languages pluralise at
  // different boundaries, which a `${n === 1 ? '' : 's'}` suffix can't say.
  // The thousands separator follows the locale too (1 500 vs 1,500).
  const resultCountLabel =
    resultCount == null
      ? null
      : t('listings.filters.viewResults', {
          count: resultCount,
          // `count` is also what selects the plural form, so the formatted
          // string is passed separately rather than replacing it.
          countFormatted: resultCount.toLocaleString(t.locale === 'en' ? 'en-GB' : 'fr-FR'),
        });

  // amenities is always an array (never absent) — counted by length, not by
  // ADVANCED_KEYS' plain truthiness check, since `Boolean([])` is true and
  // would otherwise always count as "1 active filter" even with nothing
  // checked.
  // Every amenity toggle lives in the sheets now (2026-11-04), so each one
  // counts on "Plus de filtres" / Filtres.
  const advancedCount =
    ADVANCED_KEYS.filter((key) => defaults[key]).length
    + (defaults.amenities || []).length
    + (defaults.depositMax || defaults.depositRange ? 1 : 0);
  // Mobile's single "Filtres" button badge — the primary pills' own active
  // count (Chambres/Prix-as-one/Type de bien) plus everything advancedCount
  // already tracks, since FilterModal.js is the one screen covering both
  // sets now.
  const mobileFilterCount =
    (defaults.bedsMin ? 1 : 0) +
    (defaults.priceMin || defaults.priceMax ? 1 : 0) +
    (defaults.propertyType ? 1 : 0) +
    advancedCount;

  function submit() {
    formRef.current?.requestSubmit();
  }

  // Set a value, then submit once React has committed it — the hidden
  // inputs read from state, so submitting synchronously would send the
  // previous value.
  function apply(setter) {
    return (value) => {
      setter(value);
      queueMicrotask(submit);
    };
  }

  // A budget chip sets both ends at once (lib/budgetChips.js).
  function chooseBudget(chip) {
    const next = budgetChipToggle(chip, priceMin, priceMax);
    setPriceMin(next.min);
    setPriceMax(next.max);
    queueMicrotask(submit);
  }

  const hidden = [
    // Carries the current free-text search forward across every other pill
    // action. LocationAutocomplete's own box does its own client-side
    // navigation for *changing* `q` (see the comment on it below), but this
    // form's requestSubmit() (every price/beds/type pill) only submits the
    // named fields listed here — `q` was missing, so toggling any other pill
    // silently dropped whatever the visitor had typed. Confirmed live:
    // `?q=appartement&price_max=2000` -> click "Chambres" -> 1+ ->
    // `?beds_min=1&price_max=2000`, `q` gone.
    ['q', defaults.search || ''],
    // The city picker's choice (CityPicker) survives every pill action.
    ['ville', defaults.ville || ''],
    ['transaction_type', transaction],
    ['commune', commune],
    // "Gombe ou Ngaliema" — the extra communes the search box resolved.
    // Commune never changes inside this bar (it remounts on a new place), so
    // carrying the URL's value forward is always the current choice.
    ['communes', commune && sameCommune ? defaults.communes || '' : ''],
    // A picked landmark ("St Luc") — where the map opens, never a text
    // filter. Same lifetime as the commune it was listed under.
    ['near', commune && sameCommune ? defaults.near || '' : ''],
    ['quartier', quartier],
    ['property_type', propertyType],
    ['parcelle_subtype', propertyType === 'parcelle' ? parcelleSubtype : ''],
    ['beds_min', bedsMin],
    ['beds_max', keptBedsMax],
    ['bath_min', bathMin],
    ['price_min', priceMin],
    ['price_max', priceMax],
    ['deposit_max', legacyDepositMax],
    ['deposit_range', depositRange],
    ['lease_term', leaseTerm],
    ['plot_min', plotMin],
    ['plot_max', plotMax],
    ['amenities', amenities.join(',')],
    ['sort', defaults.sort || ''],
    ['view', defaults.view || ''],
    // The map's visible area survives a change of beds, price or type — the
    // map stays where the visitor put it, so the list must too.
    ...MAP_BOUNDS_PARAMS.map((key) => [key, keepMapArea ? searchParams.get(key) || '' : '']),
  ];

  const priceLabel = priceMin && priceMax
    ? `${priceMin} - ${priceMax} $`
    : priceMin
      ? `dès ${priceMin} $`
      : priceMax
        ? `max ${priceMax} $`
        : null;
  const typeFacet = propertyTypes.find((o) => o.value === propertyType);
  const typeLabel = typeFacet ? facetLabel(typeFacet, t) : undefined;

  // The budget chips (lib/budgetChips.js), drawn in their own row on the
  // website and at the end of the app's one scrolling strip.
  function budgetChipButtons() {
    return BUDGET_CHIPS.map((chip) => {
      const on = activeBudgetChip(priceMin, priceMax)?.key === chip.key;
      return (
        <button
          key={chip.key}
          type="button"
          aria-pressed={on}
          onClick={() => chooseBudget(chip)}
          className={appMode ? 'u-press u-chip' : cn(
            'u-press inline-flex min-h-9 shrink-0 items-center justify-center whitespace-nowrap rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors lg:text-[0.8125rem]',
            on ? 'border-blue bg-blue-tint text-blue-deep' : 'border-line bg-surface text-ink-70 hover:border-ink-25',
          )}
        >
          {t(`listings.budgetChips.${chip.key}`)}
        </button>
      );
    });
  }

  return (
    // Sticks at top-16, under the fixed Header — it stays on screen and
    // solid, same as the header above it (see Header.js's own doc comment
    // on why this app never lets its header scroll away or go transparent).
    // What actually changes on scroll is this bar's own padding and
    // elevation: shadow-sm -> shadow-md plus a touch less vertical padding
    // once `condensed`, so it visibly settles into a pinned, "in control
    // mode" state without needing the header itself to move or disappear.
    //
    // bg-canvas/95 + backdrop-blur-md deliberately do NOT live on this same
    // sticky element — confirmed live on a real iOS Safari phone: this bar
    // computed `position: sticky; top: 64px` correctly (DevTools agreed)
    // but visibly scrolled away with the page instead of pinning, the exact
    // symptom of a well-documented WebKit bug where `backdrop-filter` on a
    // `position: sticky` element breaks its own stickiness. The fix is to
    // keep `sticky` on a filter-free element and move the blurred fill onto
    // an absolutely-positioned layer behind the real content instead.
    <div
      className={cn(
        'sticky top-16 z-40 border-b border-line transition-shadow duration-300 ease-in-out',
        condensed ? 'shadow-md' : 'shadow-sm',
        // The app on a phone: this bar IS the top bar. It sits where
        // AppTopBar was (which a CSS rule hides on this screen, see
        // `[data-app-results]` in app/globals.css), pinned to the top of the
        // page (the results page gives its wrapper `display: contents` so it
        // can stick), and slides away with `tucked`.
        appMode && 'max-lg:top-0 max-lg:z-[60] max-lg:-mt-16 max-lg:transition-[transform,box-shadow] max-lg:duration-[240ms] max-lg:ease-[var(--ease-out)] motion-reduce:max-lg:transition-none',
      )}
      // Promotes this element to its own GPU compositing layer — a
      // long-standing real workaround for older iOS Safari dropping
      // position:sticky recalculation during momentum (inertial) scrolling.
      // Inline style, not a `transform-gpu`/`will-change-transform`
      // Tailwind utility: this app has already hit Tailwind v4 silently not
      // generating an uncommon utility once (web/CLAUDE.md's grid-cols
      // gotcha), and this is a rendering hint worth guaranteeing rather
      // than trusting to compile.
      style={{ transform: appMode && tucked ? 'translate3d(0, -110%, 0)' : 'translateZ(0)', willChange: 'transform' }}
    >
      <div aria-hidden="true" className="absolute inset-0 bg-canvas/95 lg:backdrop-blur-md" />
      <form
        id={FORM_ID}
        ref={formRef}
        action="/listings"
        method="get"
        className={cn(
          'relative mx-auto max-w-[1600px] px-4 transition-[padding] duration-300 ease-in-out sm:px-6 lg:px-8',
          // In the app the bar keeps its height: it leaves the screen instead of shrinking.
          condensed && !appMode ? 'py-1.5 lg:py-2' : 'py-2.5 lg:py-3',
        )}
      >
        {hidden.map(([name, value]) =>
          value ? <input key={name} type="hidden" name={name} value={value} /> : null,
        )}

        {/* Row 1: location input + a single per-breakpoint filter entry
            point. Mobile gets a compact "Filtres" button beside the input
            (opens FilterModal, the one full-screen sheet covering every
            field below); desktop keeps the full pill row + separate
            "Plus de filtres" trigger it always had (`hidden lg:flex`) —
            this was a `flex-col` stack before, with the pill row as a
            second horizontally-scrolling mobile row underneath the input;
            replaced with a real Rightmove/Zoopla-style single row now that
            mobile no longer shows the pills at all. */}
        {/* Phone (2026-11-04, owner direction: Zoopla's bar): the city is one
            quiet line above, "Recherche dans : Kinshasa ⌄" — we are not in
            every city yet, so it stays visible — and the row below is only
            the search box and Filtres, same 48px height. The suggestion panel
            spans the screen whatever the box's width (LocationAutocomplete).
            From lg the boxed city picker sits in the row as before. */}
        <CityPicker
          variant="inline"
          cities={cities}
          current={defaults.searchCity || defaults.ville}
          // In the app the city sits in the row under the search box (below).
          className={cn('-ml-1.5 mb-1.5 lg:hidden', appMode && 'hidden')}
        />
        <div className="flex w-full items-center gap-2 lg:flex-wrap lg:gap-3 xl:flex-nowrap">
          {/* The app on a phone: back to the search home, where the logo bar's
              arrow would be (the owner's reference results screen). */}
          {appMode ? (
            <Link
              href="/"
              aria-label={t('appShell.back')}
              className="u-press -ml-2 -mr-1 flex h-12 w-10 flex-none items-center justify-center rounded-full text-ink active:bg-canvas-alt lg:hidden"
            >
              <ChevronLeft strokeWidth={2} className="h-6 w-6" aria-hidden="true" />
            </Link>
          ) : null}
          {/* preserveParams: this box does its own client-side navigation
              (see LocationAutocomplete) rather than participating in this
              form's hidden-input/requestSubmit machinery — picking a
              location or pressing Enter here starts from the *current* URL's
              params, so price/beds/type/sort filters already set on the page
              survive a new location pick.

              No lg:max-w-md cap (Zoopla-width pass): capping this while the
              pill row next to it has no flex-grow of its own left dead space
              between "Sauvegarder" and the container's right edge on wide
              viewports — nothing was claiming the slack. flex-1 with no cap
              means this box now absorbs all remaining row width itself, so
              the pill row (already shrink-0 per control, see FilterPill.js)
              lands flush against the real right edge instead. */}
          {/* border-2 + focus-within:border-blue: a thicker rest-state
              border and real focus feedback (there was none before — only
              the nested <input> itself can take `:focus`, so the visible
              box needs `focus-within` to react at all), per the "bolder,
              higher-contrast search input" instruction. Stays on this
              app's own `--blue` focus token rather than a literal dark
              slate-900 border, matching `.u-focus-ring`'s established
              focus colour used everywhere else a field gets one. */}
          <CityPicker cities={cities} current={defaults.searchCity || defaults.ville} className="hidden lg:flex" />
          <LocationAutocomplete
            preserveParams
            initialValue={defaults.search || defaults.near || searchedPlaceLabel(defaults)}
            placeholder={t('listings.filters.searchPlaceholder')}
            ariaLabel="Rechercher"
            showIcon
            showClear
            recentSearches={recentSearches}
            className="flex min-h-12 min-w-0 flex-1 items-center rounded-xl border-[1.5px] border-ink-35 bg-surface px-3 transition-[border-color,box-shadow] focus-within:border-blue focus-within:shadow-[var(--shadow-focus)] lg:min-h-0 lg:min-w-[10rem] xl:min-w-[15rem] lg:rounded-lg lg:border-2 lg:border-line lg:px-4 lg:py-2.5"
            // The magnifier is drawn from lg only: on a phone its 26px were
            // what cut the placeholder off (Zoopla's field has none either).
            rowClassName="flex w-full min-w-0 items-center gap-2.5 [&>svg:first-child]:hidden lg:[&>svg:first-child]:block"
            inputClassName="bg-transparent py-2.5 font-medium text-ink placeholder:font-normal placeholder:text-ink-45 focus:outline-none lg:py-0"
          />

          {/* Mobile-only single filter entry point — replaces the pill row
              (Chambres/Prix/Type de bien) and the separate "Plus de
              filtres" trigger below, both hidden below lg now. Opens
              FilterModal.js. */}
          <button
            type="button"
            onClick={() => setFilterModalOpen(true)}
            className={`u-press relative inline-flex h-12 ${appMode ? 'w-12' : 'w-32'} shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-xl border-[1.5px] px-3 text-[0.9375rem] font-semibold transition-colors lg:hidden ${
              mobileFilterCount > 0
                ? 'border-blue bg-blue-tint text-blue-deep'
                : 'border-ink-35 bg-surface text-ink'
            }`}
          >
            <SlidersHorizontal strokeWidth={ICON_STROKE_WIDTH} className={appMode ? 'h-5 w-5' : 'h-4 w-4'} />
            {/* The app's button is the icon alone, as on its home screen; the word stays for screen readers. */}
            {appMode ? <span className="sr-only">{t('listings.filters.title')}</span> : t('listings.filters.title')}
            {mobileFilterCount > 0 ? (
              <span className={`u-tabular flex h-4 min-w-4 items-center justify-center rounded-full bg-blue px-1 text-[0.625rem] font-bold text-white ${appMode ? 'absolute -right-1.5 -top-1.5 h-5 min-w-5 text-[0.75rem]' : ''}`}>
                {mobileFilterCount}
              </span>
            ) : null}
          </button>

          <div className="hidden items-center gap-2 lg:flex">
            {/* Zoopla's own bar order minus Radius (removed for now — see
                lib/listings.js's buildFilters and ResultsHeader.js, which
                still honour a `radius` param arriving via a bookmarked/
                shared URL, just with no UI control left in this bar to set
                or change it): Bedrooms -> Price -> Property type -> More
                filters -> Save. Rent/Buy is already handled by the header
                nav and the URL's transaction_type param (see Header.js),
                and "Commune" as a separate structured pill was dropped — it
                duplicated the location input above, which already resolves
                a typed/picked place to a real commune (see
                LocationAutocomplete/searchParser and FiltersDrawer's own
                hint pointing here). */}
            <FilterPill
              label={t('listings.filters.bedrooms')}
              // A range handed over by the homepage or the map ("2 – 4 ch",
              // "Studio – 2 ch", "Studio") reads as one; a bare minimum stays "2+".
              value={
                bedsMin && (keptBedsMax || bedsMin === '0')
                  ? bedsRangeLabel(bedsMin, keptBedsMax, t('listings.specs.beds'), t('home.search.studio'))
                  : bedsMin
                    ? t('listings.filters.bedsValue', { count: bedsMin })
                    : null
              }
              active={Boolean(bedsMin)}
            >
              <PillFieldLabel>{t('listings.filters.bedroomsMin')}</PillFieldLabel>
              <div className="flex flex-wrap gap-2">
                <PillOption selected={!bedsMin} onClick={() => apply(setBedsMin)('')}>
                  {t('listings.filters.any')}
                </PillOption>
                {[1, 2, 3, 4, 5].map((n) => (
                  <PillOption key={n} selected={String(bedsMin) === String(n)} onClick={() => apply(setBedsMin)(String(n))}>
                    {n}+
                  </PillOption>
                ))}
              </div>
            </FilterPill>

            <FilterPill label={t('listings.filters.price')} value={priceLabel} active={Boolean(priceMin || priceMax)}>
              <PillFieldLabel>{t('listings.filters.priceUsd')}</PillFieldLabel>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min="0"
                  value={priceMin}
                  onChange={(e) => setPriceMin(e.target.value)}
                  placeholder={t('listings.filters.min')}
                  aria-label={t('listings.filters.priceMin')}
                  className={numberInputClass}
                />
                <span className="text-ink-25">-</span>
                <input
                  type="number"
                  min="0"
                  value={priceMax}
                  onChange={(e) => setPriceMax(e.target.value)}
                  placeholder={t('listings.filters.max')}
                  aria-label={t('listings.filters.priceMax')}
                  className={numberInputClass}
                />
              </div>

              {/* Same priceMin/priceMax state as the inputs above — dragging
                  a thumb updates the paired input live, typing in an input
                  moves the thumb. Doesn't submit on its own, same as the
                  inputs: Appliquer below is still the one real submit. */}
              <Slider
                className="mt-4"
                min={0}
                max={PRICE_SLIDER_MAX}
                step={5000}
                value={[
                  Math.min(Number(priceMin) || 0, PRICE_SLIDER_MAX),
                  Math.min(priceMax ? Number(priceMax) : PRICE_SLIDER_MAX, PRICE_SLIDER_MAX),
                ]}
                onValueChange={([nextMin, nextMax]) => {
                  setPriceMin(nextMin > 0 ? String(nextMin) : '');
                  setPriceMax(nextMax < PRICE_SLIDER_MAX ? String(nextMax) : '');
                }}
                aria-label={t('listings.filters.priceRangeAria')}
              />
              <div className="mt-1.5 flex items-center justify-between text-[0.6875rem] text-ink-45">
                <span>0 $</span>
                <span>{frNumber(PRICE_SLIDER_MAX)} $+</span>
              </div>

              <button
                type="button"
                onClick={submit}
                className={`u-press mt-3 w-full rounded-full bg-blue py-2 text-[0.8125rem] font-semibold text-white transition-colors hover:bg-blue-deep u-btn-primary ${resultPending ? 'opacity-70' : ''}`}
              >
                {resultCountLabel || t('listings.filters.apply')}
              </button>
            </FilterPill>

            <FilterPill label={t('listings.filters.propertyType')} value={typeLabel} active={Boolean(propertyType)}>
              <PillFieldLabel>{t('listings.filters.propertyType')}</PillFieldLabel>
              <div className="flex flex-wrap gap-2">
                <PillOption selected={!propertyType} onClick={() => apply(setPropertyType)('')}>
                  {t('listings.filters.allTypes')}
                </PillOption>
                {/* DB-derived, with real counts — an option that would
                    return zero results is never offered. */}
                {groupTypeFacets(propertyTypes).residential.map((facet) => (
                  <PillOption key={facet.value} selected={propertyType === facet.value} onClick={() => apply(setPropertyType)(facet.value)}>
                    {facetLabel(facet, t)}
                    <span className="u-tabular ml-1.5 opacity-60">{facet.count}</span>
                  </PillOption>
                ))}
              </div>
              {groupTypeFacets(propertyTypes).commercial.length ? (
                <>
                  <PillFieldLabel>{t('listings.commercial.group.commercial')}</PillFieldLabel>
                  <div className="flex flex-wrap gap-2">
                    {groupTypeFacets(propertyTypes).commercial.map((facet) => (
                      <PillOption key={facet.value} selected={propertyType === facet.value} onClick={() => apply(setPropertyType)(facet.value)}>
                        {facetLabel(facet, t)}
                        <span className="u-tabular ml-1.5 opacity-60">{facet.count}</span>
                      </PillOption>
                    ))}
                  </div>
                </>
              ) : null}
            </FilterPill>

            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className={`u-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3.5 py-2 text-[0.8125rem] font-medium transition-colors ${
                advancedCount > 0
                  ? 'border-blue bg-blue-tint text-blue-deep'
                  : 'border-line bg-surface text-ink-70 hover:border-ink-25 hover:text-ink'
              }`}
            >
              <SlidersHorizontal strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
              {t('listings.filters.moreFilters')}
              {advancedCount > 0 ? (
                <span className="u-tabular flex h-4 min-w-4 items-center justify-center rounded-full bg-blue px-1 text-[0.625rem] font-bold text-white">
                  {advancedCount}
                </span>
              ) : null}
            </button>

            {/* Zoopla's final toolbar slot. Real, already-built local-only
                save (see SaveSearchButton.js/lib/favorites.js) — moved here
                from ResultsHeader.js to match the reference layout; it's
                type="button" so it can't trigger this form's submit. */}
            <SaveSearchButton />
          </div>
        </div>

        {/* Only the rental duration stays under the bar (2026-11-04, owner
            direction). Courant, eau, sécurité, accès, parking and meublé moved
            into the Filtres / "Plus de filtres" sheets (AdvancedFilterFields,
            "Équipements & conditions"); they still ride in `amenities`.
            Hidden once the bar condenses on scroll, and on a sale search. */}
        {(appMode || !condensed) && (appMode || showLeaseTerm) ? (
          <div className={appMode ? 'no-scrollbar max-lg:fade-end -mr-4 mt-1.5 flex items-center gap-2 overflow-x-auto pr-6 lg:mr-0 lg:mt-2 lg:block lg:pr-0' : 'mt-2 grid grid-cols-[minmax(0,1fr)_8rem] gap-2 lg:block'}>
            {/* The app: the city, the rental duration and the budget share one
                scrolling row (2026-12-03: three rows above the first photo were
                two too many), its right edge faded so the next chip reads as more. */}
            {appMode ? (
              <CityPicker
                variant="inline"
                cities={cities}
                current={defaults.searchCity || defaults.ville}
                className="-ml-1.5 flex-none lg:hidden [&>span:first-child]:hidden"
              />
            ) : null}
            {/* Durée du bail first: longue durée is the standard, courte durée
                is a room or flat let by the day / week (lib/leaseTerm.js).
                Tapping the selected one clears it. */}
            {showLeaseTerm ? (
              <div className={appMode ? 'flex flex-none gap-2' : 'grid grid-cols-2 gap-2 lg:flex'} role="group" aria-label={t('listings.leaseTerm.label')}>
                {/* Phone: both chips side by side in the search box's column
                    (the outer grid repeats the row above: 1fr + Filtres' 8rem),
                    so the space under Filtres stays empty (2026-11-04, owner).
                    Compact text-xs, no icon below lg, so "Courte durée" fits
                    half of a 360px phone's search column. */}
                {LEASE_TERM_OPTIONS.filter((o) => o.value).map((option) => {
                  const on = leaseTerm === option.value;
                  const Icon = LEASE_ICONS[option.value];
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={on}
                      onClick={() => apply(setLeaseTerm)(on ? '' : option.value)}
                      className={appMode ? 'u-press u-chip' : cn(
                        'u-press inline-flex min-h-9 min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-1.5 text-xs font-semibold transition-colors lg:shrink-0 lg:px-3 lg:py-0 lg:text-[0.8125rem]',
                        on ? 'border-blue bg-blue-tint text-blue-deep' : 'border-line bg-surface text-ink-70 hover:border-ink-25',
                      )}
                    >
                      <Icon strokeWidth={ICON_STROKE_WIDTH} className="hidden h-3.5 w-3.5 lg:block" aria-hidden="true" />
                      {t(option.labelKey)}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {appMode && showBudgetChips(transaction, leaseTerm) ? (
              <div className="flex flex-none gap-2 lg:hidden" role="group" aria-label={t('listings.budgetChips.label')}>
                {budgetChipButtons()}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Budget chips (2026-11-25, lib/budgetChips.js): ad visitors land
            on "up to $750" and most budgets are $350; one tap narrows the
            feed. Monthly rents only, hidden once the bar condenses. In the
            app they ride in the strip above instead (one row, 2026-12-03). */}
        {!appMode && !condensed && showBudgetChips(transaction, leaseTerm) ? (
          <div className="mt-2 flex gap-2 overflow-x-auto" role="group" aria-label={t('listings.budgetChips.label')}>
            {budgetChipButtons()}
          </div>
        ) : null}

        <FiltersDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          onApply={submit}
          locations={locations}
          commune={commune}
          propertyType={propertyType}
          values={{ quartier, parcelleSubtype, bedsMin, bathMin, depositRange, amenities, plotMin, plotMax }}
          setters={{ setCommune, setQuartier, setParcelleSubtype, setBedsMin, setBathMin, setDepositRange, setAmenities, setPlotMin, setPlotMax }}
          resultCountLabel={resultCountLabel}
          resultPending={resultPending}
        />

        <FilterModal
          open={filterModalOpen}
          onClose={() => setFilterModalOpen(false)}
          onApply={submit}
          propertyTypes={propertyTypes}
          locations={locations}
          commune={commune}
          priceSliderMax={PRICE_SLIDER_MAX}
          values={{ propertyType, priceMin, priceMax, bedsMin, bathMin, quartier, parcelleSubtype, depositRange, leaseTerm, amenities, plotMin, plotMax }}
          setters={{
            setPropertyType, setPriceMin, setPriceMax, setBedsMin, setBathMin,
            setCommune, setQuartier, setParcelleSubtype, setDepositRange, setLeaseTerm, setAmenities, setPlotMin, setPlotMax,
          }}
          showLeaseTerm={showLeaseTerm}
          resultCountLabel={resultCountLabel}
          resultPending={resultPending}
          app={appMode}
        />
      </form>
    </div>
  );
}
