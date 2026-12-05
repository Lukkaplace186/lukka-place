/**
 * Cities and the communes of cities other than Kinshasa, as rows of the
 * location autocomplete (hero city search, 2026-12-01). Pure — the browser's
 * LocationAutocomplete and /api/locations/autocomplete run the same merge, so
 * the list does not change shape when the API's answer lands.
 *
 * Why: the Kinshasa gazetteer (lib/gazetteer.js) is the only place list the
 * box had, so "lubum" suggested the Kinshasa quartier named Lubumbashi
 * (Kasa-Vubu) and "Kampemba" suggested nothing, while the parser behind Enter
 * already read both as Lubumbashi (lib/cities.js findCityMention). The
 * suggestions now say what Enter does.
 */
import { ALL_CITIES, CITIES, DEFAULT_CITY, cityOfCommune, communeLabel } from './cities';

/**
 * The hero's cities, in the owner's order (2026-10-24): Kinshasa, every city,
 * then the cities with the most demand. Likasi, Kananga, Boma and Muanda are
 * left out of this list only; typing them still finds them.
 */
export const HERO_CITY_ORDER = [DEFAULT_CITY, ALL_CITIES, 'Lubumbashi', 'Goma', 'Bukavu', 'Kisangani', 'Kolwezi', 'Matadi', 'Mbuji-Mayi'];

/** From this many letters a city match leads the list (findCityMention's own floor). */
const STRONG_QUERY_LENGTH = 4;
/** A half-typed commune of another city is offered from this many letters. */
const COMMUNE_QUERY_LENGTH = 3;

function fold(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function wordStarts(label, query) {
  const name = fold(label);
  return name.startsWith(query) || name.replace(/ /g, '').startsWith(query.replace(/ /g, '')) || name.split(' ').some((w) => w.startsWith(query));
}

/** Cities whose name starts with the query (2+ letters), e.g. "lubum", "mbuji". */
export function matchCities(query, limit = 3) {
  const q = fold(query);
  if (q.length < 2) return [];
  return CITIES.filter((c) => wordStarts(c.name, q))
    .slice(0, limit)
    .map((c) => ({ type: 'city', label: c.name, city: c.name }));
}

/**
 * Communes of cities other than Kinshasa (Kinshasa's are the gazetteer's).
 * With `onlyCity` (the city chosen beside the box), that city's alone, from
 * one letter, and all of them for an empty query.
 */
export function matchOtherCityCommunes(query, limit = 3, onlyCity = null) {
  const q = fold(query);
  if (!onlyCity && q.length < COMMUNE_QUERY_LENGTH) return [];
  const out = [];
  for (const city of CITIES) {
    if (city.name === DEFAULT_CITY) continue;
    if (onlyCity && city.name !== onlyCity) continue;
    for (const commune of city.communes) {
      const label = communeLabel(commune.key);
      // A commune named after its city ("Lubumbashi", "Goma") is the city row.
      if (fold(label) === fold(city.name)) continue;
      if (!q || wordStarts(label, q)) out.push({ type: 'commune', label, commune: commune.key, city: city.name });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * The gazetteer's Kinshasa matches with cities and other cities' communes
 * merged in. A city leads once the query is 4+ letters ("lubum", "goma");
 * shorter, Kinshasa's own places stay on top ("go" is Gombe before Goma) and
 * the city still shows below them.
 *
 * `chosenCity` (not Kinshasa): that city's communes lead, then the rest, so
 * typing a Kinshasa place still finds it (and picking it moves the search).
 */
export function mergePlaceSuggestions(query, gazetteerMatches = [], limit = 8, chosenCity = null) {
  const cities = matchCities(query);
  const others = matchOtherCityCommunes(query);
  const strong = fold(query).replace(/ /g, '').length >= STRONG_QUERY_LENGTH;
  const room = Math.max(limit - cities.length - Math.min(others.length, 2), 0);
  const own = chosenCity ? matchOtherCityCommunes(query, limit, chosenCity) : [];
  const ordered = strong
    ? [...own, ...cities, ...gazetteerMatches, ...others]
    : [...own, ...gazetteerMatches.slice(0, room), ...cities, ...others];
  const seen = new Set();
  const out = [];
  for (const row of ordered) {
    const key = `${row.type}:${row.commune || row.city || ''}:${row.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The hero's city options (its Ville select), in order, each with its live count
 * (`counts`: city name → listings, `total`: every city). A city missing from
 * a count that worked has none (0); when the count failed (`counts` null)
 * every figure is null, shown as nothing rather than a made-up 0.
 */
export function cityChoiceRows(counts = null, total = null) {
  return HERO_CITY_ORDER.filter((name) => name === ALL_CITIES || CITIES.some((c) => c.name === name)).map((name) => ({
    type: 'city',
    label: name,
    city: name,
    count: name === ALL_CITIES ? (Number.isFinite(total) ? total : null) : counts ? (Number.isFinite(counts[name]) ? counts[name] : 0) : null,
  }));
}

/**
 * The app home's commune chips for the city chosen on its card (2026-12-03):
 * that city's communes with listings, in the order given (most listings
 * first); "Toutes les villes" keeps the busiest anywhere. A commune with no
 * city in lib/cities.js is Kinshasa's, as everywhere else.
 *
 * @param {{commune: string}[]} communes
 * @param {string} ville a city name or ALL_CITIES
 * @param {number} limit
 */
export function cityCommuneChips(communes = [], ville = DEFAULT_CITY, limit = 8) {
  return communes
    .filter(({ commune }) => ville === ALL_CITIES || (cityOfCommune(commune) || DEFAULT_CITY) === ville)
    .slice(0, limit);
}

/**
 * The results page of a commune that has no guide page, in its own city:
 * "Kampemba" opens /listings?ville=Lubumbashi&commune=Kampemba.
 */
export function communeResultsHref(commune) {
  const qs = new URLSearchParams();
  const city = cityOfCommune(commune);
  if (city && city !== DEFAULT_CITY) qs.set('ville', city);
  qs.set('commune', commune);
  return `/listings?${qs.toString()}`;
}
