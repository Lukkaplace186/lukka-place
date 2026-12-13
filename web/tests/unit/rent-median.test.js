import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { RENT_MEDIAN_MIN_SAMPLE, mergeAdverts, rentPosition, sourceShares, weightedMedian } from '@/lib/rentMedianRules';
import { RENT_POINTS_SQL, getRentPosition, pricePositionOff } from '@/lib/rentMedian';
import { RESIDENTIAL_KINDS } from '@/lib/marketObservationRules';
import { forget } from '@/lib/memo';
import { calls, enqueue, reset } from '../support/fakePool.js';

beforeEach(() => { reset(); forget('rent-points'); });

let nextId = 100;
const point = (over = {}) => ({ id: (nextId += 1), src: 'lukka', commune: 'Limete', beds: 2, kind: 'appartement', amount: 500, recent: false, ...over });
/** `n` prices from `from`, `step` apart. */
const series = (n, from, step, over = {}) => Array.from({ length: n }, (_, i) => point({ amount: from + i * step, ...over }));
const home = { id: 1, commune: 'Limete', beds: 2, kind: 'appartement' };

test('like for like: same commune, bedrooms and kind, from every source, 20 adverts or nothing', () => {
  const ours = series(10, 400, 10);
  const outside = series(10, 505, 10, { src: 'facebook' });
  const elsewhere = [
    ...series(30, 5000, 10, { beds: 3 }), ...series(30, 5000, 10, { commune: 'Gombe' }), ...series(30, 5000, 10, { kind: 'villa' }),
  ];
  const position = rentPosition([...ours, ...outside, ...elsewhere], home, 600);
  assert.deepEqual(position, { scope: 'market', n: 20, sample: 20, median: 498, differencePct: 20 });
  assert.equal(RENT_MEDIAN_MIN_SAMPLE, 20);
  assert.equal(rentPosition([...ours, ...outside.slice(1), ...elsewhere], home, 600), null, '19 is too few');
  assert.equal(rentPosition([...ours, ...outside.slice(1), point({ id: 1 })], home, 600), null, 'never its own comparable');
  // An outside advert may carry the same number as the listing.
  assert.equal(rentPosition([...ours, ...outside.slice(1), point({ id: 1, src: 'facebook', amount: 700 })], home, 600).n, 20);
});

test('nothing to compare: no price, no bedrooms, no kind, the commune named like the city', () => {
  const points = series(30, 400, 10);
  assert.ok(rentPosition(points, home, 600));
  for (const amount of [0, null, NaN]) assert.equal(rentPosition(points, home, amount), null);
  for (const over of [{ beds: NaN }, { beds: 0 }, { kind: null }, { kind: 'terrain' }, { commune: null }]) {
    assert.equal(rentPosition(points, { ...home, ...over }, 600), null);
  }
  assert.equal(rentPosition(series(30, 400, 10, { commune: 'Kinshasa' }), { ...home, commune: 'Kinshasa' }, 600), null);
});

test('the same price on two sites counts once, recent adverts count double', () => {
  const merged = mergeAdverts([point(), point(), point({ src: 'smartimmo' }), point({ amount: 700, recent: true })]);
  assert.deepEqual(merged, [
    { price: 500, count: 2, sample: 2, weight: 2 },
    { price: 700, count: 1, sample: 1, weight: 2 },
  ]);
  assert.equal(weightedMedian(merged), 600, 'two on each side');
  assert.equal(weightedMedian([]), null);
});

test('no outside site counts for more than all the others together', () => {
  const site = series(60, 300, 1, { src: 'smartimmo' });
  const others = [...series(20, 1000, 1), ...series(10, 1100, 1, { src: 'facebook' })];
  assert.deepEqual([...sourceShares([...site, ...others])], [['smartimmo', 0.5], ['lukka', 1], ['facebook', 1]]);
  const position = rentPosition([...site, ...others], home, 1000);
  assert.equal(position.n, 90, 'every advert is still announced');
  assert.equal(position.sample, 60);
  assert.ok(position.median > 350, 'not the one site\'s own median (330)');
  assert.equal(rentPosition([...site, point()], home, 500), null, 'one site alone is no market');
  // Our own listings are the checked ones: never reduced.
  assert.equal(sourceShares([...series(40, 300, 1), point({ src: 'facebook' })]).get('lukka'), 1);
});

test('a shared price is not dragged down with the big site (Limete, 2026-12-13)', () => {
  // Every source asks mostly 500; the big one is just over half. Reduced after
  // the merge, 500 belonged to it alone and the median fell under every source.
  const points = [
    ...series(12, 300, 10), ...series(20, 500, 0), ...series(8, 600, 10),
    ...series(14, 305, 10, { src: 'smartimmo' }), ...series(22, 500, 0, { src: 'smartimmo' }), ...series(8, 605, 10, { src: 'smartimmo' }),
  ];
  assert.equal(rentPosition(points, home, 500).median, 500);
});

test('getRentPosition: one read for every page, the page\'s own price, the kill switch, never a throw', async () => {
  const rows = series(25, 400, 10).map(({ id, ...row }) => ({ ...row, ref_id: String(id), amount: String(row.amount) }));
  const listing = { id: '1', purpose: 'rent', price: 900, commune: 'Limete', beds: 2, category_name: 'Appartement' };
  enqueue(rows);
  assert.deepEqual(await getRentPosition(listing), { scope: 'market', n: 25, sample: 25, median: 520, differencePct: 73 });
  assert.equal((await getRentPosition({ ...listing, price: 520 })).differencePct, 0);
  assert.equal((await getRentPosition({ ...listing, price: 6240, price_period: 'an' })).differencePct, 0, 'a yearly rent ÷ 12');
  assert.equal(calls.length, 1, 'kept five minutes');
  assert.deepEqual(calls[0].values, [RESIDENTIAL_KINDS]);
  for (const over of [{ purpose: 'sale' }, { price_period: 'jour' }, { parcelle_subtype: 'maison_type_locataire' }, { commune: null }]) {
    assert.equal(await getRentPosition({ ...listing, ...over }), null);
  }
  process.env.PRICE_POSITION = 'off';
  try {
    assert.equal(await getRentPosition(listing), null);
    assert.equal(pricePositionOff(), true, 'MarketMedianLine hides its median on the same switch');
  } finally { delete process.env.PRICE_POSITION; }
  assert.equal(pricePositionOff(), false, 'unset is on');
});

test('the read keeps the guide\'s filters', () => {
  const sql = RENT_POINTS_SQL.replace(/\s+/g, ' ');
  assert.match(sql, /p\.status = 1 AND p\.approve_status = 1/);
  assert.match(sql, /COALESCE\(p\.furnished, false\) = false/);
  assert.match(sql, /o\.excluded_reason IS NULL/);
  assert.match(sql, /o\.property_kind = ANY\(\$1::text\[\]\)/);
});
