import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as listings from '@/lib/listings';
import { calls, enqueue, reset } from '../support/fakePool.js';
import { capPerAgency } from '@/lib/agencyCap';

/** At most 4 listings of one agency per page of 12 (2026-11-30). */

const rows = (spec) => spec.map((v, i) => ({ id: i + 1, vendor_id: v }));
const perPage = (ids, src) => {
  const byId = new Map(src.map((r) => [r.id, r.vendor_id]));
  const pages = [];
  for (let i = 0; i < ids.length; i += 12) {
    const c = {};
    for (const id of ids.slice(i, i + 12)) c[byId.get(id)] = (c[byId.get(id)] || 0) + 1;
    pages.push(c);
  }
  return pages;
};

test('no agency holds more than 4 of a page while others can fill it', () => {
  const src = rows([...'LLLLLLLLLL', ...'abcdefghijklmnopqrst'.split('')]);
  const ids = capPerAgency(src);
  assert.equal(ids.length, src.length, 'nothing is hidden');
  assert.equal(new Set(ids).size, src.length);
  for (const page of perPage(ids, src).slice(0, 2)) assert.ok((page.L || 0) <= 4, JSON.stringify(page));
});

test('the best match still comes first and the order is otherwise kept', () => {
  const src = rows(['L', 'L', 'L', 'L', 'L', 'L', 'A', 'B', 'C']);
  assert.deepEqual(capPerAgency(src, { pageSize: 6, perAgency: 2 }), [1, 2, 7, 8, 9, 3, 4, 5, 6]);
});

test('a page fills in order when too few agencies remain', () => {
  const src = rows(['L', 'L', 'L', 'L', 'L', 'L', 'A']);
  assert.deepEqual(capPerAgency(src, { pageSize: 6, perAgency: 2 }), [1, 2, 7, 3, 4, 5, 6]);
});

test('agents of one agency count together; no vendor falls back to the agent', () => {
  const src = [
    { id: 1, vendor_id: 9, agent_id: 125 }, { id: 2, vendor_id: 9, agent_id: 107 },
    { id: 3, vendor_id: 9, agent_id: 125 }, { id: 4, vendor_id: null, agent_id: 5 },
    { id: 5, vendor_id: null, agent_id: 5 }, { id: 6, vendor_id: null, agent_id: 6 },
  ];
  assert.deepEqual(capPerAgency(src, { pageSize: 3, perAgency: 2 }), [1, 2, 4, 3, 5, 6]);
  assert.deepEqual(capPerAgency([]), []);
  assert.deepEqual(capPerAgency(null), []);
});

test('getListings caps only when asked, on the default order, and keeps the public gate', async () => {
  reset();
  enqueue([{ total: '3' }]);
  enqueue([{ id: 1, vendor_id: 1, agent_id: 1 }, { id: 2, vendor_id: 2, agent_id: 2 }, { id: 3, vendor_id: 1, agent_id: 1 }]);
  enqueue([{ id: 1 }, { id: 2 }]);
  const out = await listings.getListings({ limit: 2, offset: 0, agencyCap: true });
  assert.equal(out.total, 3);
  assert.equal(calls.length, 3);
  assert.match(calls[1].sql, /SELECT p\.id, a\.vendor_id, p\.agent_id/);
  assert.match(calls[1].sql, /ORDER BY/);
  assert.match(calls[2].sql, /p\.id = ANY\(\$1::bigint\[\]\) AND p\.status = 1 AND p\.approve_status = 1/);
  assert.deepEqual(calls[2].values, [[1, 2]]);

  reset();
  enqueue([{ total: '3' }]);
  enqueue([]);
  await listings.getListings({ limit: 2, offset: 0, agencyCap: true, sort: 'price_asc' });
  assert.equal(calls.length, 2, 'a chosen sort is not capped');
  reset();
  enqueue([{ total: '3' }]);
  enqueue([]);
  await listings.getListings({ limit: 2, offset: 0 });
  assert.equal(calls.length, 2, 'internal readers are not capped');
});

test('the results page and the endless feed ask for the cap', () => {
  const page = readFileSync(new URL('../../app/(site)/listings/(search)/(results)/page.js', import.meta.url), 'utf8');
  const feed = readFileSync(new URL('../../lib/listingsFeed.js', import.meta.url), 'utf8');
  assert.match(page, /allowRelax: true, agencyCap: true/);
  assert.match(feed, /allowRelax: true, agencyCap: true/);
});
