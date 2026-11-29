import test from 'node:test';
import assert from 'node:assert/strict';
import * as listings from '@/lib/listings';
import { calls, enqueue, reset } from '../support/fakePool.js';
import { pickDiverseSimilar } from '@/lib/similarSearch';

/**
 * "Biens similaires" spread across agencies (2026-11-29): one card per other
 * agency first, closest first; the page's own agency only fills what is left.
 */

const row = (id, vendor, agent = id * 10) => ({ id, agent_id: agent, similar_vendor_id: vendor });

test('one card per other agency, in closeness order, own agency last', () => {
  const candidates = [
    row(1, 'OWN'), row(2, 'A'), row(3, 'A'), row(4, 'OWN'),
    row(5, 'B'), row(6, 'C'), row(7, 'B'), row(8, 'D'), row(9, 'E'), row(10, 'F'),
  ];
  const ids = pickDiverseSimilar(candidates, { sourceVendorId: 'OWN', limit: 6 }).map((r) => r.id);
  assert.deepEqual(ids, [2, 5, 6, 8, 9, 10]);
});

test('a short rail is filled by other agencies second listings before its own', () => {
  const candidates = [row(1, 'OWN'), row(2, 'A'), row(3, 'A'), row(4, 'OWN'), row(5, 'B')];
  const ids = pickDiverseSimilar(candidates, { sourceVendorId: 'OWN', limit: 6 }).map((r) => r.id);
  assert.deepEqual(ids, [2, 5, 3, 1, 4]);
});

test('agents of one agency count as one agency; no vendor falls back to the agent', () => {
  const candidates = [
    { id: 1, agent_id: 125, similar_vendor_id: 1024 },
    { id: 2, agent_id: 107, similar_vendor_id: 1024 },
    { id: 3, agent_id: 50, similar_vendor_id: null },
    { id: 4, agent_id: 50, similar_vendor_id: null },
    { id: 5, agent_id: null, similar_vendor_id: null },
    { id: 6, agent_id: null, similar_vendor_id: null },
  ];
  const ids = pickDiverseSimilar(candidates, { limit: 4 }).map((r) => r.id);
  assert.deepEqual(ids, [1, 3, 5, 6]);
});

test('the source agent is recognised when the listing has no vendor', () => {
  const candidates = [{ id: 1, agent_id: 9, similar_vendor_id: null }, { id: 2, agent_id: 8, similar_vendor_id: null }];
  const ids = pickDiverseSimilar(candidates, { sourceAgentId: 9, limit: 1 }).map((r) => r.id);
  assert.deepEqual(ids, [2]);
});

test('nothing is added that the query did not return', () => {
  assert.deepEqual(pickDiverseSimilar([], { limit: 6 }), []);
  assert.deepEqual(pickDiverseSimilar(null), []);
});

test('getSimilarListings returns at most the asked limit, spread across agencies', async () => {
  reset();
  const src = { similar_source_vendor_id: 1, similar_source_agent_id: 11 };
  enqueue([
    { id: 1, agent_id: 11, similar_vendor_id: 1, ...src },
    { id: 2, agent_id: 11, similar_vendor_id: 1, ...src },
    { id: 3, agent_id: 22, similar_vendor_id: 2, ...src },
    { id: 4, agent_id: 33, similar_vendor_id: 3, ...src },
  ]);
  const out = await listings.getSimilarListings(653, 3);
  assert.deepEqual(out.map((r) => r.id), [3, 4, 1]);
  assert.match(calls[0].sql, /src\.vendor_id AS similar_source_vendor_id/);
});
