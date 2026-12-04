// Speed pass (2026-12-04, owner: "loading into the map is a bit slow", "the
// app should feel smooth, snappy"). The server answers in 30–80 ms; the time
// was round trips from Kinshasa (~330 ms each) taken one after another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');

test('the map asks for the whole city as soon as the filters are known, and uses it for any view inside', () => {
  const map = read('components/ListingsMap.js');
  // Started in its own effect on the filters, not after Google Maps has loaded.
  assert.match(map, /const earlyRef = useRef\(null\);\n  useEffect\(\(\) => \{/);
  assert.match(map, /const bounds = envelopeForCity\(ville\);/);
  assert.match(map, /if \(ville === ALL_CITIES\) \{\n\s*earlyRef\.current = null;/, '"Toutes les villes" keeps per-view requests');
  assert.match(map, /\}, \[filterQuery\]\);/);
  // fetchMarkers waits for it when it covers the view and is complete.
  assert.match(map, /early\.filterQuery === filterQuery && boundsWithin\(viewport, early\.bounds\)/);
  assert.match(map, /if \(earlyBody && !earlyBody\.truncated\)/);
  // The area it covers is remembered, so pans inside the city need no request.
  assert.match(map, /req\.fetched = \{ filterQuery, bounds: fetchedBounds, truncated: Boolean\(body\.truncated\) \};/);
});

test('the app home warms the map code and the Maps script, never under Data Saver, never drawing a map', () => {
  const warm = read('components/app/AppMapWarmup.js');
  assert.match(warm, /if \(!MAPS_API_KEY \|\| prefersLightData\(\)\) return undefined;/);
  assert.match(warm, /await import\('@\/components\/ListingsMap'\);/);
  assert.match(warm, /setOptions\(\{ key: MAPS_API_KEY, v: 'weekly' \}\);/, 'the same options as ListingsMap');
  assert.doesNotMatch(warm, /new google\.maps\.Map/, 'no map is created: nothing billed');
  assert.match(read('components/AppHomeTop.js'), /<AppMapWarmup \/>/);
});

test('the app tabs are pre-loaded once idle, never under Data Saver', () => {
  const bar = read('components/AppTabBar.js');
  assert.match(bar, /if \(prefersLightData\(\)\) return undefined;/);
  assert.match(bar, /for \(const tab of APP_TABS\) router\.prefetch\(localizeHref\(tab\.href, locale\)\);/);
  // Hooks stay above the early return that hides the bar.
  assert.ok(bar.indexOf('router.prefetch(') < bar.indexOf('if (hidesAppTabs(pathname) || mapView) return null;'));
});

test('the map data may be kept a minute at the edge, never in browsers, never an error', () => {
  const route = read('app/api/listings/map/route.js');
  assert.match(route, /response\.headers\.set\('CDN-Cache-Control', CDN_CACHE_CONTROL\);/);
  assert.match(route, /response\.headers\.set\('Cache-Control', BROWSER_CACHE_CONTROL\);/);
  assert.match(route, /return shareable\(await getMapMarkers\(filters, bounds\)\);/);
  assert.match(route, /if \(error\) return NextResponse\.json\(\{ error \}, \{ status: 400 \}\);/);
  assert.doesNotMatch(route, /cookies\(\)|headers\(\)/, 'nothing personal is read');
});

test('Kinshasa opens without waiting for an extent it would ignore; other cities ask for it early', async () => {
  const { cityOpensOnExtent, cityResultsView } = await import('@/lib/mapViewport');
  assert.equal(cityOpensOnExtent('Kinshasa'), false);
  assert.equal(cityOpensOnExtent('kinshasa'), false);
  assert.equal(cityOpensOnExtent(''), false);
  assert.equal(cityOpensOnExtent(null), false);
  assert.equal(cityOpensOnExtent('Lubumbashi'), true);
  // The predicate agrees with the view it guards: Kinshasa never uses an extent.
  const box = { south: -4.5, north: -4.2, west: 15.1, east: 15.5 };
  assert.equal(cityResultsView('Kinshasa', box, { width: 390, height: 700 }), null);
  const map = read('components/ListingsMap.js');
  assert.match(map, /const extent = cityOpensOnExtent\(ville\) \? await fetchExtent\(filterQuery, \{ pad: false \}\) : null;/);
  assert.match(map, /if \(cityOpensOnExtent\(ville\)\) loadExtent\(filterQuery\);/);
  assert.match(map, /if \(hit && Date\.now\(\) - hit\.at < EXTENT_CACHE_TTL_MS\) return hit\.promise;/, 'one request shared by the early start and the opening view');
});

test('the map keeps only the tags near the view in the page', async () => {
  const { cullBox, inCullBox, CULL_MARGIN } = await import('@/lib/mapPinLayer');
  assert.equal(CULL_MARGIN, 0.5);
  const box = cullBox({ south: -4.4, west: 15.2, north: -4.3, east: 15.3 });
  assert.ok(Math.abs(box.south - -4.45) < 1e-9 && Math.abs(box.north - -4.25) < 1e-9);
  assert.ok(Math.abs(box.west - 15.15) < 1e-9 && Math.abs(box.east - 15.35) < 1e-9);
  assert.equal(inCullBox({ lat: -4.35, lng: 15.25 }, box), true, 'in view');
  assert.equal(inCullBox({ lat: -4.27, lng: 15.32 }, box), true, 'in the margin');
  assert.equal(inCullBox({ lat: -4.6, lng: 15.25 }, box), false, 'far south');
  assert.equal(inCullBox({ lat: -4.35, lng: 15.6 }, box), false, 'far east');
  const layer = read('lib/mapPinLayer.js');
  // Nothing is appended outside draw(), which attaches only what is near.
  assert.equal((layer.match(/this\.container(\?)?\.appendChild\(entry\.el\)/g) || []).length, 1);
  assert.match(layer, /const near = !box \|\| entry\.el\.dataset\.active === 'true' \|\| inCullBox\(entry\.pin, box\);/, 'the open preview\'s pin stays');
  assert.match(layer, /addListener\('bounds_changed'/, 'tags arrive while panning');
  assert.match(layer, /this\.boundsListener\?\.remove\(\);/);
});

test('the app fetches a listing ahead once its card has been seen, within a rolling limit', async () => {
  const { mayPrefetch, PREFETCH_PER_WINDOW, PREFETCH_WINDOW_MS } = await import('@/lib/prefetchRules');
  const fetched = new Map();
  const now = 1_000_000;
  assert.equal(mayPrefetch('/listings/1-a', fetched, { now }), true);
  assert.equal(mayPrefetch('/listings/1-a', fetched, { now, lightData: true }), false, 'never under Data Saver');
  assert.equal(mayPrefetch('', fetched, { now }), false);
  for (let i = 0; i < PREFETCH_PER_WINDOW; i += 1) fetched.set(`/listings/${i}`, now);
  assert.equal(mayPrefetch('/listings/2-b', fetched, { now }), false, 'the limit');
  assert.equal(mayPrefetch('/listings/3', fetched, { now }), false, 'never twice');
  assert.equal(mayPrefetch('/listings/2-b', fetched, { now: now + PREFETCH_WINDOW_MS + 1 }), true, 'old fetches are forgotten');
  for (const file of ['components/app/AppListingCard.js', 'components/app/AppRailCard.js']) {
    assert.match(read(file), /usePrefetchWhenSeen\(photoBox, listingPath\(listing\)\);/, file);
  }
  assert.match(read('lib/usePrefetchWhenSeen.js'), /router\.prefetch\(href, \{ kind: 'full' \}\);/);
});

test('pages are kept 3 minutes; personal screens refresh when returned to', async () => {
  const config = read('next.config.mjs');
  assert.match(config, /staleTimes: \{\s*dynamic: 180,\s*static: 180,\s*\}/);
  const { isReturnVisit } = await import('@/lib/prefetchRules');
  const visited = new Set();
  assert.equal(isReturnVisit('/compte/agent/demandes', visited), false, 'a first visit is already fresh');
  assert.equal(isReturnVisit('/compte/agent/demandes', visited), true);
  assert.equal(isReturnVisit('', visited), false);
  assert.match(read('app/compte/agent/layout.js'), /<RefreshOnReturn \/>/, 'the whole agent space');
  const bar = read('components/AppTabBar.js');
  assert.match(bar, /<RefreshOnReturn when=\{personalScreen\} \/>/);
  assert.ok(bar.includes(String.raw`const PERSONAL_SCREEN = /^\/(activite|compte|messages)(\/|$)/;`), 'visits, requests, messages and account only');
});
