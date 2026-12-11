import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMPARABLE_KINDS, POSITION_MIN_SAMPLE, blendPoints, pricePosition, quantile } from '@/lib/pricePositionRules';
import { RENT_POINTS_SQL, getPricePosition } from '@/lib/pricePosition';
import { RESIDENTIAL_KINDS } from '@/lib/marketObservationRules';
import { forget } from '@/lib/memo';
import { calls, enqueue, reset } from '../support/fakePool.js';

beforeEach(() => { reset(); forget('rent-points'); });

const squash = (sql) => sql.replace(/\s+/g, ' ').trim();
let nextId = 100;
const point = (over = {}) => ({ id: (nextId += 1), src: 'lukka', commune: 'Limete', beds: 2, kind: 'appartement', amount: 500, recent: false, ...over });
/** `n` prices from `from`, `step` apart. */
const series = (n, from, step, over = {}) => Array.from({ length: n }, (_, i) => point({ amount: from + i * step, ...over }));
/** A cell whose two sides both run 400 → 850, and the listing under test (#1). */
const cell = (self = {}) => [
  point({ id: 1, ...self }),
  ...series(10, 400, 50),
  ...series(10, 400, 50, { src: 'smartimmo' }),
];

test('below / usual / above come from the quartiles of comparable rents', () => {
  assert.equal(pricePosition(cell(), 1, 400).label, 'below');
  assert.equal(pricePosition(cell(), 1, 600).label, 'usual');
  assert.equal(pricePosition(cell(), 1, 850).label, 'above');
  const { low, high, count } = pricePosition(cell(), 1, 600);
  assert.deepEqual({ low, high }, { low: 513, high: 738 });
  assert.equal(count, 10, 'one price seen on both sides counts once, as in the price guide');
});

test('each side needs its own sample, the listing itself left out', () => {
  assert.equal(POSITION_MIN_SAMPLE, 10);
  const ours = cell().filter((p) => p.src === 'lukka'); // #1 + 10 others
  const outside = cell().filter((p) => p.src !== 'lukka');
  assert.ok(pricePosition([...ours, ...outside], 1, 600));
  assert.equal(pricePosition([...ours.slice(0, 10), ...outside], 1, 600), null, '9 of ours beside it');
  assert.equal(pricePosition([...ours, ...outside.slice(1)], 1, 600), null, '9 outside');
});

test('our listings and the outside adverts must agree, or nothing is said', () => {
  // Ours 1 000–1 450, outside 600–1 050: 1 100 is usual for us, dear outside.
  const split = [point({ id: 1 }), ...series(10, 1000, 50), ...series(10, 600, 50, { src: 'smartimmo' })];
  assert.equal(pricePosition(split, 1, 1100), null);
  assert.equal(pricePosition(split, 1, 1500).label, 'above', 'dear on both sides');
  assert.equal(pricePosition(split, 1, 500).label, 'below', 'cheap on both sides');
});

test('like with like: same commune, bedrooms and kind only', () => {
  for (const self of [{ kind: 'villa' }, { beds: 3 }, { commune: 'Gombe' }]) {
    assert.equal(pricePosition(cell(self), 1, 600), null, JSON.stringify(self));
  }
  // Outside adverts never say a house is a Maison Type Locataire.
  const mtl = cell().map((p) => ({ ...p, kind: 'maison_type_locataire' }));
  assert.equal(pricePosition(mtl, 1, 600), null);
  assert.deepEqual(COMPARABLE_KINDS, RESIDENTIAL_KINDS);
});

test('no label for a listing out of the guide, without a price, or where every rent is the same', () => {
  assert.equal(pricePosition(cell(), 999, 600), null);
  for (const bad of [null, 0, -5, 'x']) assert.equal(pricePosition(cell(), 1, bad), null);
  const flat = [point({ id: 1 }), ...series(10, 500, 0), ...series(10, 500, 0, { src: 'smartimmo' })];
  assert.equal(pricePosition(flat, 1, 500), null);
});

test('quantile interpolates like PERCENTILE_CONT; recent adverts weigh double, the count does not', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.25), 1.75);
  assert.equal(quantile([], 0.5), null);
  const { count, values } = blendPoints([point({ amount: 500, recent: true }), point({ amount: 500, src: 'smartimmo' }), point({ amount: 700 })]);
  assert.equal(count, 2);
  assert.deepEqual(values, [500, 500, 700]);
});

test('the points keep the price guide\'s filters', () => {
  const sql = squash(RENT_POINTS_SQL);
  assert.match(sql, /p\.status = 1 AND p\.approve_status = 1/);
  assert.match(sql, /o\.excluded_reason IS NULL/);
  assert.match(sql, /COALESCE\(p\.furnished, false\) = false/);
  assert.match(sql, /NOT IN \('jour', 'semaine'\)/);
  assert.match(sql, /is_test/);
  assert.match(sql, /catc\.language_id = 26/);
  assert.match(sql, /o\.property_kind = ANY\(\$1::text\[\]\)/);
  assert.doesNotMatch(sql, /\$2/);
});

const row = (p) => ({ ref_id: String(p.id), src: p.src, commune: p.commune, beds: p.beds, kind: p.kind, amount: p.amount, recent: p.recent });
const listing = { id: 1, purpose: 'rent', price: 10200, price_period: 'an' };

test('getPricePosition reads once for many pages, on the page\'s own price; yearly rent ÷ 12', async () => {
  enqueue(cell().map(row));
  assert.equal((await getPricePosition(listing)).label, 'above'); // 850 a month
  assert.equal((await getPricePosition({ ...listing, price: 400, price_period: 'mois' })).label, 'below');
  assert.equal(calls.length, 1);
});

test('sales, short stays and PRICE_POSITION=off never query; a failed read is null', async () => {
  assert.equal(await getPricePosition({ ...listing, purpose: 'sale' }), null);
  process.env.PRICE_POSITION = 'off';
  try { assert.equal(await getPricePosition(listing), null); } finally { delete process.env.PRICE_POSITION; }
  assert.equal(calls.length, 0);
  enqueue([]);
  assert.equal(await getPricePosition(listing), null);
});

test('one market figure per page: the median line shows only when there is no label', () => {
  const component = readFileSync(new URL('../../components/listings/PricePosition.js', import.meta.url), 'utf8');
  assert.match(component, /if \(!position\) return <MarketMedianLine listing=\{listing\} \/>/);
  const page = readFileSync(new URL('../../app/(site)/listings/[id]/page.js', import.meta.url), 'utf8');
  assert.match(page, /<PricePosition listing=\{listing\} \/>/);
  assert.doesNotMatch(page, /MarketMedianLine/);
});

test('the green chip under the price never contradicts the label, and the links survive it', () => {
  const read = (f) => readFileSync(new URL(`../../components/listings/${f}.js`, import.meta.url), 'utf8');
  assert.match(read('MarketPriceChip'), /if \(label && label !== 'below'\) return null;/);
  assert.match(read('PricePosition'), /marketLinks\(\{ listing, guide: guideForListing\(guides, listing\), t \}\)/);
  assert.match(read('MarketMedianLine'), /marketLinks\(\{ listing, guide, t \}\)/);
});
