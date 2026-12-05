'use client';

import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useRouter, useSearchParams } from 'next/navigation';
import { MapPin, Landmark, Building2, Search, SlidersHorizontal, X, Clock, BedDouble, Bath, Home, DollarSign, Hash, CalendarClock } from 'lucide-react';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { cn } from '@/lib/utils';
import { escapeRegExp } from '@/lib/searchPlaceLabel';
// The parser and the place gazetteer arrive after the page has painted
// (lib/searchEngine.js, phone speed 2026-11-26); every reader waits for them.
import { loadSearchEngine, useSearchEngine } from '@/lib/searchEngine';
import { withoutPlacePrefixes } from '@/lib/searchKeywords';
import { useT } from '@/lib/i18n/client';
import { mergePlaceSuggestions } from '@/lib/placeSuggestions';
import { ALL_CITIES, DEFAULT_CITY, cityOfCommune } from '@/lib/cities';

const PROPERTY_TYPE_LABEL_KEYS = {
  appartement: 'search.tags.apartment',
  maison: 'listings.typePlurals.maison',
  parcelle: 'search.tags.plot',
};

/**
 * Turns a parseSearchQuery() result into the ordered list of live-preview
 * pills — one source of truth for both what's shown and what a pill's ×
 * button removes (`field`, matched against `parsed.spans`).
 */
function buildPreviewPills(parsed) {
  if (!parsed) return [];
  const pills = [];

  if (parsed.reference) {
    pills.push({ field: 'reference', icon: Hash, label: `Réf ${parsed.reference}` });
  }
  if (parsed.commune) {
    const place =
      parsed.communes?.length > 1
        ? parsed.communes.join(', ')
        : parsed.quartier
          ? `${parsed.quartier} (${parsed.commune})`
          : parsed.commune;
    pills.push({ field: 'commune', icon: MapPin, label: place });
  }
  if (parsed.beds_min != null) {
    pills.push({ field: 'beds_min', icon: BedDouble, label: `${parsed.beds_min}+ Chambres` });
  }
  if (parsed.bath_min != null) {
    pills.push({ field: 'bath_min', icon: Bath, label: `${parsed.bath_min}+ SDB` });
  }
  if (parsed.plot_min != null) {
    pills.push({ field: 'plot_min', icon: Home, label: `Terrain ≥ ${parsed.plot_min.toLocaleString('fr-FR')} m²` });
  }
  if (parsed.amenities?.includes('furnished')) {
    pills.push({ field: 'amenities', icon: Home, label: 'Meublé' });
  }
  if (parsed.lease_term) {
    pills.push({ field: 'lease_term', icon: CalendarClock, label: parsed.lease_term === 'short' ? 'Courte durée' : 'Longue durée' });
  }
  if (parsed.property_type) {
    const typeLabel = PROPERTY_TYPE_LABEL_KEYS[parsed.property_type] || parsed.property_type;
    const subtypeLabel = parsed.parcelle_subtype === 'villa' ? ' (Villa)' : parsed.parcelle_subtype === 'terrain_nu' ? ' (Terrain)' : '';
    pills.push({ field: 'property_type', icon: Home, label: `${typeLabel}${subtypeLabel}` });
  }
  if (parsed.price_min != null || parsed.price_max != null) {
    const label =
      parsed.price_min != null && parsed.price_max != null
        ? `${parsed.price_min}$ - ${parsed.price_max}$`
        : parsed.price_max != null
          ? `Max ${parsed.price_max}$`
          : `Dès ${parsed.price_min}$`;
    // Both price_min and price_max share one "Prix" pill/× action (removing
    // whichever span(s) are actually present) since they render as a single
    // combined label — two separate pills for one price phrase would be a
    // confusing UI, and searchParser.js only ever fills one of the two from
    // a single price phrase in practice anyway.
    pills.push({ field: 'price', icon: DollarSign, label, spanFields: ['price_min', 'price_max'] });
  }

  return pills;
}

/** Merges every structured filter parseSearchQuery() found — except location,
 *  which each caller (submitFreeText, navigateTo) resolves its own way —
 *  into `params`. Shared so a suggestion click no longer discards beds/
 *  price/type/reference that the identical text already parses correctly
 *  through submitFreeText(): confirmed live, typing "2 chambres kasavubu
 *  moins de 1000" and clicking the "Kasa-Vubu" suggestion used to produce
 *  `?commune=Kasa-Vubu` alone, silently dropping the other two. */
function applyParsedFilters(params, parsed) {
  if (parsed.reference) params.set('reference', parsed.reference);
  if (parsed.transaction_type) params.set('transaction_type', parsed.transaction_type);
  if (parsed.price_min != null) params.set('price_min', String(parsed.price_min));
  if (parsed.price_max != null) params.set('price_max', String(parsed.price_max));
  if (parsed.beds_min != null) params.set('beds_min', String(parsed.beds_min));
  if (parsed.bath_min != null) params.set('bath_min', String(parsed.bath_min));
  if (parsed.lease_term) params.set('lease_term', parsed.lease_term);
  if (parsed.plot_min != null) params.set('plot_min', String(parsed.plot_min));
  if (parsed.amenities?.length) params.set('amenities', parsed.amenities.join(','));
  if (parsed.property_type) {
    params.set('property_type', parsed.property_type);
    if (parsed.parcelle_subtype) params.set('parcelle_subtype', parsed.parcelle_subtype);
    else params.delete('parcelle_subtype');
  }
  // A city named in the text ("lubum", "Goma", "Kampemba") searches that city;
  // a Kinshasa place typed afterwards brings the search back to Kinshasa.
  if (parsed.ville) {
    params.set('ville', parsed.ville);
    if (!parsed.commune) ['commune', 'communes', 'quartier', 'near'].forEach((key) => params.delete(key));
  } else if (parsed.commune) {
    params.delete('ville');
  }
}

const DEBOUNCE_MS = 150;
// Below this much room, flip the panel above the input instead of letting
// it get clipped against the viewport edge — see updatePosition().
const MIN_SPACE_FOR_BELOW = 200;

// AI-mode search history, local to this browser only — no server-side
// "search history" feature exists (there's no accounts-backed search log),
// same honesty principle as lib/localFavorites.js's localStorage-only
// favorites. Read/written directly rather than through a hook: it's two
// small helpers used from exactly one place (submitFreeText below).
const SEARCH_HISTORY_KEY = 'lukka_search_history';
const SEARCH_HISTORY_MAX = 3;

function readSearchHistory() {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SEARCH_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function pushSearchHistory(text) {
  if (typeof window === 'undefined' || !text || !text.trim()) return readSearchHistory();
  const trimmed = text.trim();
  const next = [trimmed, ...readSearchHistory().filter((v) => v.toLowerCase() !== trimmed.toLowerCase())].slice(
    0,
    SEARCH_HISTORY_MAX,
  );
  try {
    window.localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Storage full/disabled — history just doesn't persist this time, not
    // worth failing the actual search over.
  }
  return next;
}

function stripDiacritics(value) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

function normalize(value) {
  return stripDiacritics(String(value || '')).toLowerCase();
}

/** Bold the part of `label` that matches `query`, accent/case-insensitive.
 *  Results are guaranteed by the API to contain the query as a substring
 *  (see lib/gazetteer.js), so this only has to find where — not whether. */
function HighlightedLabel({ label, query }) {
  if (!query) return label;
  const normLabel = normalize(label);
  const normQuery = normalize(query);
  const start = normLabel.indexOf(normQuery);
  if (start === -1) return label;
  const end = start + normQuery.length;
  return (
    <>
      {label.slice(0, start)}
      <strong className="font-semibold text-ink">{label.slice(start, end)}</strong>
      {label.slice(end)}
    </>
  );
}

const TYPE_ICON = { city: Building2, commune: MapPin, quartier: MapPin, landmark: Landmark };
const TYPE_LABEL_KEYS = {
  city: 'listings.autocomplete.city',
  commune: 'listings.filters.commune',
  quartier: 'listings.filters.quartier',
  landmark: 'listings.facts.reference',
};

/**
 * `useSearchParams()` forces Next to require a Suspense boundary around its
 * caller when the page it's on is statically prerendered — the same class
 * of bug this app already hit once in /favoris. Hero/SearchBar renders on
 * `/`, which *is* statically prerendered, and doesn't even need current URL
 * params (it always builds a fresh URL from `extraParams`); FilterBar
 * renders on the already-dynamic /listings route and does need them. Rather
 * than call the hook unconditionally and force a Suspense wrapper onto the
 * homepage for a value the hero never reads, the hook lives in this small
 * wrapper, which is only ever mounted when `preserveParams` is true.
 */
function SearchParamsBridge({ children }) {
  const searchParams = useSearchParams();
  return children(searchParams);
}

/**
 * Zillow-style location autocomplete — real communes, quartiers and
 * landmarks from lib/gazetteer.js, with real approved-listing counts on
 * commune suggestions (from /api/locations/autocomplete, which reads
 * lib/listings.js's getPopularCommunes()).
 *
 * Hand-rolled rather than a Radix primitive on purpose: Radix has no
 * combobox/autocomplete component (Popover is for a static panel, not one
 * that owns keyboard-navigable listbox semantics tied to a text input), so
 * this implements the real ARIA combobox pattern by hand — the one
 * documented exception to "use Radix for anything interactive" (see
 * web/CLAUDE.md).
 *
 * The results panel is rendered through a portal into `document.body` with
 * `position: fixed`, not as a plain `absolute` child. It has to be: the
 * hero instance sits inside Hero.js's `<section overflow-hidden>` (needed
 * for the ken-burns photo effect), and an `overflow-hidden` ancestor clips
 * an absolutely-positioned descendant at its own box edge regardless of
 * that descendant's own `overflow-y-auto` — confirmed directly against a
 * real screenshot, where the panel cut off mid-row well short of its own
 * max-height. Portaling to `document.body` is the standard fix (it's what
 * Radix's own Popover does internally) and also sidesteps any stacking-
 * context/z-index surprises from nested `relative` ancestors.
 *
 * Selecting a suggestion navigates directly to `/listings`, matching what
 * was asked for. Two navigation modes:
 *   - `preserveParams` (FilterBar, already on /listings): merges into the
 *     *current* URL's params, so price/beds/type/sort filters survive a new
 *     location pick — only commune/quartier/q/page are touched.
 *   - default (Hero, on `/`): builds a fresh URL from `extraParams` only
 *     (e.g. the transaction-type toggle) — there is no prior /listings
 *     search to preserve.
 *
 * `ref` exposes two imperative methods:
 *   - `submit()` — the same free-text submit `showButton`'s own internal
 *     button calls. Only needed when a caller renders its OWN "Rechercher"
 *     button outside this component (SearchBar.js's hero: the button is a
 *     full-width CTA below the field block, so it can't live glued to the
 *     input the way `showButton` renders it) — pass `showButton={false}`
 *     in that case.
 *   - `setQuery(text)` — fills the field from outside (SearchBar.js's
 *     commune quick pills).
 * Every other caller ignores both.
 */
const LocationAutocomplete = forwardRef(function LocationAutocomplete(props, ref) {
  return props.preserveParams ? (
    <SearchParamsBridge>{(searchParams) => <LocationAutocompleteCore {...props} currentParams={searchParams} ref={ref} />}</SearchParamsBridge>
  ) : (
    <LocationAutocompleteCore {...props} currentParams={null} ref={ref} />
  );
});

export default LocationAutocomplete;

const LocationAutocompleteCore = forwardRef(function LocationAutocompleteCore({
  id,
  name = 'q',
  ariaLabel,
  placeholder,
  initialValue = '',
  extraParams = {},
  preserveParams = false,
  currentParams,
  variant = 'pill',
  showIcon = false,
  icon: InputIcon = Search,
  showClear = false,
  showButton = false,
  buttonLabel,
  className = '',
  rowClassName = 'flex items-center gap-2',
  inputClassName = '',
  // Reports the current text back to the caller on every change — typed or
  // set through the `setQuery` imperative method below. SearchBar.js's hero
  // uses it to keep its commune quick-pills honest: a pill is only tinted
  // active while the field still literally holds that commune's name, so
  // typing over it un-tints the pill rather than leaving a lit chip
  // claiming a filter the field no longer carries. Every other caller
  // ignores it — the component still owns `value` itself, this is a
  // notification, not a controlled-input handoff.
  onValueChange,
  // "AI Search" mode (SearchBar.js): swaps the real gazetteer dropdown for a
  // static list of example queries. hideDropdown stops the debounced
  // /api/locations/autocomplete fetch entirely — there's no structured
  // suggestion to show once free text is the whole point of the mode.
  hideDropdown = false,
  suggestions = [],
  // Classic mode only (FilterBar.js) — {label, href} entries from
  // lib/searchHistory.js, shown above the normal place-suggestion list
  // while the box is focused and still empty. A distinct, structured-filter
  // history from AI mode's own raw-sentence `history` state below; the two
  // never mix.
  recentSearches = [],
  // The city chosen beside the box (the homepage's Ville select, 2026-12-01):
  // outside Kinshasa its communes come first, and the empty box lists them
  // all, so "Lubumbashi" then a tap on Kampemba needs no typing. Kinshasa or
  // "toutes": the usual Kinshasa places.
  city = null,
}, ref) {
  const t = useT();
  // Defaults resolved here rather than in the parameter list: `t` is not in
  // scope in a default parameter value. `??` (not `||`) so a caller passing
  // an empty string still gets an empty placeholder.
  const placeholderText = placeholder ?? t('listings.filters.searchPlaceholder');
  const buttonText = buttonLabel ?? t('listings.filters.searchButton');
  const router = useRouter();
  const listboxId = useId();
  const reactId = useId();

  const [value, setValue] = useState(initialValue);
  const engine = useSearchEngine();
  // `remote` is the API's answer and the query it answered. Suggestions for
  // typed text are computed right here from the same gazetteer the API
  // searches (it is already in this bundle, for submitFreeText), so they
  // appear on the keystroke; the API only adds the commune listing counts.
  // Rendering `remote` alone showed "Aucun lieu ne correspond" while the
  // first request was in flight, and the previous query's places under new
  // text until the next one landed — a second or more on a phone in Kinshasa.
  const [remote, setRemote] = useState({ query: null, city: null, results: [] });
  const [communeCounts, setCommuneCounts] = useState(() => new Map());
  const [cityCounts, setCityCounts] = useState(() => new Map());
  // Another city than Kinshasa, chosen beside the box, or null.
  const scopedCity = city && city !== DEFAULT_CITY && city !== ALL_CITIES ? city : null;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState(null);
  // Starts empty (not read synchronously) so server and first client render
  // match — localStorage doesn't exist server-side, same pattern
  // FavoriteButton.js/CurrencyToggle.js already use for this exact reason.
  const [history, setHistory] = useState([]);

  useEffect(() => {
    if (hideDropdown) setHistory(readSearchHistory());
  }, [hideDropdown]);

  // Live "as-you-type" intent preview (AI mode only) — the same real
  // parseSearchQuery() the actual submit uses, just run continuously on a
  // debounce rather than once on Enter, so a visitor sees what's being
  // understood before committing to it.
  const [livePreview, setLivePreview] = useState(null);

  useEffect(() => {
    if (!hideDropdown) return undefined;
    if (!value.trim()) {
      setLivePreview(null);
      return undefined;
    }
    if (!engine) return undefined;
    const timer = setTimeout(() => setLivePreview(engine.parseSearchQuery(value)), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value, hideDropdown, engine]);

  function removePreviewField(pill) {
    const fields = pill.spanFields || [pill.field];
    let next = value;
    for (const field of fields) {
      const span = livePreview?.spans?.[field];
      if (!span) continue;
      // Several places ("Gombe ou Ngaliema") record one span each.
      for (const piece of Array.isArray(span) ? span : [span]) {
        next = next.replace(new RegExp(escapeRegExp(piece), 'i'), ' ');
      }
    }
    next = next.replace(/\s+/g, ' ').trim();
    setValue(next);
    setLivePreview(next && engine ? engine.parseSearchQuery(next) : null);
  }

  const containerRef = useRef(null);
  const listboxRef = useRef(null);
  const debounceRef = useRef(null);
  const abortRef = useRef(null);

  const countScope = {
    transactionType: (preserveParams ? currentParams?.get('transaction_type') : extraParams.transaction_type) || '',
    leaseTerm: (preserveParams ? currentParams?.get('lease_term') : extraParams.lease_term) || '',
  };
  const fetchResults = useCallback((query) => {
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    // City counts are scoped to the search the box belongs to (its tab on the
    // homepage, the URL on /listings), so they match the button's count.
    const scope = new URLSearchParams();
    if (scopedCity) scope.set('city', scopedCity);
    if (countScope.transactionType) scope.set('transaction_type', countScope.transactionType);
    if (countScope.leaseTerm) scope.set('lease_term', countScope.leaseTerm);
    const extra = scope.toString() ? `&${scope.toString()}` : '';
    fetch(`/api/locations/autocomplete?q=${encodeURIComponent(query)}${extra}`, { signal: controller.signal })
      .then((res) => res.json())
      .then((json) => {
        const fetched = json.results || [];
        const counted = fetched.filter((r) => r.type === 'commune' && r.count != null);
        if (counted.length > 0) {
          setCommuneCounts((prev) => {
            const next = new Map(prev);
            for (const r of counted) next.set(r.commune, r.count);
            return next;
          });
        }
        const citiesCounted = fetched.filter((r) => r.type === 'city' && r.count != null);
        if (citiesCounted.length > 0) {
          setCityCounts((prev) => {
            const next = new Map(prev);
            for (const r of citiesCounted) next.set(r.city, r.count);
            return next;
          });
        }
        setRemote({ query: query.trim(), city: scopedCity, results: fetched });
      })
      .catch(() => {
        // Aborted or offline: the local suggestions stand, just without counts.
      });
  }, [scopedCity, countScope.transactionType, countScope.leaseTerm]);

  const trimmedValue = value.trim();
  const localResults = useMemo(() => {
    // An answer for another city (the select just changed) is not this list.
    if (remote.query === trimmedValue && remote.city === scopedCity) return remote.results;
    // The empty box lists communes ranked by listing count, which only the
    // API knows — nothing until it answers.
    if (!trimmedValue) return [];
    // Gazetteer still downloading: nothing local yet (the API's answer, or
    // the gazetteer a moment later, fills the list). Never "no match".
    if (!engine) return null;
    let matches = engine.searchGazetteer(trimmedValue, 8);
    // Same sentence fallback the API applies ("villa ma campagne 2000$").
    if (matches.length === 0 && /\s/.test(trimmedValue)) {
      const mention = engine.findLocationMention(trimmedValue);
      if (mention) matches = [mention];
    }
    // Cities and other cities' communes, merged the way the API merges them.
    return mergePlaceSuggestions(trimmedValue, matches, 8, scopedCity).map((m) => ({
      type: m.type,
      label: m.label,
      commune: m.commune ?? null,
      city: m.city ?? null,
      count:
        m.type === 'commune'
          ? (communeCounts.get(m.commune) ?? null)
          : m.type === 'city'
            ? (cityCounts.get(m.city) ?? null)
            : null,
    }));
  }, [remote, trimmedValue, communeCounts, cityCounts, engine, scopedCity]);
  const results = localResults || [];
  const resultsPending = localResults === null;

  useEffect(() => {
    if (!open || hideDropdown) return undefined;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => fetchResults(value), DEBOUNCE_MS);
    return () => clearTimeout(debounceRef.current);
  }, [value, open, hideDropdown, fetchResults]);

  // Recompute the portal's fixed position whenever the panel is open, and
  // keep it pinned to the input on scroll (capture: true so it catches
  // scrolling on *any* ancestor, not just the window) and resize. Flips
  // above the input when there isn't enough room below — the mobile case
  // this was explicitly asked to handle, where the input often sits low
  // enough in the viewport that "below" would run off the bottom edge.
  useEffect(() => {
    if (!open) return undefined;

    function updatePosition() {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const gap = 8;
      // The VISUAL viewport, not innerHeight: with the phone keyboard up
      // (iOS), innerHeight still counts the area under the keyboard, so the
      // panel was sized to run behind it.
      const vv = window.visualViewport;
      const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
      const viewWidth = vv ? vv.width : window.innerWidth;
      const spaceBelow = viewBottom - rect.bottom - gap;
      const spaceAbove = rect.top - gap;

      // The panel's *intended* height (matches the max-h-[300px]/
      // sm:max-h-[400px] classes below) — not an arbitrary constant. Flip
      // above only when that side genuinely has more room to offer; either
      // way, cap the panel to whatever room actually exists so it can never
      // extend past the viewport edge regardless of which side wins. This
      // is what MIN_SPACE_FOR_BELOW alone got wrong: a flat 200px threshold
      // judged "enough room below" without checking against the panel's
      // real height, so an 8-result list (~346px) still ran ~140px past the
      // viewport bottom even though it had technically cleared the
      // threshold — confirmed by measuring the live rect, not assumed.
      const desiredMaxHeight = window.innerWidth < 640 ? 300 : 400;
      const placeAbove = spaceBelow < Math.min(desiredMaxHeight, MIN_SPACE_FOR_BELOW) && spaceAbove > spaceBelow;
      const available = placeAbove ? spaceAbove : spaceBelow;

      // Never narrower than the screen allows (2026-11-04, owner report): on
      // /listings' phone bar the box was ~70px wide and so was the panel —
      // one truncated row. At least min(viewport − 2 × 12px, 420px) wide,
      // kept inside the viewport.
      const edge = 12;
      const width = Math.max(rect.width, Math.min(viewWidth - edge * 2, 420));
      const left = Math.min(Math.max(rect.left, edge), Math.max(edge, viewWidth - edge - width));

      setPosition({
        left,
        width,
        placement: placeAbove ? 'above' : 'below',
        top: placeAbove ? undefined : rect.bottom + gap,
        bottom: placeAbove ? window.innerHeight - rect.top + gap : undefined,
        maxHeight: Math.max(Math.min(desiredMaxHeight, available), 120),
      });
    }

    updatePosition();
    window.addEventListener('scroll', updatePosition, { capture: true, passive: true });
    window.addEventListener('resize', updatePosition);
    window.visualViewport?.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('scroll', updatePosition, { capture: true });
      window.removeEventListener('resize', updatePosition);
      window.visualViewport?.removeEventListener('resize', updatePosition);
    };
  }, [open]);

  // Any press outside the box and its panel closes the panel. `pointerdown`
  // in the capture phase, not `mousedown`: on a phone, Google's map handles
  // touches itself and no compatibility mouse event ever reaches the
  // document, so a tap on the map used to leave the suggestions covering it.
  useEffect(() => {
    function onPointerDown(e) {
      const insideInput = containerRef.current && containerRef.current.contains(e.target);
      const insideListbox = listboxRef.current && listboxRef.current.contains(e.target);
      if (!insideInput && !insideListbox) {
        setOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, []);

  function buildParams() {
    const params = preserveParams && currentParams ? new URLSearchParams(currentParams.toString()) : new URLSearchParams();
    if (!preserveParams) {
      for (const [k, v] of Object.entries(extraParams)) {
        if (v) params.set(k, v);
      }
    }
    params.delete('page');
    return params;
  }

  // Choosing a place replaces the map area the visitor had panned to.
  function dropMapArea(params) {
    for (const key of ['sw_lat', 'sw_lng', 'ne_lat', 'ne_lng']) params.delete(key);
  }

  async function navigateTo(result, { dropKeywords = false } = {}) {
    const { parseSearchQuery } = await loadSearchEngine();
    const params = buildParams();
    params.delete('quartier');
    params.delete('communes');
    params.delete('near');
    params.delete('q');
    if (result.commune) dropMapArea(params);

    // The rest of what was typed can carry real structured filters too
    // (beds/price/type/reference) — clicking a place suggestion previously
    // discarded all of that, keeping only the clicked location. Location
    // itself still comes from `result` (the more authoritative signal — a
    // fuzzy-corrected pick, say) rather than parseSearchQuery's own guess.
    const parsed = parseSearchQuery(value);
    applyParsedFilters(params, parsed);

    // A city: that city's whole feed ("toutes" = every city), no place in it.
    if (result.type === 'city') {
      ['commune', 'communes', 'quartier', 'near', 'radius', 'reference'].forEach((key) => params.delete(key));
      dropMapArea(params);
      params.set('ville', result.city);
      setOpen(false);
      router.push(`/listings?${params.toString()}`);
      return;
    }

    // A place is in one city: its own. Kinshasa is the default (no `ville`),
    // so a city left in the URL or the hero's params can never search
    // Gombe inside Lubumbashi.
    if (result.commune) {
      const placeCity = cityOfCommune(result.commune) || DEFAULT_CITY;
      if (placeCity === DEFAULT_CITY) params.delete('ville');
      else params.set('ville', placeCity);
    }
    if (result.commune) params.set('commune', result.commune);
    if (result.type === 'quartier') params.set('quartier', result.label);
    // A landmark is a PLACE, not words a listing has to contain. It used to
    // go into `q`, which the map applies as a text filter: picking "St Luc"
    // opened Ngaliema and then hid every pin, since no listing's text says
    // "St Luc". As `near` it decides where the map opens and centres a km
    // radius for the list (lib/landmarks.js).
    if (result.type === 'landmark') params.set('near', result.label);
    // The letters typed to find the place are not words to search for.
    const leftover = withoutPlacePrefixes(parsed.keywords, result.label, result.commune);
    if (leftover && result.type !== 'landmark' && !dropKeywords) params.set('q', leftover);

    setOpen(false);
    router.push(`/listings?${params.toString()}`);
  }

  // `overrideText`: a suggestion chip (AI mode) submits its own text
  // directly rather than the input's current (possibly stale) state value —
  // setValue() is async, so reading `value` right after calling it would
  // still see the old string.
  /**
   * Emptying the box ends the search. The × used to blank the text and
   * nothing else: the URL still said `q=St lu`, so the map and the "Liste (0)"
   * count stayed on zero until the visitor found another way out. On the
   * listings page (`preserveParams`) it now drops every place and text filter
   * and the map area — the map goes back to the whole city — while price,
   * bedrooms and type stay as they were.
   */
  function clearSearch() {
    setValue('');
    setOpen(false);
    onValueChange?.('');
    if (!preserveParams) return;
    const params = buildParams();
    const before = params.toString();
    for (const key of ['q', 'near', 'commune', 'communes', 'quartier', 'radius', 'reference']) params.delete(key);
    dropMapArea(params);
    if (params.toString() !== before) router.push(`/listings?${params.toString()}`);
  }

  async function submitFreeText(overrideText) {
    const text = overrideText != null ? overrideText : value;
    // An empty box only means "clear the place" on the listings page itself.
    // Everywhere else (the homepage hero) it is a search for everything the
    // other fields allow: clearSearch() navigates nowhere without
    // preserveParams, so returning here made "Rechercher (46 biens)" a dead
    // button whenever the visitor had not typed a place (reported 2026-09-24).
    if (preserveParams && !hideDropdown && !String(text ?? '').trim()) {
      clearSearch();
      return;
    }
    const { parseSearchQuery, searchGazetteer } = await loadSearchEngine();
    const params = buildParams();

    // AI-mode natural-language searches only — classic mode's free text is
    // "Enter to search «X»" fallback for an unmatched place name, not the
    // kind of sentence "recent searches" is meant to help someone repeat.
    if (hideDropdown && typeof text === 'string' && text.trim()) {
      setHistory(pushSearchHistory(text));
    }

    // "2 chambres à louer sous 800$" -> real price_max/beds_min/transaction_
    // type filters, not a doomed literal-substring search for the whole
    // sentence. Only sets the params this text actually mentioned — an
    // unrelated pill the visitor already picked (e.g. commune) is left
    // alone; whatever wasn't recognized as a structured filter (like
    // "meublé") stays in `q` and still reaches the real description search.
    const parsed = parseSearchQuery(text);
    applyParsedFilters(params, parsed);
    // Enter before picking a suggestion: words the parser could not place
    // ("St lu" — half a word) are tried against the same gazetteer the
    // dropdown uses, so they land exactly where picking the suggestion would.
    if (!hideDropdown && !parsed.commune && !parsed.ville && parsed.keywords) {
      const [placeHit] = searchGazetteer(parsed.keywords, 1);
      if (placeHit) {
        navigateTo(placeHit, { dropKeywords: true });
        return;
      }
    }

    if (parsed.commune) {
      dropMapArea(params);
      if (parsed.near) params.set('near', parsed.near);
      else params.delete('near');
      params.set('commune', parsed.commune);
      // "Gombe ou Ngaliema": every commune named, the first as `commune`.
      if (parsed.communes?.length > 1) params.set('communes', parsed.communes.join(','));
      else params.delete('communes');
      if (parsed.quartier) params.set('quartier', parsed.quartier);
      else params.delete('quartier');
    }

    if (parsed.keywords) {
      params.set('q', parsed.keywords);
    } else {
      params.delete('q');
    }
    setOpen(false);
    router.push(`/listings?${params.toString()}`);
  }

  // No deps array: submitFreeText is a plain function redeclared every
  // render (not memoized), so this intentionally re-runs every render to
  // always close over the current one rather than risk a stale value/
  // extraParams capture.
  // `setQuery` fills the field from outside (SearchBar.js's commune quick
  // pills). It goes through the same `onValueChange` the keyboard path does
  // so a caller tracking the text sees one consistent signal either way,
  // and it deliberately does NOT open the suggestion panel: a pill tap is
  // already a completed choice, not the start of typing.
  useImperativeHandle(ref, () => ({
    submit: () => submitFreeText(),
    setQuery: (text) => {
      setValue(text);
      setActiveIndex(-1);
      onValueChange?.(text);
    },
  }));

  function handleKeyDown(e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setActiveIndex((i) => (results.length === 0 ? -1 : (i + 1) % results.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) return;
      setActiveIndex((i) => (results.length === 0 ? -1 : (i - 1 + results.length) % results.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (open && activeIndex >= 0 && results[activeIndex]) {
        navigateTo(results[activeIndex]);
      } else {
        submitFreeText();
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        setOpen(false);
      }
    }
  }

  const activeOptionId = activeIndex >= 0 ? `${reactId}-option-${activeIndex}` : undefined;
  const showEmpty = !hideDropdown && open && value.trim() && results.length === 0 && !resultsPending;
  const showSuggestions = hideDropdown && open && suggestions.length > 0;
  const showRecentSearches = !hideDropdown && open && !value.trim() && recentSearches.length > 0;
  const showPanel =
    Boolean(position) && (hideDropdown ? showSuggestions : open && (results.length > 0 || showEmpty || showRecentSearches));
  const previewPills = hideDropdown ? buildPreviewPills(livePreview) : [];

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <div className={rowClassName}>
        {showIcon ? <InputIcon strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0 text-ink-25" /> : null}

        <input
          id={id}
          type="text"
          name={preserveParams ? undefined : name}
          aria-label={ariaLabel}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          autoComplete="off"
          // The keyboard says "Rechercher", and never "corrects" a commune or
          // quartier name into a French word (mobile-native, 2026-12-03).
          enterKeyHint="search"
          autoCorrect="off"
          spellCheck={false}
          value={value}
          placeholder={placeholderText}
          onChange={(e) => {
            setValue(e.target.value);
            // A new query is a new list: the highlighted row must not carry over.
            setActiveIndex(-1);
            onValueChange?.(e.target.value);
            // Deleting everything closes the panel rather than swapping the
            // suggestions for a list of communes over the map.
            setOpen(Boolean(e.target.value));
          }}
          onFocus={() => {
            setOpen(true);
            // Typing is about to start: fetch the parser now, not at idle.
            loadSearchEngine().catch(() => {});
          }}
          onKeyDown={handleKeyDown}
          className={cn('min-w-0 flex-1', inputClassName)}
        />

        {showClear && value ? (
          <button
            type="button"
            onClick={() => {
              clearSearch();
              // Put the keyboard away too: the visitor is done searching.
              if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            }}
            aria-label={t('listings.autocomplete.clear')}
            className="shrink-0 rounded-full p-0.5 text-ink-25 transition-colors hover:bg-canvas-deep hover:text-ink"
          >
            <X strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" />
          </button>
        ) : null}

        {showButton ? (
          <button
            type="button"
            // NOT onClick={submitFreeText} — that hands the click's
            // SyntheticEvent to submitFreeText's first parameter
            // (`overrideText`, added for the suggestion-chip case below),
            // which then got String()'d into the literal text "[object
            // Object]" and submitted as `q`. Reproduced and confirmed as
            // the exact cause of the "[object Object]" search results bug.
            onClick={() => submitFreeText()}
            className="inline-flex shrink-0 items-center justify-center gap-2 rounded-lg bg-blue px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-deep u-btn-primary sm:rounded-full"
          >
            <Search strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
            {buttonText}
          </button>
        ) : null}
      </div>

      {previewPills.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1.5" aria-live="polite">
          {previewPills.map((pill) => (
            <span
              key={pill.field}
              className="inline-flex items-center gap-1.5 rounded-full bg-blue-tint py-1 pl-3 pr-1.5 text-[0.75rem] font-medium text-blue-deep"
            >
              <pill.icon strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5 shrink-0" />
              {pill.label}
              <button
                type="button"
                onClick={() => removePreviewField(pill)}
                aria-label={`Retirer le filtre ${pill.label}`}
                className="rounded-full p-0.5 text-blue-deep/70 transition-colors hover:bg-blue/15 hover:text-blue-deep"
              >
                <X strokeWidth={ICON_STROKE_WIDTH} className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}

      {showPanel
        ? createPortal(
            <div
              ref={listboxRef}
              id={listboxId}
              role="listbox"
              aria-label={t('listings.autocomplete.suggestions')}
              style={{
                position: 'fixed',
                left: position.left,
                width: position.width,
                top: position.top,
                bottom: position.bottom,
                // Wins over the max-h-[...] classes below (inline style
                // always beats a class of any specificity) — this is the
                // dynamic per-viewport cap computed in updatePosition(),
                // the actual fix for the panel running past the viewport
                // edge. The classes stay on as the intended base size for
                // browsers with JS disabled/before the first effect run.
                maxHeight: position.maxHeight,
              }}
              className={cn(
                // Requested sizing: ~300px on mobile (<640px), ~400px
                // (~8 rows) from sm: up — the starting point maxHeight
                // above dynamically tightens per available space.
                // overflow-y-auto is what actually handles a longer result
                // list now that the panel can no longer be clipped by an
                // ancestor's overflow-hidden.
                'z-[100] max-h-[300px] overflow-y-auto rounded-lg border border-line bg-surface py-2 u-lift sm:max-h-[400px]',
                variant === 'hero' ? 'text-ink' : '',
              )}
            >
              {showSuggestions ? (
                <>
                  {history.length > 0 ? (
                    <>
                      <p className="u-eyebrow px-4 pb-1.5 pt-1 !normal-case !tracking-normal text-ink-25">
                        {t('listings.autocomplete.recentSearches')}
                      </p>
                      {history.map((item) => (
                        <button
                          key={item}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => submitFreeText(item)}
                          className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-[0.9375rem] sm:min-h-0 sm:text-[0.875rem] text-ink-70 transition-colors hover:bg-canvas-alt"
                        >
                          <Clock strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0 text-ink-45" />
                          <span className="min-w-0 flex-1 truncate">{item}</span>
                        </button>
                      ))}
                    </>
                  ) : null}
                  <p className="u-eyebrow px-4 pb-1.5 pt-1 !normal-case !tracking-normal text-ink-25">Exemples</p>
                  {suggestions.map((suggestion) => (
                    <button
                      key={suggestion}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => submitFreeText(suggestion)}
                      className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-[0.9375rem] sm:min-h-0 sm:text-[0.875rem] text-ink-70 transition-colors hover:bg-canvas-alt"
                    >
                      <SlidersHorizontal strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0 text-ink-45" />
                      <span className="min-w-0 flex-1 truncate">{suggestion}</span>
                    </button>
                  ))}
                </>
              ) : showEmpty ? (
                <p className="px-4 py-3 text-[0.8125rem] text-ink-45">
                  Aucun lieu ne correspond — Entrée pour rechercher &laquo;&nbsp;{value}&nbsp;&raquo;.
                </p>
              ) : (
                <>
                  {showRecentSearches ? (
                    <>
                      <p className="u-eyebrow px-4 pb-1.5 pt-1 !normal-case !tracking-normal text-ink-25">
                        {t('listings.autocomplete.recentSearches')}
                      </p>
                      {recentSearches.map((entry) => (
                        <button
                          key={entry.href}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setOpen(false);
                            router.push(entry.href);
                          }}
                          className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-[0.9375rem] sm:min-h-0 sm:text-[0.875rem] text-ink-70 transition-colors hover:bg-canvas-alt"
                        >
                          <Clock strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0 text-ink-45" />
                          <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                        </button>
                      ))}
                    </>
                  ) : null}
                  {results.map((result, i) => {
                    const Icon = TYPE_ICON[result.type] || MapPin;
                    const active = i === activeIndex;
                    const label = result.label;
                    // What follows the name: another city's commune names its
                    // city (not the one already chosen beside the box); a
                    // Kinshasa quartier or landmark its commune.
                    const tail =
                      result.type === 'city'
                        ? null
                        : result.city && result.city !== DEFAULT_CITY
                          ? result.city === scopedCity
                            ? null
                            : result.city
                          : result.type !== 'commune'
                            ? result.commune
                            : null;
                    const counted = (result.type === 'commune' || result.type === 'city') && result.count != null;
                    return (
                      <button
                        key={`${result.type}-${result.commune || result.city}-${result.label}`}
                        id={`${reactId}-option-${i}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseDown={(e) => e.preventDefault()}
                        // Hover highlights the row for a MOUSE only. On an
                        // iPhone a tap sends the hover events first, and when
                        // a hover handler changes the page Safari treats the
                        // tap as a hover and never sends the click: the row
                        // lit up and nothing happened (2026-11-14, "Kintambo
                        // does not click"). A finger gets no hover state.
                        onPointerEnter={(e) => {
                          if (e.pointerType === 'mouse') setActiveIndex(i);
                        }}
                        onClick={() => navigateTo(result)}
                        className={cn(
                          'flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-[0.9375rem] sm:min-h-0 sm:text-[0.875rem] transition-colors',
                          active ? 'bg-blue-tint text-blue-deep' : 'text-ink-70 hover:bg-canvas-alt',
                        )}
                      >
                        <Icon strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0 text-ink-45" />
                        <span className="min-w-0 flex-1 truncate">
                          <HighlightedLabel label={label} query={value} />
                          {tail ? <span className="ml-1.5 text-ink-45">— {tail}</span> : null}
                        </span>
                        {counted ? (
                          <span className="u-tabular shrink-0 text-xs text-ink-45">{result.count}</span>
                        ) : (
                          <span className="u-eyebrow shrink-0 !normal-case !tracking-normal text-ink-25">
                            {TYPE_LABEL_KEYS[result.type] ? t(TYPE_LABEL_KEYS[result.type]) : result.type}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
});
