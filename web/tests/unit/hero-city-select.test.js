import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { enqueue, reset, calls } from '../support/fakePool.js';
import { ALL_CITIES } from '@/lib/cities';
import { HERO_CITY_ORDER, cityChoiceRows, cityCommuneChips, communeResultsHref, matchCities, matchOtherCityCommunes, mergePlaceSuggestions } from '@/lib/placeSuggestions';
import { getCityListingCounts } from '@/lib/publicCities';
import { searchGazetteer } from '@/lib/gazetteer';
import fr from '../../lib/i18n/fr.json' with { type: 'json' };
import en from '../../lib/i18n/en.json' with { type: 'json' };

/*
 * The hero's city, always on screen (2026-12-01). A visitor in Lubumbashi saw
 * "Voir 865 biens" over Kinshasa communes, with Ville folded away on a phone.
 * Ville stays a select (owner: visitors pick, they don't type), now never
 * folded, with counts; the commune box, button and pills follow it.
 */
const WEB = path.resolve(import.meta.dirname, '../..');
const read = (file) => fs.readFileSync(path.join(WEB, file), 'utf8');

test.beforeEach(() => reset());

// --- the select -------------------------------------------------------------

test('Ville is a select, never folded on a phone, each city with its count', () => {
  const bar = read('components/SearchBar.js');
  assert.match(bar, /id="hero-city"/);
  // The city's box carries no `folded` class: only Type, Chambres, Budget fold.
  assert.match(bar, /<div className=\{`col-span-2 min-w-0 \$\{spanTop\}`\}>\s*<label htmlFor="hero-city"/);
  assert.match(bar, /<option key=\{name\} value=\{name\}>\{cityOptionLabel\(name\)\}<\/option>/);
  // Courte durée is narrower than a tab's count: names only.
  assert.match(bar, /const tabCounts = isShortStay \? null : cityCounts\?\.\[transactionType\] \|\| null/);
  assert.match(read('app/(site)/(home)/page.js'), /getCityListingCounts\('location'\),\s*getCityListingCounts\('vente'\)/);
});

test('the city rows keep the owner order and honest counts', () => {
  const rows = cityChoiceRows({ Kinshasa: 871, Lubumbashi: 21 }, 894);
  assert.deepEqual(rows.map((r) => r.city), HERO_CITY_ORDER);
  assert.equal(rows[0].city, 'Kinshasa');
  assert.equal(rows[1].city, ALL_CITIES);
  assert.equal(rows[0].count, 871);
  assert.equal(rows[1].count, 894);
  // A city a working count did not return has no listing: 0 is the fact.
  assert.equal(rows.find((r) => r.city === 'Goma').count, 0);
  assert.ok(cityChoiceRows(null, null).every((r) => r.count === null), 'a failed count shows no numbers');
});

test('city counts follow the search: no city_id is Kinshasa, the total is every city', async () => {
  enqueue([
    { city_id: 1, count: 800 },
    { city_id: null, count: 65 },
    { city_id: 2, count: 12 },
  ]);
  enqueue([
    { city_id: 1, name: 'Kinshasa' },
    { city_id: 2, name: 'Lubumbashi' },
  ]);
  const counts = await getCityListingCounts();
  assert.deepEqual(counts, { total: 877, cities: { Kinshasa: 865, Lubumbashi: 12 } });
  assert.match(calls[0].text, /p\.status = 1 AND p\.approve_status = 1/);
  assert.doesNotMatch(calls[0].text, /p\.purpose/);
});

test('city counts follow the tab, so the select and the button agree', async () => {
  enqueue([{ city_id: 1, count: 871 }]);
  enqueue([{ city_id: 1, name: 'Kinshasa' }]);
  const counts = await getCityListingCounts('location');
  assert.deepEqual(counts, { total: 871, cities: { Kinshasa: 871 } });
  assert.match(calls[0].text, /p\.purpose = \$1/);
  assert.deepEqual(calls[0].values, ['rent']);
});

// --- the commune box ----------------------------------------------------------

test('with Lubumbashi chosen, its communes lead, from one letter', () => {
  const rows = mergePlaceSuggestions('k', searchGazetteer('k', 8), 8, 'Lubumbashi');
  assert.equal(rows[0].city, 'Lubumbashi');
  assert.ok(rows.some((r) => r.commune === 'Kampemba' && r.city === 'Lubumbashi'));
  // The empty box lists them all, never the commune named like the city.
  const all = matchOtherCityCommunes('', 100, 'Lubumbashi');
  assert.ok(all.length >= 5);
  assert.ok(all.every((r) => r.city === 'Lubumbashi'));
  assert.ok(!all.some((r) => r.label === 'Lubumbashi'));
});

test('without a chosen city, a half-typed city is the city before the Kinshasa quartier', () => {
  const rows = mergePlaceSuggestions('lubum', searchGazetteer('lubum', 8));
  assert.equal(rows[0].type, 'city');
  assert.equal(rows[0].city, 'Lubumbashi');
  assert.ok(rows.slice(1).some((r) => r.type === 'quartier' && r.label === 'Lubumbashi'));
  const kampemba = mergePlaceSuggestions('Kampemba', searchGazetteer('Kampemba', 8)).find((r) => r.commune === 'Kampemba');
  assert.equal(kampemba?.city, 'Lubumbashi');
});

test('two letters keep Kinshasa places on top, the city still listed', () => {
  const rows = mergePlaceSuggestions('go', searchGazetteer('go', 8));
  assert.equal(rows[0].label, 'Gombe');
  assert.ok(rows.some((r) => r.type === 'city' && r.city === 'Goma'));
  assert.deepEqual(matchCities('g'), [], 'one letter matches no city');
});

test('the box sends the chosen city and a pick sets its own city', () => {
  const bar = read('components/SearchBar.js');
  assert.match(bar, /city=\{ville\}/);
  const src = read('components/LocationAutocomplete.js');
  assert.match(src, /if \(scopedCity\) scope\.set\('city', scopedCity\)/);
  // An answer for the previous city is not shown under the new one.
  assert.match(src, /remote\.query === trimmedValue && remote\.city === scopedCity/);
  assert.match(src, /if \(result\.type === 'city'\) \{[\s\S]*?params\.set\('ville', result\.city\)/);
  assert.match(src, /if \(placeCity === DEFAULT_CITY\) params\.delete\('ville'\);\s*else params\.set\('ville', placeCity\);/);
  const route = read('app/api/locations/autocomplete/route.js');
  assert.match(route, /mergePlaceSuggestions\(q, matches, MAX_RESULTS, chosenCity\)/);
  assert.match(route, /getPopularCommunes\(200\)/);
});

// --- button and pills -----------------------------------------------------------

test('the button names the place and the pills are the chosen city’s', () => {
  const bar = read('components/SearchBar.js');
  assert.match(bar, /const place = typedCommune \|\| \(ville === ALL_CITIES \? null : ville\)/);
  assert.match(bar, /place \? t\('home\.search\.seeCountIn', \{ count, place \}\) : t\('home\.search\.seeCountNational', \{ count \}\)/);
  assert.match(bar, /\.filter\(\(\{ commune \}\) => ville === ALL_CITIES \|\| \(cityOfCommune\(commune\) \|\| DEFAULT_CITY\) === ville\)/);
  assert.match(bar, /t\('home\.search\.popularCommunesIn', \{ city: ville \}\)/);
});

test('the new strings exist in both languages, and no Goma in the copy', () => {
  for (const dict of [fr, en]) {
    for (const key of ['seeCountIn', 'seeCountNational']) {
      assert.ok(dict.home.search[key].one && dict.home.search[key].other, key);
    }
    assert.ok(dict.home.search.seeCountIn.other.includes('{place}'));
    assert.ok(dict.home.search.popularCommunesIn.includes('{city}'));
    assert.ok(dict.home.search.heroPlaceholderIn.includes('{examples}'));
    assert.doesNotMatch(JSON.stringify(dict.home.search), /Goma/);
  }
  assert.equal(fr.home.search.locationLabel, 'Commune ou quartier');
});

// --- the app's card (2026-12-03) ------------------------------------------------
// The store app's home card (compact) kept Ville in its criteria fold: the
// button read "Voir 1038 biens à Kinshasa" and Lubumbashi was out of sight.

test('the app card shows the city too, not in its criteria fold', () => {
  const bar = read('components/SearchBar.js');
  // Same unfolded box for every card; on the app's, a pin stands for "Ville".
  assert.doesNotMatch(bar, /compact \? folded/);
  // 2026-12-04: the website's card is drawn the same way below sm (labels for
  // screen readers, the pin, the criteria icon beside the place field).
  assert.match(bar, /<label htmlFor="hero-city" className=\{'max-sm:sr-only ' \+ FIELD_LABEL\}>/);
  assert.match(bar, /<label htmlFor="hero-location" className=\{'max-sm:sr-only ' \+ FIELD_LABEL\}>/);
  assert.match(bar, /\n\s*<MapPin [^>]*sm:hidden" \/>\n/);
  assert.match(bar, /\n\s*\{criteriaButton\}\n/);
  assert.doesNotMatch(bar, /compact \? null : <button/, 'no second, text criteria button');
  // The fold's count and its controls no longer include the city.
  assert.match(bar, /const foldedActive = \[Boolean\(propertyType\),/);
  assert.doesNotMatch(bar, /aria-controls=\{`hero-city /);
  // The placeholder names the chosen city's places once it is not Kinshasa.
  assert.match(bar, /placeholder=\{\(compact \|\| phone\) && \(ville === DEFAULT_CITY \|\| ville === ALL_CITIES\) \? t\('appShell\.home\.searchPlaceholder'\) : placeholder\}/);
  assert.match(bar, /useSyncExternalStore\(subscribePhone, readPhone, readPhoneOnServer\)/, 'false on the server: no hydration mismatch');
  // The card reports its city to the app home.
  assert.match(bar, /onVilleChange\?\.\(ville\);/);
});

test('the app home passes the counts and every city’s communes', () => {
  const page = read('app/(site)/(home)/page.js');
  assert.match(page, /if \(app\) return <AppHomePage propertyTypes=\{propertyTypes\} communes=\{communes\} total=\{total\} cityCounts=\{cityCounts\}/);
  assert.match(page, /cityCounts=\{cityCounts\}\s*savedSearch=/);
  const top = read('components/AppHomeTop.js');
  assert.match(top, /cityCounts=\{cityCounts\}\s*onVilleChange=\{setVille\}\s*compact/);
  assert.match(top, /const chips = useMemo\(\(\) => cityCommuneChips\(communes, ville, CHIP_COUNT\), \[communes, ville\]\);/);
  assert.match(top, /\{chips\.map\(/);
  assert.match(top, /guideSlug \? `\/commune\/\$\{guideSlug\}` : communeResultsHref\(commune\)/);
});

test('the app’s commune chips are the chosen city’s, busiest first', () => {
  const communes = [
    { commune: 'Limete', count: 316 },
    { commune: 'Gombe', count: 200 },
    { commune: 'Kampemba', count: 9 },
    { commune: 'Lubumbashi', count: 7 },
    { commune: 'Ngaliema', count: 150 },
  ];
  assert.deepEqual(cityCommuneChips(communes, 'Kinshasa', 8).map((c) => c.commune), ['Limete', 'Gombe', 'Ngaliema']);
  assert.deepEqual(cityCommuneChips(communes, 'Lubumbashi', 8).map((c) => c.commune), ['Kampemba', 'Lubumbashi']);
  assert.deepEqual(cityCommuneChips(communes, ALL_CITIES, 2).map((c) => c.commune), ['Limete', 'Gombe']);
  // A city with no listed commune draws no row.
  assert.deepEqual(cityCommuneChips(communes, 'Matadi', 8), []);
});

test('a chip of another city opens its results in that city', () => {
  assert.equal(communeResultsHref('Kampemba'), '/listings?ville=Lubumbashi&commune=Kampemba');
  assert.equal(communeResultsHref('Limete'), '/listings?commune=Limete');
});

test('the button’s first number is the chosen city’s, as the select shows it', () => {
  const bar = read('components/SearchBar.js');
  assert.match(bar, /const own = cityCounts\?\.\[HERO_TRANSACTION_BY_TAB\[HERO_DEFAULT_TAB\]\]\?\.cities\?\.\[DEFAULT_CITY\];\s*return Number\.isFinite\(own\) \? own : initialCount;/);
});
