/**
 * lib/mapViewport.js
 *
 * Pure helpers for the /listings viewport map (components/ListingsMap.js) and
 * the endpoint behind it (app/api/listings/map/route.js). No Maps globals and
 * no database — the browser key cannot run on localhost (web/CLAUDE.md), so
 * everything that decides what the map asks for and where a marker sits is a
 * plain function over plain data, pinned by tests/unit/map-viewport.test.js.
 *
 * THE MODEL (Rightmove / Zillow)
 * ------------------------------
 * The list pane is paginated, 12 cards a page. The map is not: it shows every
 * listing matching the active filters inside the visible area, and asks again
 * whenever the visitor stops panning or zooming. Filters and area combine —
 * "2 chambres" still applies after panning out of Bandal — but the LOCATION
 * filters (commune, quartier, radius) are the one exception: on the map they
 * decide where the map first opens, and after that the viewport is the area.
 * Keeping `commune = Bandalungwa` as a hard constraint would make panning out
 * of Bandal load nothing, which is the behaviour this replaced.
 */

import { COMMUNE_CENTROIDS, inferListingCommune } from './geocoding';
import { CITIES, CITY_DEFAULT_ZOOM, DEFAULT_CITY, cityCenter, cityEnvelope, cityOfCommune, communeLabel, findCity } from './cities';

export const MAP_BOUNDS_PARAMS = ['sw_lat', 'sw_lng', 'ne_lat', 'ne_lng'];

/** Filters that say WHERE to look. On the map the viewport replaces them. */
export const LOCATION_FILTER_PARAMS = ['commune', 'quartier', 'radius', 'near'];

/**
 * Params that never change WHICH listings match: paging and sort belong to the
 * list pane, `view` to the layout, and the bounds are added per request.
 */
const NON_FILTER_PARAMS = new Set(['page', 'sort', 'view', 'extent', ...MAP_BOUNDS_PARAMS]);

/**
 * Where the map opens when the search names no place: the Kinshasa core
 * (Gombe, Lingwala, Kasa-Vubu, Kintambo, Kalamu). A fit to the extent of every
 * listing was used first, and on a portrait phone that box — wider than it is
 * tall — zoomed out until the river and Brazzaville filled the screen.
 * Zoom 13, not 12.5: the styled raster map rounds fractional zooms anyway.
 * Centred between Gombe and Lemba (2026-10-07): at -4.325 a desktop map was
 * half river with Brazzaville labelled across the top. Now the river is a strip
 * along the top edge and the city fills the rest.
 */
export const KINSHASA_DEFAULT_VIEW = { center: { lat: -4.355, lng: 15.3 }, zoom: 13 };

/**
 * Where /listings' map opens when no place is searched (2026-11-28, owner):
 * the whole of Kinshasa, "a marketplace seen from above", so a visitor sees
 * homes across every commune, never a guessed area or their GPS position.
 * Framed from the top (owner's screenshot, 2026-11-28): the river bank,
 * latitude `top`, sits right under the floating search bar on any screen
 * height, so the city fills the phone below it and Brazzaville (all north of
 * the river; the northernmost listing is at -4.300) is behind the bar
 * (cityViewFor). Zoom 12, centred on the listings (lng 15.284, they lean to
 * Ngaliema): on an iPhone it holds 97% of rentals and 95% of sales; 12.5
 * held 83% / 76%, 13 64% / 47% (owner chose 12 to show as many "Voir N
 * biens" as possible). `center` is the same view on an 812px phone, for a
 * map that cannot measure itself. KINSHASA_DEFAULT_VIEW stays the projects
 * map's view.
 */
export const KINSHASA_CITY_VIEW = { top: -4.292, center: { lat: -4.3981, lng: 15.284 }, zoom: 12 };

/**
 * The city view for a map `height` px tall whose floating controls cover its
 * top `topInset` px: the centre that puts latitude `view.top` at the
 * controls' bottom edge. Pure (Web Mercator, metres per pixel at the zoom).
 */
export function cityViewFor(view, height, topInset = 0) {
  if (!Number.isFinite(view?.top) || !(height > 0)) return { center: view.center, zoom: view.zoom };
  const metresPerPixel = (156543.03392 * Math.cos((view.top * Math.PI) / 180)) / 2 ** view.zoom;
  const lat = view.top - ((height / 2 - topInset) * metresPerPixel) / 111320;
  return { center: { lat, lng: view.center.lng }, zoom: view.zoom };
}

/** A searched commune opens this close — the whole commune, not the city. */
export const COMMUNE_VIEW_ZOOM = 14;
/** A searched quartier opens a step closer than its commune. */
export const QUARTIER_VIEW_ZOOM = 15;
/**
 * A quartier geocode further than this from its own commune is a same-named
 * place somewhere else ("Industriel", "Salongo" exist in several communes),
 * and the map opens on the commune instead.
 */
const QUARTIER_MAX_DISTANCE_KM = 5;

/**
 * A generous envelope around Kinshasa province. The extent fallback ignores
 * stored coordinates outside it, so one mistyped or swapped latitude can never
 * drag the opening view across the continent; a geocoded place outside it is
 * not the Kinshasa place that was searched.
 */
export const KINSHASA_PROVINCE_ENVELOPE = { south: -5.1, north: -3.9, west: 15.0, east: 16.6 };

/**
 * Where the map opens for a city with no place named in it: Kinshasa's core
 * view, or another city's geocoded centre at CITY_DEFAULT_ZOOM (lib/cities.js).
 */
export function defaultViewForCity(villeOrParams) {
  // A city name, or the page's params (URLSearchParams or a plain object).
  const ville = villeOrParams && typeof villeOrParams === 'object' ? readParam(villeOrParams, 'ville') : villeOrParams;
  const city = findCity(ville);
  if (!city || city.name === DEFAULT_CITY) return KINSHASA_DEFAULT_VIEW;
  const center = cityCenter(city.name);
  return center ? { center, zoom: CITY_DEFAULT_ZOOM } : KINSHASA_DEFAULT_VIEW;
}

/** Web Mercator y in [0, 1] for a latitude, and back. */
function mercatorY(lat) {
  const sin = Math.min(Math.max(Math.sin((lat * Math.PI) / 180), -0.9999), 0.9999);
  return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
}
function latFromMercatorY(y) {
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/**
 * The centre + whole-number zoom that shows all of `bounds` in a map of
 * `size` pixels, keeping `padding` px clear on every side (the count pill and
 * the zoom buttons float over the edges). Pure — no Maps API — so the city
 * switch can fly straight to it instead of landing and then re-fitting.
 */
export function viewForBounds(bounds, size, { padding = 48, minZoom = 11, maxZoom = 15 } = {}) {
  if (!bounds) return null;
  const width = Math.max(1, (size?.width || 360) - 2 * padding);
  const height = Math.max(1, (size?.height || 360) - 2 * padding);
  const yNorth = mercatorY(bounds.north);
  const ySouth = mercatorY(bounds.south);
  const dx = Math.max((bounds.east - bounds.west) / 360, 1e-9);
  const dy = Math.max(ySouth - yNorth, 1e-9);
  const fit = Math.floor(Math.log2(Math.min(width / (dx * 256), height / (dy * 256))));
  const zoom = Math.min(maxZoom, Math.max(minZoom, fit));
  return {
    center: { lat: latFromMercatorY((yNorth + ySouth) / 2), lng: (bounds.east + bounds.west) / 2 },
    zoom,
  };
}

/**
 * Where the map opens on a city other than Kinshasa: framed on that city's
 * matching listings, so "Lubumbashi" shows all 11 rather than the 4 that
 * happen to sit within a fixed zoom of the city centre. The extent is clipped
 * to the city's own box first, so one bad coordinate cannot pull the view
 * away, and the zoom never goes deeper than one step past the city view.
 * Kinshasa keeps its fixed core view: a fit to its listings' extent zoomed a
 * phone out to Brazzaville (see KINSHASA_DEFAULT_VIEW). null = use the
 * city's default view.
 */
/**
 * Whether the opening view of this city depends on its listings' extent
 * (cityResultsView). Kinshasa never does, so the map does not wait for an
 * extent request there (2026-12-04: it cost a round trip on every opening).
 */
export function cityOpensOnExtent(ville) {
  const city = findCity(ville);
  return Boolean(city && city.name !== DEFAULT_CITY && cityEnvelope(city.name));
}

export function cityResultsView(ville, extent, size) {
  const city = findCity(ville);
  if (!city || city.name === DEFAULT_CITY || !extent) return null;
  const envelope = cityEnvelope(city.name);
  if (!envelope) return null;
  const clipped = {
    south: Math.max(extent.south, envelope.south),
    north: Math.min(extent.north, envelope.north),
    west: Math.max(extent.west, envelope.west),
    east: Math.min(extent.east, envelope.east),
  };
  if (clipped.south > clipped.north || clipped.west > clipped.east) return null;
  return viewForBounds(clipped, size, { maxZoom: CITY_DEFAULT_ZOOM + 1 });
}

/** The sanity box for a city's points: Kinshasa province, or the city's own. */
export function envelopeForCity(name) {
  return (name && name !== DEFAULT_CITY && cityEnvelope(name)) || KINSHASA_PROVINCE_ENVELOPE;
}

/** Is a point inside any city Lukka Place covers ("Autour de moi")? */
export function inCoveredArea(point) {
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return false;
  return CITIES.some((city) => boundsContain(envelopeForCity(city.name), point));
}

/** How long the map must sit still before it asks for markers. */
export const FETCH_DEBOUNCE_MS = 350;

/**
 * Each request covers the viewport plus this much on every side, so a short
 * pan stays inside the area already fetched and needs no request at all.
 */
export const VIEWPORT_PAD_RATIO = 0.25;

function firstValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

function readParam(searchParamsLike, key) {
  if (!searchParamsLike) return undefined;
  return typeof searchParamsLike.get === 'function'
    ? searchParamsLike.get(key) ?? undefined
    : firstValue(searchParamsLike[key]);
}

/**
 * The four bounds params → `{ south, west, north, east }`.
 *
 * `{ bounds: null }` when none are present (a caller may legitimately ask
 * without an area), `{ error }` when some are present but unusable — a
 * half-specified box is a client bug, and silently widening it to the whole
 * city would hide that.
 *
 * No antimeridian handling: a box with west > east is refused rather than
 * interpreted as wrapping. Nothing this product lists is anywhere near ±180°.
 */
export function parseBounds(searchParamsLike) {
  const raw = MAP_BOUNDS_PARAMS.map((key) => readParam(searchParamsLike, key));
  if (raw.every((value) => value === undefined || value === null || value === '')) return { bounds: null };

  const [south, west, north, east] = raw.map((value) => Number.parseFloat(value));
  if (![south, west, north, east].every(Number.isFinite)) {
    return { error: 'sw_lat, sw_lng, ne_lat and ne_lng must all be numbers' };
  }
  if (south < -90 || north > 90 || west < -180 || east > 180) {
    return { error: 'bounds out of range' };
  }
  if (south > north || west > east) {
    return { error: 'south-west corner must be below and left of north-east' };
  }
  return { bounds: { south, west, north, east } };
}

/** `{ south, west, north, east }` → the four query params, at ~10cm precision. */
export function boundsToQuery(bounds) {
  return {
    sw_lat: bounds.south.toFixed(6),
    sw_lng: bounds.west.toFixed(6),
    ne_lat: bounds.north.toFixed(6),
    ne_lng: bounds.east.toFixed(6),
  };
}

/** Grow a box by `ratio` of its own size on each side, clamped to the globe. */
export function padBounds(bounds, ratio = VIEWPORT_PAD_RATIO) {
  const latPad = (bounds.north - bounds.south) * ratio;
  const lngPad = (bounds.east - bounds.west) * ratio;
  return {
    south: Math.max(-90, bounds.south - latPad),
    north: Math.min(90, bounds.north + latPad),
    west: Math.max(-180, bounds.west - lngPad),
    east: Math.min(180, bounds.east + lngPad),
  };
}

export function boundsContain(bounds, { lat, lng }) {
  return lat >= bounds.south && lat <= bounds.north && lng >= bounds.west && lng <= bounds.east;
}

/** Is `inner` entirely inside `outer`? Used to skip a request a pan does not need. */
export function boundsWithin(inner, outer) {
  return Boolean(
    inner && outer
      && inner.south >= outer.south && inner.north <= outer.north
      && inner.west >= outer.west && inner.east <= outer.east,
  );
}

/**
 * The filter part of the current URL, as a canonical query string: sorted
 * keys, empty values dropped, paging/sort/view removed. Two URLs that would
 * return the same markers produce the same string, so it doubles as the
 * "did the filters actually change?" key.
 *
 * @param {URLSearchParams|Record<string,string|string[]>} params
 */
export function mapFilterQuery(params) {
  const entries = [];
  const push = (key, value) => {
    const v = firstValue(value);
    if (v === undefined || v === null || String(v).trim() === '' || NON_FILTER_PARAMS.has(key)) return;
    entries.push([key, String(v)]);
  };

  if (params && typeof params.forEach === 'function' && typeof params.get === 'function') {
    params.forEach((value, key) => push(key, value));
  } else {
    for (const [key, value] of Object.entries(params || {})) push(key, value);
  }

  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return new URLSearchParams(entries).toString();
}

/**
 * The place the map should open on for these filters, or null when the search
 * names none. A radius of 'citywide' is an explicit "not this commune" and
 * names no place either.
 */
/**
 * Every commune the search names, `commune` first then `communes`
 * ("Ngaliema ou Gombe"), each once, at most five (lib/searchQuery.js). Empty
 * when the search widened to the whole city.
 */
export function chosenCommunes(params) {
  if (readParam(params, 'radius') === 'citywide') return [];
  const names = [readParam(params, 'commune'), ...String(readParam(params, 'communes') || '').split(',')]
    .map((name) => String(name || '').trim())
    .filter(Boolean);
  return [...new Set(names)].slice(0, 5);
}

/**
 * Several communes and no quartier or landmark: the map opens on the
 * listings that match them (their extent), not on the whole city and not on
 * the first commune alone (2026-12-03, owner review: "83 résultats" in the
 * list, "454 biens sur la carte" at the city view).
 */
export function opensOnCommunes(params) {
  if (chosenCommunes(params).length < 2) return false;
  return !readParam(params, 'quartier') && !readParam(params, 'near');
}

export function locationTarget(params) {
  const commune = readParam(params, 'commune') || null;
  const quartier = readParam(params, 'quartier') || null;
  if (!commune || readParam(params, 'radius') === 'citywide') return null;
  return { commune, quartier, near: readParam(params, 'near') || null };
}

/**
 * Geocoder queries for a target: `{ commune, quartier, near }`, each null when
 * not searched. `near` is a landmark the visitor picked ("St Luc", in
 * Ngaliema) — a place to centre on, never a text filter (see
 * LocationAutocomplete's navigateTo).
 */
export function locationGeocodeQueries(target) {
  if (!target?.commune) return { commune: null, quartier: null, near: null };
  // The commune's own city (Kinshasa for its 24 and for an unknown name), and
  // a suffixed key by its plain name: "Commune de Kalamu, Boma".
  const city = cityOfCommune(target.commune) || DEFAULT_CITY;
  const name = communeLabel(target.commune);
  return {
    commune: `Commune de ${name}, ${city}, RD Congo`,
    quartier: target.quartier ? `${target.quartier}, ${name}, ${city}, RD Congo` : null,
    near: target.near ? `${target.near}, ${name}, ${city}, RD Congo` : null,
  };
}

/** Great-circle distance in km — plenty precise across one city. */
export function distanceKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/**
 * The opening view for a searched place — a CENTRE at a fixed zoom, never a fit
 * to Google's viewport for it. That viewport is what broke "Limete": Google's
 * box for the commune reaches into the river, fitting it zoomed the phone out
 * to the Pool Malebo and Brazzaville, and the search looked ignored.
 *
 * @param {{commune: string, quartier: string|null}} target
 * @param {{commune?: {lat:number,lng:number}|null, quartier?: {lat:number,lng:number}|null}} geocoded
 *   Points the geocoder returned for `locationGeocodeQueries(target)`; null
 *   for a query that failed or came back at city level.
 * @returns {{center: {lat:number,lng:number}, zoom: number}|null}
 *   null only when neither a geocoded point nor a known centroid exists — the
 *   caller then falls back to the extent of the matching listings.
 */
export function targetView(target, { commune = null, quartier = null, near = null } = {}) {
  if (!target?.commune) return null;
  const envelope = envelopeForCity(cityOfCommune(target.commune));
  const inProvince = (point) =>
    Boolean(point && Number.isFinite(point.lat) && Number.isFinite(point.lng) && boundsContain(envelope, point));

  const communePoint = inProvince(commune) ? commune : COMMUNE_CENTROIDS[target.commune] || null;

  // A landmark is the most precise thing the visitor named — same sanity
  // rule as a quartier: it has to lie near the commune it was listed under.
  if (target.near && inProvince(near) && (!communePoint || distanceKm(near, communePoint) <= QUARTIER_MAX_DISTANCE_KM)) {
    return { center: { lat: near.lat, lng: near.lng }, zoom: QUARTIER_VIEW_ZOOM };
  }

  if (target.quartier && inProvince(quartier) && (!communePoint || distanceKm(quartier, communePoint) <= QUARTIER_MAX_DISTANCE_KM)) {
    return { center: { lat: quartier.lat, lng: quartier.lng }, zoom: QUARTIER_VIEW_ZOOM };
  }
  if (communePoint) return { center: { lat: communePoint.lat, lng: communePoint.lng }, zoom: COMMUNE_VIEW_ZOOM };
  return null;
}

/**
 * Where a listing's marker sits, from the row the map endpoint read.
 *
 *   - Stored coordinates (geocoded at publish time, or set by hand from
 *     /admin/listings/[id]) → that point, `approximate: false`.
 *   - None, but a known commune (its tag, or a commune named in its own
 *     address text) → that commune's verified centroid, `approximate: true`.
 *     The same fallback the map has always used; the UI says how many pins
 *     are placed this way.
 *   - Neither → null. The listing is counted as unlocated and gets no pin,
 *     never a made-up point.
 *
 * `lat`/`lng` arrive as numbers (the SQL casts them) or null.
 */
export function resolveMarkerPosition(row) {
  const lat = row?.lat === null || row?.lat === undefined ? NaN : Number(row.lat);
  const lng = row?.lng === null || row?.lng === undefined ? NaN : Number(row.lng);
  if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
    return { lat, lng, approximate: false };
  }

  const centroid = COMMUNE_CENTROIDS[inferListingCommune(row)];
  if (centroid) return { lat: centroid.lat, lng: centroid.lng, approximate: true };

  return null;
}
