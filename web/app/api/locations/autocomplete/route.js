import { NextResponse } from 'next/server';
import { getPopularCommunes } from '@/lib/listings';
import { getCityListingCounts } from '@/lib/publicCities';
import { searchGazetteer, findLocationMention, defaultCommuneOrder } from '@/lib/gazetteer';
import { matchOtherCityCommunes, mergePlaceSuggestions } from '@/lib/placeSuggestions';
import { DEFAULT_CITY, findCity } from '@/lib/cities';

const MAX_RESULTS = 8;

/**
 * GET /api/locations/autocomplete?q=...[&city=…][&transaction_type=…][&lease_term=…]
 *
 * Three data sources, merged:
 *  - lib/gazetteer.js: real Kinshasa commune/quartier/landmark names,
 *    searched in-memory (a few hundred short strings, sub-millisecond).
 *  - lib/placeSuggestions.js: the cities, and the communes of cities other
 *    than Kinshasa (lib/cities.js), so "lubum" offers Lubumbashi the city
 *    rather than the Kinshasa quartier of that name (hero city search,
 *    2026-12-01).
 *  - real approved-listing counts: per commune (lib/listings.js
 *    getPopularCommunes) and per city (lib/publicCities.js
 *    getCityListingCounts, counted the way the search filters).
 *
 * Real counts are attached to commune and city suggestions only — there is no
 * per-quartier or per-landmark count in the data (quartier is free-text on
 * `properties`, landmarks aren't tracked against listings at all), and
 * inventing one would break the no-fabricated-data rule the rest of this
 * app follows. A quartier/landmark suggestion is still a real place; it can
 * legitimately route to zero results, and /listings' own empty state
 * already handles that honestly (real popular-commune fallbacks, not a
 * dead end).
 *
 * `city=Lubumbashi` (the homepage's Ville select): that city's communes
 * lead, and the empty box lists every one of them with its count.
 *
 * The commune-count query is cached for 60s in module scope — this runs on
 * every keystroke from every visitor, and commune listing counts change on
 * the order of "a new listing got approved", not per second.
 */
let communeCountsCache = null;
let communeCountsCachedAt = 0;
const COMMUNE_COUNTS_TTL_MS = 60_000;

async function getCommuneCountMap() {
  const now = Date.now();
  if (communeCountsCache && now - communeCountsCachedAt < COMMUNE_COUNTS_TTL_MS) {
    return communeCountsCache;
  }
  // Every commune with a listing (there are fewer than 200), so a commune
  // missing from the map has none.
  const rows = await getPopularCommunes(200);
  communeCountsCache = new Map(rows.map((r) => [r.commune, r.count]));
  communeCountsCachedAt = now;
  return communeCountsCache;
}

function withCounts(rows, communeCounts, cityCounts) {
  return rows.map((m) => ({
    type: m.type,
    label: m.label,
    commune: m.commune ?? null,
    city: m.city ?? null,
    count:
      m.type === 'commune'
        ? (communeCounts.get(m.commune) ?? null)
        : m.type === 'city'
          ? (cityCounts ? (cityCounts.cities[m.city] ?? 0) : null)
          : null,
  }));
}

export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim();
  // The city chosen beside the box (the homepage's Ville select): outside
  // Kinshasa its communes lead, and the empty box lists them all.
  const chosen = findCity(searchParams.get('city'));
  const chosenCity = chosen && chosen.name !== DEFAULT_CITY ? chosen.name : null;
  // City counts follow the tab the box searches in. A short-stay search
  // (lease_term) is narrower than any purpose: no city figure rather than a
  // wrong one.
  const transactionType = searchParams.get('transaction_type') || '';
  const cityCountsFor = () => (searchParams.get('lease_term') ? Promise.resolve(null) : getCityListingCounts(transactionType));

  const counts = await getCommuneCountMap();

  if (!q && chosenCity) {
    // Every commune of that city, those with listings first. The count map
    // holds every commune with a listing, so one missing from it has none.
    const rows = matchOtherCityCommunes('', 100, chosenCity)
      .map((m) => ({ ...m, count: counts.get(m.commune) ?? 0 }))
      .sort((a, b) => b.count - a.count);
    return NextResponse.json({ results: rows });
  }

  if (!q) {
    // Empty/focused state: real communes, ranked by real listing count when
    // any commune has one, falling back to the curated default order when
    // none do.
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([commune]) => commune);
    const order = ranked.length > 0 ? ranked : defaultCommuneOrder();
    const results = order.slice(0, MAX_RESULTS).map((commune) => ({
      type: 'commune',
      label: commune,
      commune,
      city: null,
      count: counts.get(commune) ?? null,
    }));
    return NextResponse.json({ results });
  }

  let matches = searchGazetteer(q, MAX_RESULTS);
  // A whole sentence ("villa ma campagne 2000$") is not a substring of any
  // place name, so the search above finds nothing in it. Offer the place the
  // sentence names instead — the same reading lib/searchParser.js applies on
  // submit, so the suggestion and the search agree.
  if (matches.length === 0 && /\s/.test(q)) {
    const mention = findLocationMention(q);
    if (mention) matches = [mention];
  }
  const merged = mergePlaceSuggestions(q, matches, MAX_RESULTS, chosenCity);
  const cityCounts = merged.some((m) => m.type === 'city') ? await cityCountsFor() : null;
  return NextResponse.json({ results: withCounts(merged, counts, cityCounts) });
}
