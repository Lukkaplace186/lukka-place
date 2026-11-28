// A zone drawn by hand on the listings map (2026-11-13): the shape's rules,
// its place in the URL, and where it narrows the search.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { MAX_ZONE_POINTS, ZONE_DRAW_PUBLIC, parseZone, pointInZone, simplifyScreenPath, zoneBounds, zoneToParam } from '@/lib/mapZone';
import { parseListingsSearchParams } from '@/lib/searchQuery';
import fr from '@/lib/i18n/fr.json' with { type: 'json' };
import en from '@/lib/i18n/en.json' with { type: 'json' };

const read = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8');

// A rough square around Lingwala.
const SQUARE = [
  { lat: -4.31, lng: 15.29 },
  { lat: -4.31, lng: 15.31 },
  { lat: -4.33, lng: 15.31 },
  { lat: -4.33, lng: 15.29 },
];

test('the zone travels in the URL and comes back the same; anything malformed is no zone', () => {
  const param = zoneToParam(SQUARE);
  assert.equal(param, '-4.31000,15.29000;-4.31000,15.31000;-4.33000,15.31000;-4.33000,15.29000');
  assert.deepEqual(parseZone(param), SQUARE);
  for (const bad of ['', null, undefined, '-4.3,15.2', '-4.3,15.2;-4.4,15.3', 'a,b;c,d;e,f', '-4.3,15.2,9;-4.4,15.3;-4.5,15.4', '-94,15;-4,15;-5,16']) {
    assert.equal(parseZone(bad), null, String(bad));
  }
  const tooMany = Array.from({ length: MAX_ZONE_POINTS + 1 }, (_, i) => `-4.${300 + i},15.3`).join(';');
  assert.equal(parseZone(tooMany), null, 'more corners than a drawing can produce');
  assert.deepEqual(zoneBounds(SQUARE), { south: -4.33, west: 15.29, north: -4.31, east: 15.31 });
});

test('inside means inside the shape, not its box', () => {
  assert.equal(pointInZone(SQUARE, { lat: -4.32, lng: 15.3 }), true);
  assert.equal(pointInZone(SQUARE, { lat: -4.34, lng: 15.3 }), false);
  // An L-shaped zone: its box contains the notch, the zone does not.
  const ell = [
    { lat: 0, lng: 0 }, { lat: 0, lng: 2 }, { lat: 1, lng: 2 }, { lat: 1, lng: 1 }, { lat: 2, lng: 1 }, { lat: 2, lng: 0 },
  ];
  assert.equal(pointInZone(ell, { lat: 0.5, lng: 1.5 }), true);
  assert.equal(pointInZone(ell, { lat: 1.5, lng: 1.5 }), false, 'in the box, outside the shape');
  assert.equal(pointInZone(ell, { lat: 1.5, lng: 0.5 }), true);
  assert.equal(pointInZone(SQUARE.slice(0, 2), { lat: -4.31, lng: 15.3 }), false, 'two corners are not a zone');
  assert.equal(pointInZone(SQUARE, { lat: NaN, lng: 15.3 }), false);
});

test('a finger path is thinned to a few corners; a tap or a slip is not a shape', () => {
  // A circle of 200 points, 120px across.
  const circle = Array.from({ length: 200 }, (_, i) => ({ x: 100 + 60 * Math.cos((i / 200) * 2 * Math.PI), y: 100 + 60 * Math.sin((i / 200) * 2 * Math.PI) }));
  const corners = simplifyScreenPath(circle);
  assert.ok(corners.length >= 6 && corners.length <= MAX_ZONE_POINTS, `corners: ${corners.length}`);
  for (const c of corners) assert.ok(Math.abs(Math.hypot(c.x - 100, c.y - 100) - 60) < 1, 'corners are points of the path itself');
  // A loop that ends exactly where it began (and one a hair off) is still a shape.
  for (const end of [0, 0.3]) {
    const closed = Array.from({ length: 41 }, (_, i) => ({ x: 200 + 75 * Math.cos((i / 40) * 2 * Math.PI), y: 300 + 75 * Math.sin((i / 40) * 2 * Math.PI) + (i === 40 ? end : 0) }));
    const loop = simplifyScreenPath(closed);
    assert.ok(loop && loop.length >= 6 && loop.length <= MAX_ZONE_POINTS, `closed loop (end off by ${end}px): ${loop?.length}`);
    const xs = loop.map((p) => p.x);
    assert.ok(Math.max(...xs) - Math.min(...xs) > 120, 'it keeps the loop’s width');
  }
  assert.equal(simplifyScreenPath([{ x: 10, y: 10 }, { x: 12, y: 11 }, { x: 11, y: 13 }]), null, 'a tap');
  assert.equal(simplifyScreenPath([{ x: 0, y: 0 }, { x: 200, y: 4 }, { x: 400, y: 0 }]), null, 'a flat stroke has no inside');
  assert.equal(simplifyScreenPath([]), null);
  assert.equal(simplifyScreenPath(null), null);
});

test('with a zone, the list covers the whole zone and the listings read narrows it to the shape', () => {
  const param = zoneToParam(SQUARE);
  // On a phone the URL's box follows every pan; the zone's own box wins.
  const parsed = parseListingsSearchParams(new URLSearchParams({ zone: param, sw_lat: '-4.9', sw_lng: '15.0', ne_lat: '-4.8', ne_lng: '15.1', transaction_type: 'location' }));
  assert.deepEqual(parsed.zone, SQUARE);
  assert.deepEqual(parsed.bounds, { south: -4.33, west: 15.29, north: -4.31, east: 15.31 });
  assert.equal(parseListingsSearchParams(new URLSearchParams({ zone: 'nonsense' })).zone, null);
  assert.equal(parseListingsSearchParams(new URLSearchParams({ zone: 'nonsense' })).bounds, null, 'a bad zone widens nothing');
  const listings = read('lib/listings.js');
  assert.match(listings, /if \(zone && \(position\.approximate \|\| !pointInZone\(zone, position\)\)\) continue;/, 'a listing placed at its commune centre is not claimed to be inside');
  // The map writes the zone and its box into the URL, and clears both together.
  const map = read('components/ListingsMap.js');
  assert.match(map, /url\.searchParams\.set\(ZONE_PARAM, zoneToParam\(points\)\);/);
  assert.match(map, /<MapZoneDraw map=\{mapReady \? mapInstance : null\} zone=\{urlZone\} onZone=\{setZone\} enabled=\{zoneDraw\} \/>/);
  // The map can be rebuilt after a filter change: the drawing layer gets the current one.
  assert.match(map, /mapRef\.current = map;\s*setMapInstance\(map\);/);
  // The pencil is on in the app and on the website (2026-11-27); a drawn zone
  // has its own chip that clears the zone with the box it set.
  assert.match(read('components/ListingsSplitView.js'), /\n\s*zoneDraw\r?\n/, 'the pencil is on everywhere');
  const chips = read('components/ActiveFilterChips.js');
  assert.match(chips, /hrefWithoutKeys\(params, \[ZONE_PARAM, \.\.\.MAP_BOUNDS_PARAMS, 'page'\]\)/);
});

test('the drawing layer takes the touch, never scrolls the page, and the pencil can be made private again', () => {
  const draw = read('components/MapZoneDraw.js');
  assert.match(draw, /touch-none/);
  assert.match(draw, /const corners = simplifyScreenPath\(pathRef\.current\);/);
  assert.match(draw, /if \(!enabled \|\| !allowed \|\| !map\) return null;/);
  assert.match(draw, /window\.localStorage\.getItem\('lp_zone'\) === '1'/);
  assert.equal(ZONE_DRAW_PUBLIC, true, 'checked on the live map 2026-11-13: shown to everyone in the app');
  for (const dict of [fr, en]) {
    for (const key of ['hint', 'cancel', 'clear', 'draw', 'redraw']) assert.ok(dict.listings.zone[key], key);
  }
});

test('map chips and result sheet: one-tap amenities, and a sheet that lists only what the map shows', async () => {
  const { mapFilterHref, toggleAmenityParam } = await import('@/lib/mapQuickFilters');
  assert.equal(toggleAmenityParam('', 'eau'), 'eau');
  assert.equal(toggleAmenityParam('eau', 'parking'), 'eau,parking');
  assert.equal(toggleAmenityParam('eau,parking', 'eau'), 'parking');
  assert.equal(toggleAmenityParam('eau', 'eau'), '', 'the last one off removes the filter');
  assert.equal(mapFilterHref('?view=map&amenities=eau', 'amenities', ''), '/listings?view=map');
  const chips = read('components/MapQuickFilters.js');
  for (const key of ['electricite', 'eau', 'parking']) assert.ok(chips.includes(`key: '${key}'`), key);
  assert.match(chips, /aria-pressed=\{active\}/);
  const sheet = read('components/app/AppMapSheet.js');
  assert.match(sheet, /if \(!open \|\| !key \|\| rows\.key === key\) return undefined;/, 'a closed sheet reads nothing');
  assert.match(sheet, /bottom-7/, 'above the map attribution line');
  const pane = read('components/ResponsiveMapPane.js');
  assert.match(pane, /resultSheet && shouldRender && isPhone && isMapView && !previewOpen \? \(\s*<AppMapSheet ids=\{visibleIds\} zone=\{Boolean\(filterParams\?\.zone\)\} \/>/);
  assert.match(read('components/ListingsSplitView.js'), /isMapView && !previewOpen && !appMode \? <MobileMapBar/, 'the website keeps its pills');
  for (const dict of [fr, en]) {
    assert.match(dict.appShell.map.inZone.other, /\{count\}/);
    assert.match(dict.appShell.map.onMap.other, /\{count\}/);
    assert.ok(dict.listings.map.quick.parking);
  }
});

test('the zone follows the drawing: shaded inside, a solid dark edge, enough corners to trace it', () => {
  assert.ok(MAX_ZONE_POINTS >= 48, 'enough corners for the line to read as what was drawn');
  const draw = read('components/MapZoneDraw.js');
  assert.match(draw, /const ZONE_BLUE = '#1E3AA8';/, 'the action blue, repeated as a hex for Google (the stroke while drawing)');
  // 2026-11-27 (owner): the zone in force is an area with its borders — grey inside, a dark edge.
  assert.match(draw, /fillColor: ZONE_SHADE, fillOpacity: 0\.18/, 'the inside is visibly shaded');
  assert.match(draw, /strokeColor: ZONE_EDGE,\s*strokeOpacity: 1,\s*strokeWeight: 3,/, 'a solid edge on the map');
  assert.match(draw, /const ZONE_EDGE = ZONE_BLUE;/, 'the edge is the brand blue (owner, 2026-11-27)');
  // The zone reaches the address bar before the map moves, so the map's own
  // "area changed" update (which copies window.location) keeps it.
  const map = read('components/ListingsMap.js');
  assert.match(map, /window\.history\.replaceState\(window\.history\.state, '', next\);\s*router\.replace\(next, \{ scroll: false \}\);/);
  // And the map frames the zone from the URL itself, so a re-render, a reload
  // or a shared link still opens on the shape, not on the wider box.
  assert.match(map, /fitTo\(mapInstance, padBounds\(zoneBounds\(urlZone\), 0\.04\)\);/);
  assert.doesNotMatch(draw, /strokeDasharray|repeat: '/, 'no dashes, on the map or while drawing');
  // A wobbly stroke keeps its wobble: the corners kept are points of the stroke itself.
  const wobbly = Array.from({ length: 240 }, (_, i) => {
    const a = (i / 240) * 2 * Math.PI;
    const radius = 90 + 14 * Math.sin(6 * a);
    return { x: 200 + radius * Math.cos(a), y: 300 + radius * Math.sin(a) };
  });
  const corners = simplifyScreenPath(wobbly);
  assert.ok(corners.length > 24 && corners.length <= MAX_ZONE_POINTS, `corners: ${corners.length}`);
  for (const c of corners) assert.ok(wobbly.some((p) => p.x === c.x && p.y === c.y));
});

test('app home: the rental market in figures and the card slot fed by guides and news', async () => {
  const { PROMO_MAX, promoItemsFromArticles } = await import('@/lib/appPromoRules');
  const labels = { guide: 'Guide', news: 'Actualité' };
  const items = promoItemsFromArticles([
    { slug: 'titre-foncier', title: 'Vérifier un titre foncier', category: 'guide', coverUrl: 'https://example.org/a.jpg' },
    { slug: 'loi', title: 'La loi expliquée', category: 'actualite', coverUrl: null },
    { slug: '', title: 'Sans adresse' },
    { slug: 'x', title: '' },
    { slug: 'http', title: 'Image non sûre', category: 'guide', coverUrl: 'http://example.org/b.jpg' },
  ], labels);
  assert.deepEqual(items, [
    { href: '/guides/titre-foncier', title: 'Vérifier un titre foncier', kicker: 'Guide', imageUrl: 'https://example.org/a.jpg' },
    { href: '/guides/loi', title: 'La loi expliquée', kicker: 'Actualité', imageUrl: null },
    { href: '/guides/http', title: 'Image non sûre', kicker: 'Guide', imageUrl: null },
  ]);
  assert.equal(promoItemsFromArticles(Array.from({ length: 20 }, (_, i) => ({ slug: `a${i}`, title: `T${i}` })), labels).length, PROMO_MAX);
  assert.deepEqual(promoItemsFromArticles(null), []);
  // The slot knows nothing about articles: the feed can change without touching it.
  const slot = read('components/app/AppPromoCarousel.js');
  assert.doesNotMatch(slot, /blog|article\./i);
  assert.match(slot, /if \(!items\.length\) return null;/);
  const home = read('components/AppHomeTop.js');
  assert.match(home, /<HomeMarketExplorer communes=\{market\} note=\{t\('home\.market\.note'\)\} \/>/, 'the website’s own block and figures');
  assert.match(home, /\{market\.length \? \(/, 'nothing when the price guide has no commune to speak for');
  const page = read('app/(site)/(home)/page.js');
  assert.match(page, /marketCommunes\(guides, \{ label: communeLabel, keep: \(commune\) => cityOfCommune\(commune\) === DEFAULT_CITY \}\)/);
  for (const dict of [fr, en]) for (const key of ['marketAll', 'promoTitle', 'promoGuide', 'promoNews']) assert.ok(dict.appShell.home[key], key);
});

test('the phone map strip draws only the cards near the middle (iOS crash 2026-11-27)', () => {
  const src = readFileSync(path.join(process.cwd(), 'components/MapCardCarousel.js'), 'utf8');
  assert.match(src, /export const CARD_WINDOW = 2;/);
  assert.match(src, /Math\.abs\(index - centreIndex\) > CARD_WINDOW && !active/);
});

test('a pin tap jumps to its card instead of gliding through the others', () => {
  const src = readFileSync(path.join(process.cwd(), 'components/MapCardCarousel.js'), 'utf8');
  assert.match(src, /scroller\.scrollTo\(\{ left, behavior: 'auto' \}\)/);
  assert.doesNotMatch(src, /behavior: reduce \? 'auto' : 'smooth'/);
});

test('a pin blurred over the zone line is drawn inside it, at the same distance when it fits', async () => {
  const { keepPinInZone, pointInZone } = await import('@/lib/mapZone');
  // A 2.2 km square; the real point 100 m inside its east edge.
  const zone = [{ lat: -4.31, lng: 15.30 }, { lat: -4.31, lng: 15.32 }, { lat: -4.33, lng: 15.32 }, { lat: -4.33, lng: 15.30 }];
  const real = { lat: -4.32, lng: 15.3191 };
  const drawn = { lat: -4.32, lng: 15.3221 }; // ~330 m east: outside
  const kept = keepPinInZone(zone, real, drawn);
  assert.ok(pointInZone(zone, kept));
  const km = (a, b) => Math.hypot((a.lat - b.lat) * 111.32, (a.lng - b.lng) * 111.32 * Math.cos(a.lat * Math.PI / 180));
  assert.ok(Math.abs(km(real, kept) - km(real, drawn)) < 0.01, 'the blur keeps its size');
  assert.deepEqual(keepPinInZone(zone, real, drawn), kept, 'deterministic');
  // Inside already, no zone, or a real point outside: unchanged.
  const inside = { lat: -4.321, lng: 15.31 };
  assert.equal(keepPinInZone(zone, real, inside), inside);
  assert.equal(keepPinInZone(null, real, drawn), drawn);
  // A zone narrower than the blur: pulled towards the real point, just inside.
  const thin = [{ lat: -4.3200, lng: 15.300 }, { lat: -4.3200, lng: 15.301 }, { lat: -4.3205, lng: 15.301 }, { lat: -4.3205, lng: 15.300 }];
  const pulled = keepPinInZone(thin, { lat: -4.3202, lng: 15.3005 }, { lat: -4.3232, lng: 15.3005 });
  assert.ok(pointInZone(thin, pulled));
});

test('the map draws pins through keepPinInZone while a zone is on', () => {
  const src = readFileSync(path.join(process.cwd(), 'components/ListingsMap.js'), 'utf8');
  assert.match(src, /zone \? keepPinInZone\(zone, \{ lat: r\.lat, lng: r\.lng \}, spread\) : spread/);
});

test('zoomed out, tags are slimmer; a tap on a pile zooms into it (2026-11-28)', async () => {
  const { inPile, SLIM_TAG_MAX_ZOOM, PILE_ZOOM_LIMIT } = await import('@/lib/mapPinLayer');
  const tag = { left: 0, top: 0, right: 40, bottom: 20 };
  assert.equal(inPile(tag, [{ left: 20, top: 0, right: 60, bottom: 20 }]), true, 'half covered');
  assert.equal(inPile(tag, [{ left: 35, top: 0, right: 75, bottom: 20 }]), false, 'a corner overlap is still tappable');
  assert.equal(inPile(tag, []), false);
  assert.equal(SLIM_TAG_MAX_ZOOM, 14);
  assert.equal(PILE_ZOOM_LIMIT, 17);
  const css = readFileSync(path.join(process.cwd(), 'app/globals.css'), 'utf8');
  assert.match(css, /\.lkp-layer\[data-scale='far'\] \.lkp-pin__body \{[^}]*height: 19px;[^}]*font-size: 11px;/);
  const layer = readFileSync(path.join(process.cwd(), 'lib/mapPinLayer.js'), 'utf8');
  assert.match(layer, /if \(handlers\.onPile && this\.#buried\(entry\)\) handlers\.onPile\(entry\.pin\);/);
  assert.match(readFileSync(path.join(process.cwd(), 'components/ListingsMap.js'), 'utf8'), /map\.setZoom\(Math\.min\(\(map\.getZoom\(\) \?\? 13\) \+ PILE_ZOOM_STEP, PILE_ZOOM_LIMIT\)\)/);
});

test('the map opens on the whole city when no place is searched (2026-11-28, owner)', async () => {
  const { KINSHASA_CITY_VIEW, KINSHASA_DEFAULT_VIEW } = await import('@/lib/mapViewport');
  assert.deepEqual(KINSHASA_CITY_VIEW, { center: { lat: -4.3276, lng: 15.3136 }, zoom: 12 });
  assert.equal(KINSHASA_DEFAULT_VIEW.zoom, 13, 'the projects map keeps its view');
  const map = readFileSync(path.join(process.cwd(), 'components/ListingsMap.js'), 'utf8');
  assert.match(map, /\|\| \(homeViewRef\.current === KINSHASA_DEFAULT_VIEW \? KINSHASA_CITY_VIEW : homeViewRef\.current\)/);
  assert.doesNotMatch(map, /hotspot|lastSearchedPlace/, 'no guessed area');
  assert.match(map, /if \(!mapReady \|\| autoLocatedRef\.current \|\| pres !== '1'\) return;/, 'GPS only from "Biens près de moi"');
});

test('city view: tags never overlap and points stay 34px apart; buildings and low prices first', async () => {
  const { declutter, DECLUTTER_MAX_ZOOM, DECLUTTER_MIN_GAP } = await import('@/lib/mapPinLayer');
  assert.equal(DECLUTTER_MAX_ZOOM, 13);
  assert.equal(DECLUTTER_MIN_GAP, 34);
  const tag = (key, x, y, extra = {}) => ({ key, x, y, w: 40, h: 19, ...extra });
  // Three tags on one spot: the building wins, then the lowest price.
  assert.deepEqual([...declutter([tag('a', 100, 100, { price: 900 }), tag('b', 105, 100, { price: 400 }), tag('c', 110, 100, { building: true, price: 1500 })])], ['c']);
  assert.deepEqual([...declutter([tag('a', 100, 100, { price: 900 }), tag('b', 105, 100, { price: 400 })])], ['b']);
  // Far apart: both shown.
  assert.equal(declutter([tag('a', 100, 100), tag('b', 200, 100)]).size, 2);
  // Not overlapping but points closer than 34px (side by side, 33px): one.
  assert.equal(declutter([tag('a', 100, 100, { w: 20 }), tag('b', 133, 100, { w: 20 })]).size, 1);
  // The selected home is always shown.
  assert.ok(declutter([tag('a', 100, 100, { price: 100 }), tag('b', 101, 100, { price: 900, active: true })]).has('b'));
  // Price unknown goes last; the same input always gives the same tags.
  assert.deepEqual([...declutter([tag('a', 100, 100, { price: null }), tag('b', 102, 100, { price: 700 })])], ['b']);
  const layer = readFileSync(path.join(process.cwd(), 'lib/mapPinLayer.js'), 'utf8');
  assert.match(layer, /const on = this\.declutterOn && Number\.isFinite\(zoom\) && zoom <= DECLUTTER_MAX_ZOOM;/);
  const map = readFileSync(path.join(process.cwd(), 'components/ListingsMap.js'), 'utf8');
  assert.match(map, /layerRef\.current\?\.setDeclutter\(!zone\);/, 'a drawn zone shows every home');
  assert.match(readFileSync(path.join(process.cwd(), 'app/globals.css'), 'utf8'), /\.lkp-pin\[data-hidden='true'\] \{ visibility: hidden; pointer-events: none; \}/);
});
