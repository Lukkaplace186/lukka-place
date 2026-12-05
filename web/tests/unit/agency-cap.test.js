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

// --- new agencies get a start (2026-12-01) -----------------------------------

import { NEW_AGENCY_POSITIONS } from '@/lib/agencyCap';

const old = (id, v) => ({ id, vendor_id: v, is_new: false });
const fresh = (id, v) => ({ id, vendor_id: v, is_new: true });

test('a new agency with a matching listing is on every page, at its slot, never first', () => {
  const src = [];
  for (let i = 1; i <= 36; i++) src.push(old(i, `o${i % 9}`));
  src.push(fresh(100, 'N1'), fresh(101, 'N1'), fresh(102, 'N1'));
  const ids = capPerAgency(src);
  assert.equal(ids.length, src.length, 'nothing hidden');
  for (let p = 0; p < 3; p++) {
    const page = ids.slice(p * 12, p * 12 + 12);
    assert.ok([100, 101, 102].includes(page[NEW_AGENCY_POSITIONS[0]]), `page ${p + 1}: ${page}`);
    assert.notEqual(page[0], 100);
  }
});

test('at most 3 new agencies a page, rotating so each is shown', () => {
  const src = [];
  for (let i = 1; i <= 24; i++) src.push(old(i, `o${i % 9}`));
  for (let n = 1; n <= 5; n++) { src.push(fresh(100 + n * 10, `N${n}`)); src.push(fresh(101 + n * 10, `N${n}`)); }
  const ids = capPerAgency(src);
  const isNew = new Set(src.filter((r) => r.is_new).map((r) => r.id));
  const page1 = ids.slice(0, 12).filter((id) => isNew.has(id));
  const page2 = ids.slice(12, 24).filter((id) => isNew.has(id));
  assert.equal(page1.length, 3);
  const agencyOf = (id) => src.find((r) => r.id === id).vendor_id;
  const seen = new Set([...page1, ...page2].map(agencyOf));
  assert.equal(seen.size, 5, 'all five new agencies within two pages');
});

test('a new agency already on the page by its own rank takes no extra slot', () => {
  const src = [fresh(1, 'N1'), old(2, 'A'), old(3, 'B'), old(4, 'C'), fresh(5, 'N1')];
  assert.deepEqual(capPerAgency(src, { pageSize: 4 }), [1, 2, 3, 4, 5]);
});

test('the ordered-ids query flags new agencies, never demo accounts', () => {
  assert.match(listings.NEW_AGENCY_SQL, /a\.phone NOT LIKE '2430000%'/);
  assert.match(listings.NEW_AGENCY_SQL, /is_test/);
  assert.match(listings.NEW_AGENCY_SQL, /MIN\(a2\.created_at\)/);
  assert.match(listings.NEW_AGENCY_SQL, /interval '14 days'/);
});
