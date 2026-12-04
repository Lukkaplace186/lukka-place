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
