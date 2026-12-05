'use client';

import Link from '@/components/LocaleLink';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LocateFixed, Loader2, X } from 'lucide-react';
import { appHaptic } from '@/lib/appBridge';
import MapZoneDraw from './MapZoneDraw';
import { ZONE_PARAM, keepPinInZone, parseZone, zoneBounds, zoneToParam } from '@/lib/mapZone';
import { setOptions, importLibrary } from '@googlemaps/js-api-loader';
import { placeResolvedListings } from '@/lib/geocoding';
import { compactPrice, priceZIndex } from '@/lib/mapIcons';
import { PILE_ZOOM_LIMIT, PILE_ZOOM_STEP, createPinLayer } from '@/lib/mapPinLayer';
import { spreadColocatedPins } from '@/lib/mapPinSpread';
import { getRecentIds } from '@/lib/recentlyViewed';
import { groupListingsByBuilding } from '@/lib/buildingGroups';
import { scatterCommuneListings } from '@/lib/communeScatter';
import { announceMapMoving } from '@/lib/mapMovingEvent';
import { baseMapOptions } from '@/lib/mapBase';
import { flyTo } from '@/lib/mapFly';
import { useCountUp } from '@/lib/useCountUp';
import { landmarkPoint } from '@/lib/landmarks';
import {
  FETCH_DEBOUNCE_MS,
  KINSHASA_CITY_VIEW,
  KINSHASA_DEFAULT_VIEW,
  boundsContain,
  cityOpensOnExtent,
  cityResultsView,
  cityViewFor,
  defaultViewForCity,
  envelopeForCity,
  inCoveredArea,
  boundsToQuery,
  boundsWithin,
  chosenCommunes,
  locationGeocodeQueries,
  locationTarget,
  opensOnCommunes,
  mapFilterQuery,
  padBounds,
  parseBounds,
  targetView,
  viewForBounds,
} from '@/lib/mapViewport';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { ALL_CITIES, DEFAULT_CITY } from '@/lib/cities';
import { useT } from '@/lib/i18n/client';
import { rememberListings } from '@/lib/mapListingCache';

/**
 * The /listings map, Rightmove / Zillow style: every listing matching the
 * active filters inside the visible area, re-fetched whenever the map comes to
 * rest — never just the 12 cards of the list page beside it.
 *
 * - **Data** comes from GET /api/listings/map (lib/listings.js getMapMarkers):
 *   lightweight markers for the padded viewport. A pan that stays inside the
 *   area already fetched costs no request; one that leaves it waits
 *   FETCH_DEBOUNCE_MS for the map to settle, and aborts whatever was still in
 *   flight.
 * - **Opening view.** Every URL param travels into this view (the list/map
 *   toggles copy the whole query string), so a search naming a place opens
 *   ON that place: the commune's geocoded point at zoom 14, or the quartier's
 *   at zoom 15 when it really lies in that commune (lib/mapViewport.js
 *   targetView). Deliberately a centre and a zoom, never a fit to Google's
 *   viewport for the place — Limete's reaches into the river, and fitting it
 *   opened a phone on Brazzaville. The visitor can then pan out and the other
 *   filters keep applying to the wider area. A search naming no place opens on
 *   the Kinshasa core (KINSHASA_DEFAULT_VIEW). Changing a non-location filter
 *   keeps the view where the visitor left it.
 * - **Every listing shows its price at every zoom.** Clustering, and later
 *   collapsing overlapping pills into dots, were both removed on explicit
 *   product direction: the price is what this map exists to show. Pins are
 *   HTML speech-bubble pills (lib/mapPinLayer.js); higher prices sit in front
 *   and the hovered/selected pin above everything.
 * - **Positions** are the stored coordinates, or the commune centroid for a
 *   listing without them — both jittered and fanned (lib/geocoding.js
 *   placeResolvedListings). No client-side geocoding of listings happens here;
 *   the only geocoder calls are for the opening view of a named place.
 * - **One plain-text counter pill** ("35 biens dans cette zone") on desktop.
 *   The ⓘ breakdown beside it (commune-centroid / unplaceable counts) was
 *   removed on product direction, 2026-09-23 — an icon nobody understood.
 *   On a phone the count is the "Voir N biens" button's job (MobileMapBar),
 *   so the pill appears there only while loading, on a failure, or when the
 *   answer is capped (it then says to zoom in instead of a false count).
 * - **"Autour de moi"** centres on the visitor's own position, only when they
 *   tap it, and only inside Kinshasa province: a diaspora visitor in Brussels
 *   is told so rather than flown to Belgium.
 *
 * **The list follows the map.** Once the visitor has moved the map themselves
 * — any view other than the one this component opened on — every settled view
 * is reported through `onAreaChange(bounds)`, and the caller writes it into
 * the URL (`sw_lat`…), which lists exactly the listings counted in the pill
 * (lib/listings.js getListings). The view we set ourselves (the opening view,
 * a new place) is never reported, so opening "Bandal" keeps the Bandal search
 * until the visitor pans. A URL that already carries an area opens on it.
 * `onInViewChange(count)` reports the pill's count, for the mobile Liste button.
 *
 * Tapping a pin opens MapListingPreview through `onListingSelect`. The marker
 * payload has no photos, so the full listing comes from the list page when it
 * is one of those 12, and from /api/listings?ids= otherwise.
 */
const MAPS_API_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;

/** The extent fallback never zooms in past a neighbourhood. */
const MAX_FIT_ZOOM = 15;
/**
 * A geocode whose own viewport is wider than this many degrees came back as
 * the city ("Kinshasa"), not the commune or quartier asked for — its point is
 * the city centre, not the place, and is ignored.
 */
const MAX_PLACE_SPAN_DEG = 0.35;

/** Geocoded points of named places, per tab — a place does not move. */
const placePointCache = new Map();

/**
 * Recent marker answers, per tab, keyed by the exact query. Toggling Liste →
 * Carte remounts this component on the same view, so its first fetch repeats
 * the last one: served from here, the pins are on screen at once instead of
 * after a round trip on a Kinshasa 3G connection. Short-lived on purpose — a
 * listing approved a minute ago should appear.
 */
const markerResponseCache = new Map();
const MARKER_CACHE_TTL_MS = 60_000;
const MARKER_CACHE_MAX = 16;

function cachedMarkers(key) {
  const hit = markerResponseCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > MARKER_CACHE_TTL_MS) {
    markerResponseCache.delete(key);
    return null;
  }
  return hit.body;
}

function rememberMarkers(key, body) {
  markerResponseCache.delete(key);
  markerResponseCache.set(key, { at: Date.now(), body });
  while (markerResponseCache.size > MARKER_CACHE_MAX) {
    markerResponseCache.delete(markerResponseCache.keys().next().value);
  }
}

/** Pins tapped in this tab, greyed like visited links alongside opened listings. */
const tappedThisSession = new Set();

function sameId(a, b) {
  return a != null && b != null && String(a) === String(b);
}

function toBounds(latLngBounds) {
  const ne = latLngBounds.getNorthEast();
  const sw = latLngBounds.getSouthWest();
  return { south: sw.lat(), west: sw.lng(), north: ne.lat(), east: ne.lng() };
}

function labelFor(group) {
  if (group.isBuilding) {
    // "dès $650" beside the building badge (navy, glyph + unit count:
    // mapPinLayer `units`), owner's pick B 2026-11-18. It replaced the text
    // "3 unités · dès $650" (2026-11-17). No price: the badge alone.
    return group.priceMin === null ? '' : `dès ${compactPrice(group.priceMin, 'sale')}`;
  }
  const listing = group.representative;
  return compactPrice(listing.price, listing.purpose, { pricePeriod: listing.price_period }) || 'N.C.';
}

function zIndexFor(group) {
  // Higher prices in front, so where two tags overlap the pricier one stays
  // readable. A building stands for several listings, so it sits one above
  // its own most expensive unit's price.
  return group.isBuilding ? priceZIndex(group.priceMax) + 1 : priceZIndex(group.representative.price);
}

/** One geocode → the place's point, or null for no match or a city-level answer. */
function geocodePoint(geocoder, address) {
  if (!geocoder || !address) return Promise.resolve(null);
  if (placePointCache.has(address)) return Promise.resolve(placePointCache.get(address));
  return new Promise((resolve) => {
    geocoder.geocode({ address, region: 'cd' }, (results, status) => {
      const geometry = status === 'OK' ? results?.[0]?.geometry : null;
      let point = null;
      if (geometry?.location) {
        const area = geometry.viewport || geometry.bounds;
        const span = area ? toBounds(area) : null;
        const cityLevel = span && (span.north - span.south > MAX_PLACE_SPAN_DEG || span.east - span.west > MAX_PLACE_SPAN_DEG);
        if (!cityLevel) point = { lat: geometry.location.lat(), lng: geometry.location.lng() };
      }
      placePointCache.set(address, point);
      resolve(point);
    });
  });
}

/** The opening view for a searched place: its centre at a fixed zoom (lib/mapViewport.js targetView). */
async function viewForTarget(geocoder, target) {
  const queries = locationGeocodeQueries(target);
  // A landmark with a verified stored point (lib/landmarks.js) needs no
  // geocoder round trip — and gets the same point the list measures from.
  const storedNear = landmarkPoint(target.commune, target.near);
  const [commune, quartier, near] = await Promise.all([
    geocodePoint(geocoder, queries.commune),
    geocodePoint(geocoder, queries.quartier),
    storedNear ? Promise.resolve(storedNear) : geocodePoint(geocoder, queries.near),
  ]);
  return targetView(target, { commune, quartier, near });
}

/** Last resort when a named place resolves to nothing at all: the box around what matches it. */
// One request per filter query for a minute: the map's early start (earlyRef)
// and its opening view share it (2026-12-04).
const extentCache = new Map();
const EXTENT_CACHE_TTL_MS = 60_000;

function loadExtent(filterQuery) {
  const hit = extentCache.get(filterQuery);
  if (hit && Date.now() - hit.at < EXTENT_CACHE_TTL_MS) return hit.promise;
  const qs = new URLSearchParams(filterQuery);
  qs.set('extent', '1');
  const promise = fetch(`/api/listings/map?${qs}`)
    .then((response) => (response.ok ? response.json() : null))
    .then((body) => body?.extent || null)
    .catch((err) => {
      console.error('[ListingsMap] extent fetch failed', err);
      extentCache.delete(filterQuery);
      return null;
    });
  extentCache.set(filterQuery, { at: Date.now(), promise });
  while (extentCache.size > MARKER_CACHE_MAX) extentCache.delete(extentCache.keys().next().value);
  return promise;
}

async function fetchExtent(filterQuery, { pad = true } = {}) {
  const extent = await loadExtent(filterQuery);
  if (!extent) return null;
  return pad ? padBounds(extent, 0.08) : extent;
}

/** Centre + zoom, to tell a visitor's pan or zoom from the view we set ourselves. */
function viewKey(map) {
  const center = map.getCenter();
  return center ? `${map.getZoom()}:${center.lat().toFixed(5)}:${center.lng().toFixed(5)}` : null;
}

/**
 * Resolves once the map has stopped moving: its next `idle`, or after
 * `timeoutMs` when nothing was moving (no `idle` comes then). Counting pins
 * before this read a view still in flight — "0 biens dans cette zone" on a
 * city switch.
 */
function settled(map, timeoutMs = 800) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      listener.remove();
      resolve();
    }, timeoutMs);
    const listener = google.maps.event.addListenerOnce(map, 'idle', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * How far the phone map's floating controls reach into the map, in pixels:
 * the search and chips from the top (ListingsSplitView data-map-chrome), the
 * "Voir N biens" / "Liste" pills from the bottom (MobileMapBar data-map-bar).
 * 0 where they are not shown (desktop) or slid away while the map moves.
 * (2026-11-28, owner: the header covered pins on the first view.)
 */
function chromeInsets(map) {
  const div = map?.getDiv?.();
  const layer = div?.closest?.('[data-map-layer]');
  if (!div || !layer) return { top: 0, bottom: 0 };
  const box = div.getBoundingClientRect();
  const top = layer.querySelector('[data-map-chrome]')?.getBoundingClientRect();
  const bar = layer.querySelector('[data-map-bar]')?.getBoundingClientRect();
  const inset = (value) => Math.min(Math.max(0, Math.round(value)), box.height * 0.3);
  return {
    top: top?.height ? inset(top.bottom - box.top) : 0,
    bottom: bar?.height ? inset(box.bottom - bar.top) : 0,
  };
}

/** A view moved so its centre sits in the middle of the uncovered map, not under the controls. */
function clearOfChrome(map, view) {
  const { top, bottom } = chromeInsets(map);
  const shift = (top - bottom) / 2;
  if (!view?.center || !Number.isFinite(view.zoom) || !shift) return view;
  const lat = typeof view.center.lat === 'function' ? view.center.lat() : view.center.lat;
  const lng = typeof view.center.lng === 'function' ? view.center.lng() : view.center.lng;
  // Web Mercator: metres per screen pixel at this latitude and zoom.
  const metresPerPixel = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** view.zoom;
  return { ...view, center: { lat: lat + (shift * metresPerPixel) / 111320, lng } };
}

function showView(map, view) {
  const { center, zoom } = clearOfChrome(map, view);
  map.setCenter(center);
  map.setZoom(zoom);
}

/** fitBounds padding that keeps the fitted area clear of the phone's controls. */
function fitPadding(map, base) {
  const { top, bottom } = chromeInsets(map);
  return { top: base + top, right: base, bottom: base + bottom, left: base };
}

function fitTo(map, bounds, { exact = false, home = KINSHASA_DEFAULT_VIEW } = {}) {
  if (!bounds) {
    showView(map, home);
    return;
  }
  // A saved map area: back to that box as closely as the zoom steps allow.
  if (exact) {
    map.fitBounds(
      new google.maps.LatLngBounds({ lat: bounds.south, lng: bounds.west }, { lat: bounds.north, lng: bounds.east }),
      0,
    );
    return;
  }
  // One listing, or several on one point: a zero-size box would zoom to the street.
  if (bounds.north - bounds.south < 0.004 && bounds.east - bounds.west < 0.004) {
    showView(map, { center: { lat: (bounds.north + bounds.south) / 2, lng: (bounds.east + bounds.west) / 2 }, zoom: MAX_FIT_ZOOM - 1 });
    return;
  }
  map.fitBounds(
    new google.maps.LatLngBounds({ lat: bounds.south, lng: bounds.west }, { lat: bounds.north, lng: bounds.east }),
    fitPadding(map, 32),
  );
  google.maps.event.addListenerOnce(map, 'idle', () => {
    if (map.getZoom() > MAX_FIT_ZOOM) map.setZoom(MAX_FIT_ZOOM);
  });
}

export default function ListingsMap({
  params, pageListings, hoveredId, onMarkerHover, onListingSelect, onBuildingSelect, onAreaChange, onInViewChange,
  onVisibleIdsChange, revealId, onNearChange,
  // The app's "draw a zone" pencil (components/MapZoneDraw.js).
  zoneDraw = false,
}) {
  const t = useT();
  const router = useRouter();
  const elementRef = useRef(null);
  const mapRef = useRef(null);
  const geocoderRef = useRef(null);
  const layerRef = useRef(null);
  // listing id -> marker data, for the in-view counts
  const markerDataRef = useRef(new Map());
  const requestRef = useRef({ controller: null, timer: null, fetched: null, filterQuery: null, targetKey: null, positioning: false });
  const hoveredRef = useRef(null);
  const selectSeqRef = useRef(0);
  // The view we positioned the map on (null until it has settled there), and
  // the last view reported — see "The list follows the map" above.
  const areaRef = useRef({ baseline: null, reported: null });
  // Google listeners are registered once; they read the latest props from here.
  const propsRef = useRef({});

  const [status, setStatus] = useState(() => (MAPS_API_KEY ? 'loading' : 'error'));
  const [mapReady, setMapReady] = useState(false);
  // The Google map itself, as state: the effect below can build a new one
  // (its callbacks change identity on some filter changes), and whatever draws
  // on the map (MapZoneDraw) must be handed the current one, not the first.
  const [mapInstance, setMapInstance] = useState(null);
  const [locating, setLocating] = useState(false);
  const [notice, setNotice] = useState(null);
  // The words dropped from a search that matched nothing anywhere, and the
  // filter query that dropping produced (the banner lasts until it changes).
  const [relaxed, setRelaxed] = useState(null);
  const relaxRef = useRef({ run: null, checked: null, sourceQuery: null, producedQuery: null });
  const noticeTimerRef = useRef(null);
  const visibleKeyRef = useRef('');
  const [view, setView] = useState({ loaded: false, inView: 0, truncated: false, fetching: false, failed: false });

  const filterQuery = useMemo(() => mapFilterQuery(params), [params]);
  // Where the map opens with no place named: Kinshasa's core, or the picked
  // city's centre (CityPicker, lib/cities.js). Read from a ref by the Google
  // listeners, which are registered once.
  const homeView = useMemo(() => defaultViewForCity(params), [params]);
  const homeViewRef = useRef(homeView);
  // Declared before the effects that read it, so it is current when they run.
  useEffect(() => {
    homeViewRef.current = homeView;
  }, [homeView]);
  // The desktop pill's count rolls to its new value as the map moves.
  const shownInView = useCountUp(view.loaded && !view.failed ? view.inView : null);
  // Whether the URL currently carries a map area. Only its removal matters
  // here ("Effacer la zone"): the map then goes back to the searched place.
  const hasUrlArea = useMemo(() => Boolean(parseBounds(params).bounds), [params]);
  // The zone drawn by hand, read back from the URL (lib/mapZone.js).
  const urlZoneParam = typeof params?.get === 'function' ? params.get(ZONE_PARAM) : params?.[ZONE_PARAM];
  const urlZone = useMemo(() => parseZone(urlZoneParam), [urlZoneParam]);
  // Read by renderMarkers (a stable callback): pins stay inside the zone.
  const zoneRef = useRef(urlZone);
  useEffect(() => {
    zoneRef.current = urlZone;
  }, [urlZone]);
  // Drawing or clearing a zone goes through the URL: the pins, the count and
  // the list all read it from there. The map's box is set to the zone's own,
  // and the map frames the zone.
  const setZone = useCallback((points) => {
    const url = new URL(window.location.href);
    if (points) {
      appHaptic('light');
      url.searchParams.set(ZONE_PARAM, zoneToParam(points));
      for (const [key, value] of Object.entries(boundsToQuery(zoneBounds(points)))) url.searchParams.set(key, value);
    } else {
      url.searchParams.delete(ZONE_PARAM);
      for (const key of ['sw_lat', 'sw_lng', 'ne_lat', 'ne_lng']) url.searchParams.delete(key);
    }
    url.searchParams.delete('page');
    const next = `${url.pathname}?${url.searchParams.toString()}`;
    // Written to the address bar at once, before the map moves: framing the
    // zone fires the map's own "area changed" (onAreaChange in
    // ListingsSplitView), which copies window.location. router.replace lands
    // a moment later, so that copy used to come from the URL WITHOUT the
    // zone and erased it — a drawing then only zoomed (owner, 2026-11-27).
    window.history.replaceState(window.history.state, '', next);
    router.replace(next, { scroll: false });
    // Framing is the effect below's job: it runs on the zone in the URL, so
    // it also holds after the page re-renders, a reload or a shared link.
  }, [router]);
  const hadUrlAreaRef = useRef(hasUrlArea);

  // The whole city's pins, asked for as soon as the filters are known
  // (2026-12-04, owner: "loading into the map is a bit slow"). The map used to
  // ask only once Google Maps had loaded and the view had settled: page, map
  // code, Maps script, settle, THEN the prices, each a ~330 ms round trip from
  // Kinshasa. This request leaves while the Maps script is still loading;
  // fetchMarkers uses it for any view inside the city's box, so the first
  // pins and every later pan within the city need no request of their own.
  // "Toutes les villes" keeps the per-view requests (no single box).
  const earlyRef = useRef(null);
  useEffect(() => {
    const qs = new URLSearchParams(filterQuery);
    const ville = qs.get('ville') || DEFAULT_CITY;
    if (ville === ALL_CITIES) {
      earlyRef.current = null;
      return;
    }
    // A city framed on its listings needs their box too: asked for now.
    if (cityOpensOnExtent(ville)) loadExtent(filterQuery);
    const bounds = envelopeForCity(ville);
    for (const [key, value] of Object.entries(boundsToQuery(bounds))) qs.set(key, value);
    const cacheKey = qs.toString();
    const cached = cachedMarkers(cacheKey);
    const promise = cached
      ? Promise.resolve(cached)
      : fetch(`/api/listings/map?${cacheKey}`)
        .then((response) => (response.ok ? response.json() : null))
        .then((body) => {
          if (body) rememberMarkers(cacheKey, body);
          return body;
        })
        .catch(() => null);
    earlyRef.current = { filterQuery, bounds, promise };
  }, [filterQuery]);

  useEffect(() => {
    propsRef.current = { pageListings, onMarkerHover, onListingSelect, onBuildingSelect, onAreaChange, onVisibleIdsChange };
  });

  const updateCounts = useCallback((viewport) => {
    const visible = [];
    for (const marker of markerDataRef.current.values()) {
      if (boundsContain(viewport, marker)) visible.push(marker);
    }
    const inView = visible.length;
    setView((v) => (v.inView === inView ? v : { ...v, inView }));
    // West to east, the order the phone's swipeable cards walk them in.
    const ids = visible.sort((a, b) => a.lng - b.lng || b.lat - a.lat).map((m) => String(m.id));
    const key = ids.join(',');
    if (key !== visibleKeyRef.current) {
      visibleKeyRef.current = key;
      propsRef.current.onVisibleIdsChange?.(ids);
    }
  }, []);

  const applyHover = useCallback((id) => {
    hoveredRef.current = id;
    layerRef.current?.setActive(id);
  }, []);

  const selectListing = useCallback(async (id) => {
    const { pageListings: page, onListingSelect: select } = propsRef.current;
    if (!select) return;
    tappedThisSession.add(String(id));
    layerRef.current?.setVisited([...getRecentIds(), ...tappedThisSession]);
    const seq = ++selectSeqRef.current;
    const local = page?.find((listing) => sameId(listing.id, id));
    if (local) {
      // The phone's card row reads this cache, so the tapped card draws at
      // once instead of re-asking for a row the page already holds.
      rememberListings([local]);
      select(local);
      return;
    }
    try {
      const response = await fetch(`/api/listings?ids=${encodeURIComponent(id)}`);
      const body = await response.json();
      rememberListings(body.data);
      if (seq !== selectSeqRef.current) return;
      // An empty answer means the listing was unpublished since the pins
      // were fetched — nothing to preview, rather than a card for a ghost.
      select(body.data?.[0] ?? null);
    } catch (err) {
      console.error(`[ListingsMap] could not load listing #${id} for its preview`, err);
    }
  }, []);

  // "N projets neufs ici": a count of public projects in view, never pins —
  // projects have their own map (/projets). Asked once per settled view.
  const [projectsHere, setProjectsHere] = useState(0);
  const projectsKeyRef = useRef(null);
  const refreshProjectsHere = useCallback((viewport) => {
    const qs = new URLSearchParams(boundsToQuery(viewport)).toString();
    if (projectsKeyRef.current === qs) return;
    projectsKeyRef.current = qs;
    fetch(`/api/projects/count?${qs}`)
      .then((r) => (r.ok ? r.json() : { count: 0 }))
      .then((body) => { if (projectsKeyRef.current === qs) setProjectsHere(Number(body.count) || 0); })
      .catch(() => {});
  }, []);

  const renderMarkers = useCallback((markers) => {
    const map = mapRef.current;
    if (!map) return;

    markerDataRef.current = new Map(markers.map((m) => [String(m.id), m]));

    // Listings that only know their commune are scattered over it, each with
    // its own price (lib/communeScatter.js, owner 2026-11-18: no "N biens ·
    // commune" bubble, no ring). Then the same three passes PropertyMap
    // uses: group units of one building, fan listings sharing a base point
    // onto a ring (privacy jitter included), then the screen-space
    // de-overlap net.
    const groups = groupListingsByBuilding(scatterCommuneListings(markers));
    const bases = groups.map((group) => {
      const r = group.representative;
      return {
        id: r.id,
        group,
        base: {
          lat: r.lat,
          lng: r.lng,
          source: r.approximate ? 'commune_fallback' : 'existing',
          precise: !r.approximate,
          // Every unit of a developer's building shares its exact pin; a
          // scattered commune listing is already spread, so no ring either.
          exact: group.listings.every((l) => l.exact || l.scattered),
        },
      };
    });
    const placements = placeResolvedListings(bases);
    const placed = [];
    for (const { id, group } of bases) {
      const p = placements.get(id);
      if (p) placed.push({ id, group, lat: p.lat, lng: p.lng });
    }
    const positions = spreadColocatedPins(placed.map(({ id, lat, lng }) => ({ id, lat, lng })));
    const zone = zoneRef.current;

    const pins = [];
    for (const { id, group } of placed) {
      const spread = positions.get(id);
      if (!spread) continue;
      const r = group.representative;
      // A drawn zone: the privacy blur must not carry a pin over the line
      // (lib/mapZone.js keepPinInZone); the server checked the real point.
      const position = zone ? keepPinInZone(zone, { lat: r.lat, lng: r.lng }, spread) : spread;
      pins.push({
        key: group.key,
        id: group.isBuilding ? null : String(r.id),
        lat: position.lat,
        lng: position.lng,
        label: labelFor(group),
        title: group.isBuilding ? (group.buildingName || r.title) : r.title,
        building: group.isBuilding,
        units: group.isBuilding ? group.unitCount : 0,
        verified: !group.isBuilding && Boolean(r.verified),
        zIndex: zIndexFor(group),
        group,
      });
    }
    layerRef.current?.setPins(pins);
    layerRef.current?.setActive(hoveredRef.current);
  }, []);

  const fetchMarkers = useCallback(async ({ force = false } = {}) => {
    const map = mapRef.current;
    const req = requestRef.current;
    const latLngBounds = map?.getBounds();
    if (!latLngBounds || req.filterQuery === null || req.positioning) return;

    const viewport = toBounds(latLngBounds);
    updateCounts(viewport);
    refreshProjectsHere(viewport);

    const fetched = req.fetched;
    if (!force && fetched && fetched.filterQuery === req.filterQuery && !fetched.truncated && boundsWithin(viewport, fetched.bounds)) {
      return;
    }

    const bounds = padBounds(viewport);
    const filterQuery = req.filterQuery;
    req.controller?.abort();
    const controller = new AbortController();
    req.controller = controller;
    setView((v) => ({ ...v, fetching: true, failed: false }));

    try {
      // The whole city's pins, already on their way (earlyRef above), cover
      // this view: wait for them instead of asking again.
      let body = null;
      let fetchedBounds = bounds;
      const early = earlyRef.current;
      if (early && early.filterQuery === filterQuery && boundsWithin(viewport, early.bounds)) {
        const earlyBody = await early.promise;
        if (earlyBody && !earlyBody.truncated) {
          body = earlyBody;
          fetchedBounds = early.bounds;
        }
      }
      if (!body) {
        const qs = new URLSearchParams(filterQuery);
        for (const [key, value] of Object.entries(boundsToQuery(bounds))) qs.set(key, value);
        const cacheKey = qs.toString();
        body = cachedMarkers(cacheKey);
        if (!body) {
          const response = await fetch(`/api/listings/map?${qs}`, { signal: controller.signal });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          body = await response.json();
          rememberMarkers(cacheKey, body);
        }
      }
      if (controller.signal.aborted || req.filterQuery !== filterQuery) return;

      req.fetched = { filterQuery, bounds: fetchedBounds, truncated: Boolean(body.truncated) };
      renderMarkers(body.markers || []);
      if (!(body.markers || []).length) relaxRef.current.run?.(filterQuery);

      if (body.unlocated > 0) {
        console.warn(
          `[ListingsMap] ${body.unlocated} matching listing(s) have neither coordinates nor a commune and are not on the map: ` +
            (body.unlocatedIds || []).map((id) => `#${id}`).join(', '),
        );
      }

      setView((v) => ({
        ...v,
        loaded: true,
        fetching: false,
        failed: false,
        truncated: Boolean(body.truncated),
      }));
      const now = mapRef.current?.getBounds();
      if (now) updateCounts(toBounds(now));
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.error('[ListingsMap] marker fetch failed', err);
      if (req.controller === controller) setView((v) => ({ ...v, fetching: false, failed: true }));
    }
  }, [renderMarkers, updateCounts, refreshProjectsHere]);

  // Runs on every `idle`. The first settled view after we position the map is
  // the baseline; any later view that differs from it is the visitor's.
  const reportArea = useCallback(() => {
    const map = mapRef.current;
    const area = areaRef.current;
    if (!map || requestRef.current.positioning) return;
    const key = viewKey(map);
    if (!key) return;
    if (area.baseline === null) {
      area.baseline = key;
      return;
    }
    if (key === area.reported || (area.reported === null && key === area.baseline)) return;
    area.reported = key;
    const latLngBounds = map.getBounds();
    if (latLngBounds) propsRef.current.onAreaChange?.(toBounds(latLngBounds));
  }, []);

  /**
   * A text search (`q`) that leaves this view empty. World-class portals never
   * answer a search with a blank map, and neither does this one:
   *
   *   - the words match listings elsewhere in the city → go there (the box
   *     around them, the same extent the opening view falls back to);
   *   - they match nothing anywhere → drop the words, keep every other filter
   *     and the view, and say so in a banner ("Aucun bien pour « St lu » —
   *     voici les biens à proximité"). The URL loses `q` too, so the list and
   *     the "Voir N biens" count agree with the pins.
   *
   * Checked once per filter query. Place filters are never dropped here — the
   * map already lets the viewport replace them.
   */
  // Assigned in an effect (never during render); it reads the latest router.
  useEffect(() => {
    relaxRef.current.run = async (filterQuery) => {
      const state = relaxRef.current;
      const text = new URLSearchParams(filterQuery).get('q');
      if (!text || state.checked === filterQuery) return;
      state.checked = filterQuery;
      try {
        const qs = new URLSearchParams(filterQuery);
        qs.set('extent', '1');
        const response = await fetch(`/api/listings/map?${qs}`);
        if (!response.ok) return;
        const body = await response.json();
        if (requestRef.current.filterQuery !== filterQuery || !mapRef.current) return;
        if (body.total > 0 && body.extent) {
          fitTo(mapRef.current, padBounds(body.extent, 0.08));
          return;
        }
        const url = new URL(window.location.href);
        url.searchParams.delete('q');
        url.searchParams.delete('page');
        state.sourceQuery = filterQuery;
      state.producedQuery = mapFilterQuery(url.searchParams);
        setRelaxed(text);
        router.replace(`${url.pathname}?${url.searchParams.toString()}`, { scroll: false });
      } catch (err) {
        console.error('[ListingsMap] could not relax an empty text search', err);
      }
    };
  });

  // A new search retires the banner — anything but the query that was relaxed
  // (still in the URL for a moment) or the one the relaxation produced.
  useEffect(() => {
    const { sourceQuery, producedQuery } = relaxRef.current;
    if (relaxed && filterQuery !== sourceQuery && filterQuery !== producedQuery) setRelaxed(null);
  }, [filterQuery, relaxed]);

  const scheduleFetch = useCallback(() => {
    const req = requestRef.current;
    clearTimeout(req.timer);
    req.timer = setTimeout(() => fetchMarkers(), FETCH_DEBOUNCE_MS);
  }, [fetchMarkers]);

  // Load the Maps JS API and build the map, once.
  useEffect(() => {
    if (!MAPS_API_KEY) {
      console.error('[ListingsMap] NEXT_PUBLIC_GOOGLE_MAPS_API_KEY is not set');
      return undefined;
    }

    let cancelled = false;
    const listeners = [];
    const req = requestRef.current;
    setOptions({ key: MAPS_API_KEY, v: 'weekly' });

    Promise.all([importLibrary('maps'), importLibrary('geocoding'), importLibrary('marker')])
      .then(() => {
        if (cancelled || !elementRef.current) return;

        // Built on the default Kinshasa view; a searched place moves it there
        // before any marker is fetched (see `positioning` below).
        const map = new google.maps.Map(elementRef.current, { ...baseMapOptions(), ...homeViewRef.current });
        mapRef.current = map;
        setMapInstance(map);
        geocoderRef.current = new google.maps.Geocoder();
        layerRef.current = createPinLayer(map, {
          onClick: (pin) => {
            const { onListingSelect: select, onBuildingSelect: selectBuilding } = propsRef.current;
            if (pin.building) {
              // A building opens the unit list rather than a preview card:
              // there is no single listing to preview.
              selectSeqRef.current += 1;
              select?.(null);
              selectBuilding?.(pin.group);
              return;
            }
            selectListing(pin.id);
          },
          onHover: (pin) => propsRef.current.onMarkerHover?.(pin && !pin.building ? pin.group.representative.id : null),
          // A tap on a pile of tags zooms in on it until the tags separate.
          onPile: (pin) => {
            map.panTo({ lat: pin.lat, lng: pin.lng });
            map.setZoom(Math.min(Math.round(map.getZoom() ?? 13) + PILE_ZOOM_STEP, PILE_ZOOM_LIMIT));
          },
        });
        layerRef.current.setVisited([...getRecentIds(), ...tappedThisSession]);

        // Tapping the bare map dismisses an open preview card. Marker clicks
        // do not propagate to the map, so this never closes the card a pin
        // tap has just opened.
        listeners.push(map.addListener('click', () => {
          selectSeqRef.current += 1;
          propsRef.current.onListingSelect?.(null);
        }));
        listeners.push(map.addListener('idle', () => {
          scheduleFetch();
          reportArea();
          announceMapMoving(false);
        }));
        // The phone's liquid-glass search panel steps aside while the visitor
        // drags or pinches the map, and comes back when it settles
        // (ListingsSplitView). Our own positioning is not the visitor moving.
        listeners.push(map.addListener('dragstart', () => announceMapMoving(true)));
        listeners.push(map.addListener('zoom_changed', () => {
          if (requestRef.current.positioning) return;
          announceMapMoving(true);
          // After the city view's half step, the visitor's own zooms rest on
          // whole steps again (sharp tiles and labels).
          if (map.get('isFractionalZoomEnabled')) map.setOptions({ isFractionalZoomEnabled: false });
        }));

        setStatus('ready');
        setMapReady(true);
      })
      .catch((err) => {
        console.error('[ListingsMap] failed to load Google Maps', err);
        if (!cancelled) setStatus('error');
      });

    return () => {
      cancelled = true;
      for (const listener of listeners) listener.remove();
      clearTimeout(req.timer);
      clearTimeout(noticeTimerRef.current);
      req.controller?.abort();
      layerRef.current?.destroy();
      layerRef.current = null;
      markerDataRef.current = new Map();
    };
  }, [scheduleFetch, reportArea, selectListing]);

  // Filters changed (or the map just became ready): decide where to look,
  // then fetch for it.
  useEffect(() => {
    if (!mapReady) return undefined;

    const req = requestRef.current;
    const firstRun = req.filterQuery === null;
    const target = locationTarget(new URLSearchParams(filterQuery));
    // The city is part of the place: Kinshasa → Lubumbashi with no commune
    // named is a new place, and the map flies to the new city's centre. Left
    // out, the switch read as "same place, other filters" and the map stayed
    // on the previous city.
    const ville = new URLSearchParams(filterQuery).get('ville') || '';
    // "Ngaliema ou Gombe": opens on those communes' listings (opensOnCommunes).
    const severalCommunes = opensOnCommunes(new URLSearchParams(filterQuery));
    const targetKey = severalCommunes
      ? `${ville}|${chosenCommunes(new URLSearchParams(filterQuery)).join(',')}`
      : target
        ? `${ville}|${target.commune}|${target.quartier || ''}|${target.near || ''}`
        : `${ville}|`;
    const areaCleared = hadUrlAreaRef.current && !hasUrlArea;
    hadUrlAreaRef.current = hasUrlArea;
    const placeChanged = firstRun || areaCleared || targetKey !== req.targetKey;

    // Only the area we reported has landed in the URL: nothing to redo.
    if (!placeChanged && filterQuery === req.filterQuery) return undefined;

    req.filterQuery = filterQuery;
    req.targetKey = targetKey;
    req.fetched = null;

    // A URL that already names an area (a shared link, back from the list,
    // the Carte toggle) opens on that area — once, on the first run. After
    // that the area is whatever the visitor is looking at.
    const urlArea = firstRun ? parseBounds(params).bounds : null;
    if (urlArea) {
      areaRef.current = { baseline: null, reported: null };
      fitTo(mapRef.current, urlArea, { exact: true });
      scheduleFetch();
      return undefined;
    }

    // Same place, different filters ("2 chambres" → "3 chambres"): the
    // visitor's view stays exactly where they left it.
    if (!placeChanged) {
      fetchMarkers({ force: true });
      return undefined;
    }

    // Several communes ("Ngaliema ou Gombe"), 2026-12-03: framed on the
    // listings that match them — the same 83 the list counts, which the map
    // then keeps showing (lib/listings.js mapKeepsCommunes) — rather than the
    // whole city or the first commune alone. The zoom is computed for the
    // part of the map the search bar and the count sheet leave clear: a
    // fitBounds padded by both zoomed a phone out to Brazzaville. Never
    // wider than one step out from the city view, so a stray coordinate
    // cannot pull it out further. No match with a position: the city view.
    if (severalCommunes) {
      let cancelledCommunes = false;
      req.positioning = true;
      (async () => {
        const map = mapRef.current;
        const extent = await fetchExtent(filterQuery, { pad: false });
        if (cancelledCommunes) return;
        const div = map.getDiv();
        const { top, bottom } = chromeInsets(map);
        const view = extent
          ? viewForBounds(extent, { width: div?.clientWidth, height: (div?.clientHeight || 0) - top - bottom }, { padding: 20, minZoom: 11, maxZoom: 14 })
          : null;
        if (view) showView(map, view);
        else fitTo(map, null, { home: homeViewRef.current });
        await settled(map);
        if (cancelledCommunes) return;
        req.positioning = false;
        areaRef.current = { baseline: viewKey(map), reported: null };
        fetchMarkers({ force: true });
      })();
      return () => {
        cancelledCommunes = true;
        req.positioning = false;
      };
    }

    // No place named: the city's own view — Kinshasa's core, or another
    // city framed on its matching listings (lib/mapViewport.js
    // cityResultsView). On first load the map moves there before any pin is
    // counted; after a city switch or a cleared place it flies, so the
    // visitor sees where they came from (lib/mapFly.js).
    if (!target) {
      let cancelledHome = false;
      req.positioning = true;
      (async () => {
        const map = mapRef.current;
        const ville = new URLSearchParams(filterQuery).get('ville');
        // Only a city framed on its listings needs their box; Kinshasa opens
        // on its fixed view, so it no longer waits for an answer it ignores.
        const extent = cityOpensOnExtent(ville) ? await fetchExtent(filterQuery, { pad: false }) : null;
        if (cancelledHome) return;
        const div = map.getDiv();
        // Kinshasa with no place searched: the whole city (KINSHASA_CITY_VIEW,
        // owner 2026-11-28), never a guessed area or the visitor's position.
        const view = cityResultsView(ville, extent, { width: div?.clientWidth, height: div?.clientHeight })
          || (homeViewRef.current === KINSHASA_DEFAULT_VIEW ? KINSHASA_CITY_VIEW : homeViewRef.current);
        // The city view is framed from the top: the river bank right under
        // the floating search (cityViewFor); any other view is centred in
        // the part of the map the controls leave clear.
        const framed = view === KINSHASA_CITY_VIEW
          ? cityViewFor(view, div?.clientHeight, chromeInsets(map).top)
          : clearOfChrome(map, view);
        // A half-step view (the city view was 12.5 for a while): the raster
        // map rounds zooms unless fractional zoom is on. It goes off again at
        // the visitor's first zoom (zoom_changed below), so a pinch rests on
        // whole steps.
        if (!Number.isInteger(framed.zoom)) map.setOptions({ isFractionalZoomEnabled: true });
        if (firstRun) {
          map.setCenter(framed.center);
          map.setZoom(framed.zoom);
        } else if (!(await flyTo(map, framed)) || cancelledHome) return;
        // The flight's last pan is not awaited by flyTo: count and fetch only
        // on the view the map really settled on.
        await settled(map);
        if (cancelledHome) return;
        req.positioning = false;
        areaRef.current = { baseline: viewKey(map), reported: null };
        fetchMarkers({ force: true });
      })();
      return () => {
        cancelledHome = true;
        req.positioning = false;
      };
    }

    let cancelled = false;
    req.positioning = true;
    (async () => {
      const placeView = await viewForTarget(geocoderRef.current, target);
      const extent = placeView ? null : await fetchExtent(filterQuery);
      if (cancelled) return;
      if (placeView) {
        // A new place while the map is already open: fly there across the
        // city rather than blinking. The first view of the page opens in
        // place — there is nowhere to fly from.
        if (firstRun) showView(mapRef.current, placeView);
        else if (!(await flyTo(mapRef.current, clearOfChrome(mapRef.current, placeView))) || cancelled) return;
        await settled(mapRef.current);
        if (cancelled) return;
        req.positioning = false;
        areaRef.current = { baseline: viewKey(mapRef.current), reported: null };
      } else {
        req.positioning = false;
        // fitBounds settles asynchronously: the next idle is the baseline.
        areaRef.current = { baseline: null, reported: null };
        fitTo(mapRef.current, extent);
      }
      // Moving the map fires `idle`; ask directly as well for the case where
      // the view did not actually change.
      scheduleFetch();
    })();

    return () => {
      cancelled = true;
      req.positioning = false;
    };
    // `params` is read only on the first run (the URL's area); every later
    // change that matters is already in `filterQuery`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, filterQuery, hasUrlArea, fetchMarkers, scheduleFetch]);

  useEffect(() => {
    onInViewChange?.(view.loaded && !view.failed ? view.inView : null);
  }, [view.loaded, view.failed, view.inView, onInViewChange]);

  // Card -> map hover sync.
  useEffect(() => {
    if (mapReady) applyHover(hoveredId);
  }, [hoveredId, mapReady, applyHover]);

  // A swiped-to card: glide the map so its pin sits in the middle of what
  // the cards leave visible. On a phone the cards cover the bottom ~230px,
  // so the target is raised by half of that: the map centre moves DOWN from
  // the pin, which puts the pin higher on screen, clear of the cards.
  useEffect(() => {
    const map = mapRef.current;
    if (!mapReady || !map || revealId == null) return;
    const point = layerRef.current?.positionOf(revealId);
    const projection = map.getProjection();
    if (!point) return;
    const coveredPx = window.matchMedia('(max-width: 1023.98px)').matches ? 230 : 0;
    if (!projection || !coveredPx) {
      map.panTo(point);
      return;
    }
    const world = projection.fromLatLngToPoint(new google.maps.LatLng(point.lat, point.lng));
    const scale = 2 ** (map.getZoom() ?? 13);
    const target = projection.fromPointToLatLng(new google.maps.Point(world.x, world.y + coveredPx / 2 / scale));
    map.panTo(target);
  }, [revealId, mapReady]);

  // The searched landmark, for the cards' "à 1,2 km de …" line.
  const nearLabel = useMemo(() => locationTarget(new URLSearchParams(filterQuery))?.near || null, [filterQuery]);
  const nearCommune = useMemo(() => locationTarget(new URLSearchParams(filterQuery))?.commune || null, [filterQuery]);
  useEffect(() => {
    const point = landmarkPoint(nearCommune, nearLabel);
    onNearChange?.(point ? { label: nearLabel, point } : null);
  }, [nearLabel, nearCommune, onNearChange]);

  const flash = useCallback((key) => {
    clearTimeout(noticeTimerRef.current);
    setNotice(key);
    noticeTimerRef.current = setTimeout(() => setNotice(null), 3500);
  }, []);

  const locate = useCallback(() => {
    if (!navigator.geolocation) {
      flash('listings.map.locateUnavailable');
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        const point = { lat: position.coords.latitude, lng: position.coords.longitude };
        // Inside any city Lukka Place covers (lib/mapViewport.js inCoveredArea).
        if (!inCoveredArea(point)) {
          flash('listings.map.locateOutside');
          return;
        }
        const map = mapRef.current;
        if (!map) return;
        layerRef.current?.setUserLocation(point);
        map.panTo(point);
        if ((map.getZoom() ?? 0) < 15) map.setZoom(15);
      },
      (error) => {
        setLocating(false);
        flash(error?.code === 1 ? 'listings.map.locateDenied' : 'listings.map.locateFailed');
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 },
    );
  }, [flash]);

  // A zone in the URL is always framed: the map zooms to the drawn shape
  // (padded) whenever the zone changes, the map is (re)built, or the page
  // opens on a shared link. Framing it only at the moment of drawing lost to
  // the re-render that follows, which put the map back on the wider box it
  // had before (owner, 2026-11-27: "not just zoomed in" — the area must fill
  // the view with its outline). The next idle is a baseline, not a move the
  // visitor made.
  const framedZoneRef = useRef({ param: '', map: null });
  useEffect(() => {
    if (!urlZone) {
      framedZoneRef.current = { param: '', map: null };
      return;
    }
    if (!mapReady || !mapInstance) return;
    const framed = framedZoneRef.current;
    if (framed.param === urlZoneParam && framed.map === mapInstance) return;
    framedZoneRef.current = { param: urlZoneParam, map: mapInstance };
    areaRef.current = { baseline: null, reported: null };
    // A thin margin: with 15 % plus fitBounds' own 32 px the zone sat one
    // whole zoom step out (about 40 % of a phone's width, live 2026-11-27).
    fitTo(mapInstance, padBounds(zoneBounds(urlZone), 0.04));
  }, [mapReady, mapInstance, urlZone, urlZoneParam]);

  // "Près de moi" (2026-11-27): a link carrying ?pres=1 (the app home's
  // "Biens près de moi") runs the same locate step once the map is ready —
  // the phone's position only pans the map and is never written to the URL.
  // The flag is then dropped, so a reload or a shared link does not ask again.
  const autoLocatedRef = useRef(false);
  useEffect(() => {
    const pres = typeof params?.get === 'function' ? params.get('pres') : params?.pres;
    if (!mapReady || autoLocatedRef.current || pres !== '1') return;
    autoLocatedRef.current = true;
    locate();
    const url = new URL(window.location.href);
    url.searchParams.delete('pres');
    router.replace(`${url.pathname}?${url.searchParams.toString()}`, { scroll: false });
  }, [mapReady, params, locate, router]);

  // One line of text, never an icon to decode. A capped answer (more
  // matches than the map will draw) replaces the count, because "2000 biens"
  // would then be false.
  let pillText = t('listings.map.updating');
  if (view.failed) pillText = t('listings.map.fetchError');
  else if (view.truncated) pillText = t('listings.map.truncated');
  else if (view.loaded) pillText = t('listings.map.inArea', { count: shownInView ?? view.inView });
  // On a phone the settled count is the "Voir N biens" button's job, so the
  // pill only appears there for loading, a failure, or a capped answer.
  const phoneHidden = view.loaded && !view.failed && !view.truncated;

  // No border/rounding of its own — every caller already owns its edge
  // treatment (see PropertyMap's same note).
  return (
    <div className="relative h-full w-full overflow-hidden">
      {status === 'loading' && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-white/90 text-sm text-ink-45">
          <p>{t('listings.map.loading')}</p>
        </div>
      )}
      {status === 'error' && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-white p-6 text-center text-sm text-ink-45">
          {t('listings.map.loadError')}
        </div>
      )}

      <div ref={elementRef} className="h-full w-full" />

      {status === 'ready' ? (
        <MapZoneDraw map={mapReady ? mapInstance : null} zone={urlZone} onZone={setZone} enabled={zoneDraw} />
      ) : null}

      {status === 'ready' ? (
        // A text-only counter pill, top-centre. Only the pill takes pointer
        // events, so the map stays draggable right up to it.
        // Below the floating search bar on a phone.
        // Below the phone's liquid-glass search panel (ListingsSplitView).
        <div className="pointer-events-none absolute inset-x-0 top-[6.5rem] z-20 flex flex-col items-center gap-2 px-3 lg:top-3">
          <p
            aria-live="polite"
            className={`u-tabular rounded-full bg-surface px-3.5 py-1.5 text-[0.75rem] font-semibold leading-5 text-ink shadow-[0_2px_8px_rgba(0,0,0,0.12)] transition-opacity ${
              view.fetching && view.loaded ? 'opacity-80' : ''
            } ${phoneHidden ? 'hidden lg:block' : ''}`}
          >
            {pillText}
          </p>
          {projectsHere > 0 ? (
            <Link
              href="/projets?view=map"
              className="u-rise pointer-events-auto rounded-full bg-ink px-3.5 py-1.5 text-[0.75rem] font-semibold leading-5 text-white shadow-[0_2px_8px_rgba(0,0,0,0.12)] hover:bg-ink/90"
            >
              🏗 {t('listings.map.projectsHere', { count: projectsHere })}
            </Link>
          ) : null}
          {relaxed ? (
            <div
              role="status"
              className="u-rise pointer-events-auto flex max-w-[22rem] items-start gap-2 rounded-2xl bg-surface py-2 pl-3.5 pr-2 text-[0.75rem] leading-snug text-ink shadow-[0_2px_8px_rgba(0,0,0,0.12)]"
            >
              <span className="min-w-0 flex-1">{t('listings.map.relaxedText', { text: relaxed })}</span>
              <button
                type="button"
                onClick={() => setRelaxed(null)}
                aria-label={t('listings.map.dismiss')}
                className="u-press -my-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-45 hover:bg-canvas-alt hover:text-ink"
              >
                <X strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {status === 'ready' ? (
        // Bottom-right on a phone, clear of the centred "Voir N biens"
        // button; top-right on desktop, clear of Google's zoom buttons.
        // On a phone it sits above the floating "Voir N biens · Liste" pills.
        <div className="pointer-events-none absolute bottom-[5.75rem] right-3 z-20 flex flex-col items-end gap-2 lg:bottom-auto lg:top-2.5">
          {notice ? (
            <p
              role="status"
              className="u-lift u-rise pointer-events-auto max-w-[15rem] rounded-xl border border-line bg-surface px-3 py-2 text-[0.75rem] leading-snug text-ink-70 lg:order-last"
            >
              {t(notice)}
            </p>
          ) : null}
          <button
            type="button"
            onClick={locate}
            disabled={locating}
            aria-label={t('listings.map.locate')}
            title={t('listings.map.locate')}
            className="u-lift u-press pointer-events-auto flex h-11 w-11 items-center justify-center rounded-full border border-line bg-surface text-ink-70 transition-colors hover:text-blue disabled:opacity-70"
          >
            {locating ? (
              <Loader2 strokeWidth={ICON_STROKE_WIDTH} className="h-[18px] w-[18px] animate-spin" aria-hidden="true" />
            ) : (
              <LocateFixed strokeWidth={ICON_STROKE_WIDTH} className="h-[18px] w-[18px]" aria-hidden="true" />
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}
