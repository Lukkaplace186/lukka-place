import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as listings from '@/lib/listings';
import { calls, enqueue, normalizeSql, reset } from '../support/fakePool.js';
import {
  MIN_BUDGET_LANDING_LISTINGS,
  RENT_BUDGETS,
  budgetFromEnglishSlug,
  budgetFromSlug,
  budgetSlug,
  englishBudgetSlug,
  monthlyRentSql,
} from '@/lib/rentBudget';
import { budgetCount, budgetLinks, landingIndexable, landingPathsFromFacets, listingsHrefFor, parseSeoSegments, seoPath } from '@/lib/seoPages';
import { toEnglishPath, toFrenchPath } from '@/lib/localePaths';

/**
 * Budget landing pages (2026-12-05): /location/…/moins-de-300-dollars, rent
 * only, by MONTHLY amount, and only with MIN_BUDGET_LANDING_LISTINGS behind
 * them — the "Par budget" line and the sitemap never point at a thin page.
 */

test.beforeEach(() => reset());

test('the budget slug round-trips and only the listed bands are pages', () => {
  for (const amount of RENT_BUDGETS) {
    assert.equal(budgetFromSlug(budgetSlug(amount)), amount);
    assert.equal(budgetFromEnglishSlug(englishBudgetSlug(amount)), amount);
  }
  assert.equal(budgetFromSlug('moins-de-250-dollars'), null);
  assert.equal(budgetFromSlug('moins-de-300'), null);
});

test('a budget is the last segment of a rent page, after every existing shape', () => {
  assert.deepEqual(
    { ...parseSeoSegments('location', ['moins-de-300-dollars']) },
    { ...parseSeoSegments('location', []), budget: 300 },
  );
  const p = parseSeoSegments('location', ['maisons', 'limete', 'moins-de-500-dollars']);
  assert.equal(p.propertyType, 'maison');
  assert.equal(p.commune, 'Limete');
  assert.equal(p.budget, 500);
  assert.equal(parseSeoSegments('location', ['lubumbashi', 'moins-de-200-dollars']).city, 'Lubumbashi');
  assert.equal(parseSeoSegments('location', ['limete']).budget, null);
  // Not under /vente, not in the middle, not an unlisted amount, not a 4th segment.
  assert.equal(parseSeoSegments('vente', ['moins-de-300-dollars']), null);
  assert.equal(parseSeoSegments('location', ['moins-de-300-dollars', 'limete']), null);
  assert.equal(parseSeoSegments('location', ['limete', 'moins-de-250-dollars']), null);
  assert.equal(parseSeoSegments('location', ['maisons', 'limete', 'gombe', 'moins-de-300-dollars']), null);
});

test('seoPath builds the same addresses parseSeoSegments reads', () => {
  assert.equal(seoPath({ transaction: 'location', budget: 300 }), '/location/moins-de-300-dollars');
  assert.equal(seoPath({ transaction: 'location', propertyType: 'maison', commune: 'Limete', budget: 500 }), '/location/maisons/limete/moins-de-500-dollars');
  assert.equal(seoPath({ transaction: 'location', city: 'Lubumbashi', budget: 200 }), '/location/lubumbashi/moins-de-200-dollars');
  assert.equal(seoPath({ transaction: 'vente', budget: 300 }), null);
  assert.equal(seoPath({ transaction: 'location', budget: 250 }), null);
  const path = '/location/appartements/gombe/moins-de-1000-dollars';
  const parsed = parseSeoSegments('location', path.split('/').slice(2));
  assert.equal(seoPath(parsed), path);
});

test('English twins: /en/rent/…/under-N-dollars, and localePaths agrees with rentBudget', () => {
  for (const amount of RENT_BUDGETS) {
    const fr = `/location/maisons/limete/${budgetSlug(amount)}`;
    const en = toEnglishPath(fr);
    assert.equal(en, `/en/rent/houses/limete/${englishBudgetSlug(amount)}`);
    assert.equal(toFrenchPath(en), fr);
  }
  assert.equal(toEnglishPath('/location/moins-de-300-dollars'), '/en/rent/under-300-dollars');
  // The French budget spelling under /en is refused, like a French type slug.
  assert.equal(toFrenchPath('/en/rent/moins-de-300-dollars'), null);
});

const facet = (commune, propertyType, count, b) => ({
  commune,
  purpose: 'rent',
  propertyType,
  count,
  budgets: { 200: b[0], 300: b[1], 500: b[2], 1000: b[3] },
});

const FACETS = [
  facet('Limete', 'maison', 10, [1, 4, 7, 9]),
  facet('Limete', 'appartement', 6, [0, 1, 3, 6]),
  // Overlay rows re-count the same listings: never in an all-types total.
  facet('Limete', 'parcelle', 5, [1, 3, 4, 5]),
  facet('Gombe', 'appartement', 8, [0, 0, 1, 2]),
  // Lubumbashi is its own city: never in Kinshasa's counts.
  facet('Lubumbashi', 'maison', 9, [5, 6, 8, 9]),
  { commune: 'Limete', purpose: 'sale', propertyType: 'maison', count: 4, budgets: { 200: 0, 300: 0, 500: 0, 1000: 0 } },
];

test('budget counts follow the page: its commune, type and city, without overlay rows', () => {
  const limete = parseSeoSegments('location', ['limete']);
  assert.equal(budgetCount(FACETS, limete, 300), 4 + 1);
  assert.equal(budgetCount(FACETS, parseSeoSegments('location', ['maisons', 'limete']), 300), 4);
  assert.equal(budgetCount(FACETS, parseSeoSegments('location', ['parcelles', 'limete']), 300), 3);
  const kinshasa = parseSeoSegments('location', []);
  assert.equal(budgetCount(FACETS, kinshasa, 1000), 9 + 6 + 2);
  assert.equal(budgetCount(FACETS, parseSeoSegments('location', ['lubumbashi']), 200), 5);
  assert.equal(budgetCount(FACETS, parseSeoSegments('vente', ['limete']), 300), 0);
});

test('the "Par budget" line links only bands with enough listings', () => {
  const links = budgetLinks(parseSeoSegments('location', ['limete']), FACETS);
  assert.deepEqual(links.map((l) => l.amount), [300, 500, 1000]);
  assert.ok(links.every((l) => l.count >= MIN_BUDGET_LANDING_LISTINGS));
  assert.equal(links[0].path, '/location/limete/moins-de-300-dollars');
  // Gombe's appartements never reach 3 under $1,000: no budget link at all.
  assert.deepEqual(budgetLinks(parseSeoSegments('location', ['gombe']), FACETS), []);
  assert.deepEqual(budgetLinks(parseSeoSegments('vente', ['limete']), FACETS), []);
});

test('a band that copies another page is left out (same listings as a cheaper band, or the whole page)', () => {
  const facets = [facet('Kalamu', 'appartement', 8, [3, 3, 8, 8])];
  const links = budgetLinks(parseSeoSegments('location', ['kalamu']), facets);
  // 200 kept; 300 = the same 3 listings; 500 and 1000 = all 8 (the commune page itself).
  assert.deepEqual(links.map((l) => [l.amount, l.count]), [[200, 3]]);
});

test('the sitemap lists exactly the budget pages the line links', () => {
  const paths = landingPathsFromFacets(FACETS);
  assert.ok(paths.includes('/location/limete/moins-de-300-dollars'));
  assert.ok(paths.includes('/location/moins-de-200-dollars') === false, 'Kinshasa has 1 + 1 under $200');
  assert.ok(paths.includes('/location/lubumbashi/moins-de-200-dollars'));
  assert.ok(!paths.some((p) => p.startsWith('/location/gombe/moins-de')));
  assert.ok(!paths.some((p) => p.startsWith('/vente') && p.includes('dollars')));
});

test('a budget page is indexed only from MIN_BUDGET_LANDING_LISTINGS listings', () => {
  const page = parseSeoSegments('location', ['moins-de-300-dollars']);
  assert.equal(landingIndexable(page, MIN_BUDGET_LANDING_LISTINGS - 1), false);
  assert.equal(landingIndexable(page, MIN_BUDGET_LANDING_LISTINGS), true);
});

test('monthly amount: a yearly rent is a twelfth, a day or week rate and "prix sur demande" never count', () => {
  const sql = monthlyRentSql('p');
  assert.match(sql, /p\.purpose = 'rent'/);
  assert.match(sql, /p\.price > 0/);
  assert.match(sql, /NOT IN \('jour', 'semaine'\)/);
  assert.match(sql, /p\.price_period = 'an' THEN p\.price \/ 12\.0/);
});

test('getListings with a budget filters on the monthly amount, behind the approved filter', async () => {
  enqueue([{ total: '0' }]);
  enqueue([]);
  await listings.getListings({ transactionType: 'location', commune: 'Limete', monthlyRentMax: 300 });
  const sql = calls.map((c) => c.sql).join('\n');
  assert.ok(sql.includes('p.status = 1 AND p.approve_status = 1'));
  // The bound is a real placeholder for the 300 passed in (a lost "$" once made
  // it a literal and Postgres refused the unused parameter).
  const n = calls[0].values.indexOf(300) + 1;
  assert.ok(n > 0);
  assert.ok(sql.includes(`${normalizeSql(monthlyRentSql('p'))} <= $${n}::numeric`));
});

test('getSeoFacets counts each band per row', async () => {
  enqueue([{ commune: 'Limete', purpose: 'rent', property_type: 'maison', n: '10', b200: '1', b300: '4', b500: '7', b1000: '9' }]);
  enqueue([]);
  enqueue([]);
  const rows = await listings.getSeoFacets();
  assert.deepEqual(rows[0].budgets, { 200: 1, 300: 4, 500: 7, 1000: 9 });
  for (const amount of RENT_BUDGETS) assert.ok(calls[0].sql.includes(`AS b${amount}`));
});

test('"voir sur la carte" from a budget page keeps the budget', () => {
  assert.equal(listingsHrefFor({ transactionType: 'location', commune: 'Limete', priceMax: 300 }), '/listings?transaction_type=location&commune=Limete&price_max=300');
});

test('the landing page renders the discreet budget line from budgetLinks', () => {
  const src = readFileSync(new URL('../../components/seo/SeoLandingPage.js', import.meta.url), 'utf8');
  assert.match(src, /budgetLinks\(basePage, facets\)/);
  assert.match(src, /t\('seo\.byBudget'\)/);
  assert.match(src, /monthlyRentMax: page\.budget/);
});

test('price_max stays a real placeholder (the budget commit once dropped its "$" and broke every price search)', async () => {
  enqueue([{ total: '0' }]);
  enqueue([]);
  await listings.getListings({ transactionType: 'location', priceMax: 300 });
  const n = calls[0].values.indexOf(300) + 1;
  assert.ok(n > 0);
  assert.ok(calls[0].sql.includes(`p.price <= $${n}`), calls[0].sql);
  // Every pushed value is referenced by its own placeholder.
  calls[0].values.forEach((_, i) => assert.ok(calls[0].sql.includes(`$${i + 1}`), `$${i + 1} unused`));
});
