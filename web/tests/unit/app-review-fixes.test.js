// The owner's app review (2026-12-03): the move-in cost and the price
// comparison under the price, the map opening on the chosen communes, alerts
// that are push notifications in the app (one card per page), the move-in
// cost on the app card, resized guide pictures, and the listing page's small
// fixes (French case, a split "celui-ci", repeated equipment, the section tab).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { entrySummary } from '../../lib/listingView.js';
import { marketChip } from '../../lib/marketChip.js';
import { chosenCommunes, opensOnCommunes } from '../../lib/mapViewport.js';
import { equipmentConcepts, repeatsEquipment, withoutEquipmentRepeats } from '../../lib/equipmentOverlap.js';
import { activeSectionId } from '../../lib/sectionSpy.js';
import { mapKeepsCommunes } from '../../lib/listings.js';

const web = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');
const fr = JSON.parse(web('lib/i18n/fr.json'));
const en = JSON.parse(web('lib/i18n/en.json'));

test('move-in cost: the itemised total, a guarantee said as a guarantee, nothing invented', () => {
  const rent = { purpose: 'rent', price: 450, price_period: 'mois' };
  assert.deepEqual(entrySummary({ ...rent, deposit_months: 4, advance_months: 1 }), { kind: 'total', amount: 2250, months: 5, parts: [4, 1] });
  assert.deepEqual(entrySummary({ ...rent, deposit_months: 3, advance_months: 1, commission_months: 1 }).parts, [3, 1, 1]);
  // A deposit alone is never a total.
  assert.deepEqual(entrySummary({ ...rent, deposit_months: 3 }), { kind: 'deposit', amount: 1350, months: 3, parts: [3] });
  // A yearly rent: months, no dollar figure.
  assert.equal(entrySummary({ purpose: 'rent', price: 6000, price_period: 'an', deposit_months: 3, advance_months: 1 }).amount, null);
  assert.equal(entrySummary({ ...rent }), null);
  assert.equal(entrySummary({ ...rent, deposit_months: 0 }), null);
  assert.equal(entrySummary({ purpose: 'sale', price: 90000, deposit_months: 3, advance_months: 1 }), null);
  // A dollar figure typed into a months field is no entry cost (MAX_ENTRY_MONTHS).
  assert.equal(entrySummary({ ...rent, deposit_months: 9000 }), null);
});

test('price chip: below, at or above the median of the same type and bedrooms', () => {
  const chip = (differencePct, over = {}, options) => marketChip({ scope: 'market', n: 53, sample: 53, median: 750, differencePct, ...over }, options);
  assert.deepEqual(chip(-40), { kind: 'below', pct: 40 });
  assert.deepEqual(chip(-10), { kind: 'below', pct: 10 });
  for (const diff of [-9, 0, 9]) assert.deepEqual(chip(diff), { kind: 'level', pct: 0 }, `${diff} % is at the median`);
  assert.deepEqual(chip(25), { kind: 'above', pct: 25 });
  // A median over fewer adverts is less sure: "at the median" is wider.
  assert.deepEqual(chip(14, { sample: 39 }), { kind: 'level', pct: 0 });
  assert.deepEqual(chip(-15, { sample: 39 }), { kind: 'below', pct: 15 });
  assert.equal(chip(-80), null, 'a gap that size is a typo');
  assert.equal(chip(150), null, 'another class of home');
  assert.equal(chip(25, {}, { furnished: true }), null, 'furnished is not called dear');
  assert.deepEqual(chip(0, {}, { furnished: true }), { kind: 'level', pct: 0 });
  // #2565: a 2-bedroom house against six houses of 1 to 4 bedrooms.
  for (const scope of ['type', 'beds', 'commune']) assert.equal(chip(-39, { scope }), null, 'only the like-for-like market median');
  assert.equal(marketChip(null), null);
  for (const dict of [fr, en]) assert.deepEqual(Object.keys(dict.listings.marketChip), ['below', 'level', 'above', 'basis']);
});

test('the listing page: move-in cost and chip under the price, one alert card in the app', () => {
  const page = web('app/(site)/listings/[id]/page.js');
  const price = page.indexOf('<Price');
  const entry = page.indexOf('<EntrySummaryLine');
  const chip = page.indexOf('<MarketPriceChip');
  const h1 = page.indexOf('{app ? (\n                <>');
  assert.ok(price > 0 && entry > price && chip > entry && h1 > chip, 'right under the price, before the heading');
  assert.match(page, /<EntrySummaryLine listing=\{listing\} t=\{t\} href=\{entryCostBreakdown\(listing\) \? '#couts' : null\} \/>/);
  assert.match(page, /<ListingAlertCard query=\{alertQuery\} app=\{app\} \/>/);
  const main = page.slice(0, page.indexOf('<aside className="hidden w-full self-start'));
  assert.doesNotMatch(main, /<SimilarAlertButton/, 'no second alert card in the main column');
  const chipSrc = web('components/listings/MarketPriceChip.js');
  assert.match(chipSrc, /MARKET_MEDIAN_MIN_LIVE_LISTINGS/, 'same gate as the median line');
  assert.match(chipSrc, /getRentPosition/);
  assert.match(web('components/listings/MarketMedianLine.js'), /\(await getRentPosition\(listing\)\) \|\| await getMarketPositionOnce/, 'the line prints the median the chip used');
});

test('map: several communes open on their listings, one commune and no commune unchanged', () => {
  const p = (q) => new URLSearchParams(q);
  assert.deepEqual(chosenCommunes(p('commune=Ngaliema&communes=Ngaliema,Gombe')), ['Ngaliema', 'Gombe']);
  assert.deepEqual(chosenCommunes(p('communes=Ngaliema,Gombe')), ['Ngaliema', 'Gombe']);
  assert.deepEqual(chosenCommunes(p('commune=Gombe&radius=citywide')), []);
  assert.equal(opensOnCommunes(p('communes=Ngaliema,Gombe&price_max=800')), true);
  assert.equal(opensOnCommunes(p('commune=Ngaliema&communes=Ngaliema,Gombe')), true);
  assert.equal(opensOnCommunes(p('commune=Gombe')), false, 'one commune keeps its own view');
  assert.equal(opensOnCommunes(p('commune=Gombe&communes=Gombe,Lingwala&quartier=Golf')), false, 'a quartier keeps its view');
  assert.equal(opensOnCommunes(p('price_max=800')), false, 'no place: the city view');
  const map = web('components/ListingsMap.js');
  assert.match(map, /const severalCommunes = opensOnCommunes\(/);
  // Framed for the part of the map the controls leave clear (a padded fitBounds
  // zoomed a phone out to Brazzaville), never wider than one step past the city view.
  assert.match(map, /if \(severalCommunes\) \{[\s\S]*?const extent = await fetchExtent\(filterQuery, \{ pad: false \}\);[\s\S]*?viewForBounds\(extent, \{ width: div\?\.clientWidth, height: \(div\?\.clientHeight \|\| 0\) - top - bottom \}, \{ padding: 20, minZoom: 11, maxZoom: 14 \}\)[\s\S]*?if \(view\) showView\(map, view\);/);
  // And the map keeps those communes: the same listings as the list.
  assert.equal(mapKeepsCommunes({ commune: 'Ngaliema', communes: ['Ngaliema', 'Gombe'] }), true);
  assert.equal(mapKeepsCommunes({ communes: ['Ngaliema', 'Gombe'] }), true);
  assert.equal(mapKeepsCommunes({ commune: 'Gombe' }), false, 'one commune: the viewport model');
  assert.equal(mapKeepsCommunes({ communes: ['Ngaliema', 'Gombe'], quartier: 'Binza' }), false);
  assert.equal(mapKeepsCommunes({ communes: ['Ngaliema', 'Gombe'], radius: 'citywide' }), false);
  assert.match(web('lib/listings.js'), /const dropPlace = bounds && !mapKeepsCommunes\(options\);\n  const \{ whereClause, params \} = buildFilters\(dropPlace \? withoutLocationFilters\(options\) : options\);/);
  assert.ok(map.indexOf('if (severalCommunes) {') < map.indexOf('if (!target) {'), 'before the city view');
});

test('alerts in the app: push wording, and saving one asks for notifications', () => {
  for (const dict of [fr, en]) {
    for (const key of ['bodyApp', 'buttonApp']) assert.ok(dict.listings.listingAlert[key], key);
    for (const key of ['titleApp', 'bodyApp', 'bodyForApp', 'buttonApp']) assert.ok(dict.listings.feedAlert[key], key);
    for (const key of ['bodyApp', 'buttonApp']) assert.doesNotMatch(dict.listings.listingAlert[key], /WhatsApp/);
    for (const key of ['titleApp', 'bodyApp', 'bodyForApp', 'buttonApp']) assert.doesNotMatch(dict.listings.feedAlert[key], /WhatsApp/);
  }
  assert.match(web('components/ListingAlertCard.js'), /t\(app \? 'listings\.listingAlert\.buttonApp' : 'listings\.listingAlert\.button'\)/);
  assert.match(web('components/FeedAlertCard.js'), /t\(app \? 'listings\.feedAlert\.buttonApp' : 'listings\.feedAlert\.button'\)/);
  assert.match(web('components/ListingsSplitView.js'), /<FeedAlertCard params=\{params\} communes=\{communes\} app=\{appMode\} \/>/);
  const favorites = web('lib/favorites.js');
  assert.match(favorites, /if \(isLoggedInClient\(\)\) askAppPushForAlerts\(\);/, 'signed in only: a guest search alerts nobody');
  assert.match(favorites, /bridge\.inNativeApp\(\) \? bridge\.startAppPush\(\{ ask: true, side: 'customer' \}\)/);
});

test('app card: the move-in cost in place of the agency line, the agency when none is stated', () => {
  const card = web('components/app/AppListingCard.js');
  assert.match(card, /const entry = entrySummary\(listing\);\n  const agency = entry \? null : displayableAgencyName\(listing\.agency_name\);/);
  assert.match(card, /\{entry \? \(\n\s*<EntrySummaryLine listing=\{listing\} t=\{t\}/);
  const line = web('components/listings/EntrySummaryLine.js');
  assert.doesNotMatch(line, /^import .*\b(useT|useState|useEffect|getT)\b|^'use client'/m, 'no hooks: serves the server page and the client card');
  for (const dict of [fr, en]) assert.ok(dict.listings.entrySummary.toMoveIn && dict.listings.entrySummary.deposit);
});

test('guide pictures on the app home go through the image resizer', () => {
  const promo = web('components/app/AppPromoCarousel.js');
  assert.match(promo, /import Image from 'next\/image';/);
  assert.match(promo, /item\.imageUrl && allowedHeroUrl\(item\.imageUrl\) \? \(/);
  assert.match(promo, /<Image src=\{item\.imageUrl\} alt="" fill sizes=/);
});

test('listing page details: French case, "celui-ci" kept whole, equipment said once, the section tab follows', () => {
  assert.equal(fr.listings.related.similar, 'Biens similaires');
  assert.match(web('components/ListingAlertCard.js'), /id="listing-alert-title" className="text-balance /);

  const listing = {
    utilities: ['solaire', 'acces_facile'],
    listing_details: { electricity_meter: 'prepaye', landlord_on_site: true },
  };
  const concepts = equipmentConcepts(listing);
  for (const id of ['meter_prepaye', 'landlord_on', 'solar', 'acces']) assert.ok(concepts.has(id), id);
  assert.equal(repeatsEquipment('Courant prépayé', concepts), true);
  assert.equal(repeatsEquipment('Propriétaire sur place', concepts), true);
  const items = ['Deux grandes chambres', 'Parking', 'Climatisations partout', 'Courant prépayé', 'Eau disponible', 'Propriétaire sur place']
    .map((label, id) => ({ id, label }));
  assert.deepEqual(
    withoutEquipmentRepeats(items, listing).map((i) => i.label),
    ['Deux grandes chambres', 'Parking', 'Climatisations partout', 'Eau disponible'],
  );
  // A bullet the page does not show as a chip is never dropped.
  assert.equal(withoutEquipmentRepeats(items, {}).length, items.length);
  assert.match(web('components/listings/PropertyDescription.js'), /withoutEquipmentRepeats\(features\.items, listing\)/);

  const tops = [{ id: 'caracteristiques', top: -900 }, { id: 'couts', top: 180 }, { id: 'emplacement', top: 1400 }];
  assert.equal(activeSectionId(tops, 259), 'couts');
  // A fling past a section lands on the right one: positions, not a band.
  assert.equal(activeSectionId([{ id: 'a', top: -2000 }, { id: 'b', top: -1500 }, { id: 'c', top: 900 }], 259), 'b');
  assert.equal(activeSectionId([{ id: 'a', top: 400 }, { id: 'b', top: 900 }], 259), 'a');
  const nav = web('components/listings/ListingSectionNav.js');
  assert.match(nav, /window\.addEventListener\('scroll', onScroll, \{ passive: true \}\)/);
  assert.doesNotMatch(nav, /IntersectionObserver\(/);
});

test('the store app wears the brand blue #144FC5; the website keeps its royal blue', () => {
  const css = web('app/globals.css');
  const block = css.slice(css.indexOf('/* The store app wears the owner\'s brand blue'));
  assert.match(block, /html\[data-app\] \{\n  --blue: #144fc5;\n  --blue-deep: #144fc5;\n  --blue-900: #0e3a94;/);
  assert.match(css, /^  --blue: #1e3aa8;$/m, 'the website keeps its own blue');
  // The app's logo artwork is that same blue.
  assert.match(css, /--color-blue: var\(--blue\);/, 'utilities follow the token');
});
