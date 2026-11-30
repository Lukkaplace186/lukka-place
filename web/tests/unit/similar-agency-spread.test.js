import test from 'node:test';
import assert from 'node:assert/strict';
import * as listings from '@/lib/listings';
import { calls, enqueue, reset } from '../support/fakePool.js';
import { readFileSync } from 'node:fs';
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

// --- « Votre message est parti ? » → other agencies --------------------------

import { otherAgencyCard, otherAgencyListings } from '@/lib/similarSearch';
import { WA_SHEET_STEPS, sanitizeWaSheetEvent } from '@/lib/waSheetRules';

test('other agencies: never the listing’s own agency, one card per agency, three at most', () => {
  const src = { similar_source_vendor_id: 'OWN', similar_source_agent_id: 1 };
  const rows = [
    { id: 1, agent_id: 1, similar_vendor_id: 'OWN', ...src },
    { id: 2, agent_id: 2, similar_vendor_id: 'A', ...src },
    { id: 3, agent_id: 3, similar_vendor_id: 'A', ...src },
    { id: 4, agent_id: 4, similar_vendor_id: 'B', ...src },
    { id: 5, agent_id: 5, similar_vendor_id: 'C', ...src },
    { id: 6, agent_id: 6, similar_vendor_id: 'D', ...src },
  ];
  assert.deepEqual(otherAgencyListings(rows).map((r) => r.id), [2, 4, 5]);
  const onlyOwn = [{ id: 1, agent_id: 1, similar_vendor_id: 'OWN', ...src }];
  assert.deepEqual(otherAgencyListings(onlyOwn), [], 'nothing rather than the same agency');
  assert.deepEqual(otherAgencyListings(null), []);
});

test('the suggestion card names an agency only when we route to it', () => {
  const base = { id: 9, title: 'Studio', price: 250, purpose: 'rent', gallery: ['a.jpg', 'b.jpg'], agency_name: 'X immo' };
  assert.equal(otherAgencyCard({ ...base, agent_phone: '243000000001' }).agency_name, 'X immo');
  assert.equal(otherAgencyCard(base).agency_name, null);
  assert.deepEqual(otherAgencyCard(base).gallery, ['a.jpg']);
  assert.equal(otherAgencyCard(base).agent_phone, undefined, 'no phone leaves the server');
});

test('the other-agencies route reads through getSimilarListings (public gate) and fails quiet', () => {
  const route = readFileSync(new URL('../../app/api/listings/[id]/other-agencies/route.js', import.meta.url), 'utf8');
  assert.match(route, /getSimilarListings\(id, 30\)/);
  assert.match(route, /otherAgencyListings\(rows, SHOWN\)\.map\(otherAgencyCard\)/);
  assert.match(route, /catch \(err\)[\s\S]*listings: \[\]/);
});

test('the return card logs when it shows other agencies and when one is opened', () => {
  assert.ok(WA_SHEET_STEPS.includes('others_shown') && WA_SHEET_STEPS.includes('others_open'));
  assert.equal(sanitizeWaSheetEvent({ step: 'others_open', listingId: 5 }).step, 'others_open');
  const sheet = readFileSync(new URL('../../components/WhatsAppIntentSheet.js', import.meta.url), 'utf8');
  assert.match(sheet, /other-agencies/);
  assert.match(sheet, /stage: 'others'/);
});

// --- relaxed results offer the request ---------------------------------------

test('a search with no exact match offers the request form, prefilled', () => {
  const header = readFileSync(new URL('../../components/ResultsHeader.js', import.meta.url), 'utf8');
  assert.match(header, /requestHref && \(notes\.length > 0 \|\| locationRelaxed\)/);
  const page = readFileSync(new URL('../../app/(site)/listings/(search)/(results)/page.js', import.meta.url), 'utf8');
  assert.match(page, /requestHref=\{feedRequestHref\(params\)\}/);
});

// --- tie rotation in the default order ---------------------------------------

test('5-day windows, then quality, then fewer recent contacts, then the exact time', () => {
  const order = listings.orderByFor({});
  const at = (needle) => order.indexOf(needle);
  const windowAt = at(`${listings.ACTIVITY_WINDOW_SQL} ASC`);
  const quality = at(`${listings.QUALITY_SCORE_SQL} DESC`);
  const contacts = at(`${listings.RECENT_CONTACTS_SQL} ASC`);
  const exact = order.lastIndexOf(`${listings.LAST_ACTIVITY_SQL} DESC`);
  assert.ok(at('noimage') < windowAt && windowAt < quality && quality < contacts && contacts < exact, order);
  assert.match(listings.ACTIVITY_WINDOW_SQL, /\/ 5\)$/);
  assert.match(listings.RECENT_CONTACTS_SQL, /wc\.created_at < CURRENT_DATE/, 'whole days only: fixed while scrolling');
  assert.match(listings.RECENT_CONTACTS_SQL, /COALESCE\(wc\.viewer_kind, 'visitor'\) = 'visitor'/);
  assert.ok(order.endsWith('p.id DESC'));
});

test('the quality score counts only what the listing states', () => {
  const q = listings.QUALITY_SCORE_SQL;
  for (const part of [/LEAST\(\(SELECT COUNT\(\*\) FROM property_slider_images/, /p\.price > 0/, /p\.quartier/, /p\.deposit_months IS NOT NULL/, /p\.beds IS NOT NULL/, /LENGTH\(COALESCE\(pc\.description/]) {
    assert.match(q, part);
  }
});

test('a quartier the search widened away from leads, safely quoted; not otherwise', () => {
  assert.match(listings.orderByFor({ quartier: 'Righini', radius: 'commune' }), /^\(CASE WHEN p\.quartier = 'Righini' THEN 0 ELSE 1 END\) ASC, /);
  assert.match(listings.orderByFor({ quartier: "Q'x", radius: 'citywide' }), /p\.quartier = 'Q''x'/);
  assert.match(listings.orderByFor({ quartier: 'Righini', radius: '3' }), /p\.quartier = 'Righini'/);
  assert.doesNotMatch(listings.orderByFor({ quartier: 'Righini' }), /p\.quartier =/, 'an exact quartier search already filters');
  assert.doesNotMatch(listings.orderByFor({ quartier: 'Righini', radius: 'commune', sort: 'price_asc' }), /p\.quartier =/);
  const both = listings.orderByFor({ quartier: 'Righini', radius: 'commune', bedsMin: '2' });
  assert.ok(both.indexOf('p.beds = 2') < both.indexOf('p.quartier ='), 'rooms first, then the quartier');
});
