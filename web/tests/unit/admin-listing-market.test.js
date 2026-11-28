import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { calls, enqueue, reset, normalizeSql } from '../support/fakePool.js';
import {
  ADMIN_MARKET_ACTIONS,
  ADMIN_MARKET_WRITES,
  adminMarketState,
  adminSetMarketStatus,
  dateOnly,
} from '@/lib/adminListings';
import { STATUS_WRITES } from '@/lib/statusCheck';

/**
 * The team's Loué / Vendu / Plus disponible / Remettre sur le marché on any
 * approved listing (lib/adminListings.js adminSetMarketStatus,
 * app/admin/listings/[id]/actions.js adminSetMarketStatusAction). What
 * matters: the same columns and the same effect as an agent's own close or
 * withdrawal, a close never without a real date, never with an invented
 * price, and "Plus disponible" never counted as a transaction.
 */

const root = path.resolve(import.meta.dirname, '..', '..');
const read = (file) => readFileSync(path.join(root, file), 'utf8');
const NOW = new Date('2026-11-28T12:00:00Z');
const LIVE_RENT = { purpose: 'rent', approve_status: 1, status: 1, listing_status: 'active', sold_price: null, sold_at: null, archived_at: null, created_at: '2026-10-01T09:00:00Z' };

beforeEach(() => reset());

/** The SET clause of an UPDATE, normalised, placeholders unnumbered (the agent's have one more: $2 agent). */
function setClause(sql) {
  return normalizeSql(sql).replace(/^.*? SET (.*?) WHERE .*$/, '$1').replace(/\$\d+/g, '$');
}

test('every admin write is limited to approved listings and restates the state it applies to', () => {
  for (const [name, sql] of Object.entries(ADMIN_MARKET_WRITES)) {
    assert.match(normalizeSql(sql), /WHERE p\.id = \$1 AND p\.approve_status = 1/, name);
    assert.doesNotMatch(setClause(sql), /approve_status/, `${name} never touches moderation`);
    assert.doesNotMatch(normalizeSql(sql), /agent_id/, `${name} has no agent scope: an admin reaches any listing`);
  }
  assert.match(normalizeSql(ADMIN_MARKET_WRITES.close), /AND p\.purpose = \$5 AND COALESCE\(p\.listing_status, 'active'\) IN \('active', 'under_offer'\)/);
  assert.match(normalizeSql(ADMIN_MARKET_WRITES.unavailable), /AND p\.status = 1 AND COALESCE\(p\.listing_status, 'active'\) IN \('active', 'under_offer'\)/);
  assert.match(normalizeSql(ADMIN_MARKET_WRITES.reopen_closed), /AND p\.listing_status = 'closed'/);
  assert.match(normalizeSql(ADMIN_MARKET_WRITES.reopen_hidden), /AND p\.status = 0 AND COALESCE\(p\.listing_status, 'active'\) IN \('active', 'under_offer'\)/);
});

test('an admin close writes exactly what an agent close writes, so search and analytics cannot tell them apart', () => {
  assert.equal(setClause(ADMIN_MARKET_WRITES.close), setClause(STATUS_WRITES.closed));
  assert.match(setClause(ADMIN_MARKET_WRITES.close), /listing_status = 'closed'.*status = 0, archived_at = NOW\(\)/);
  // "Plus disponible" is the agent's "Retiré": hidden, never a transaction.
  assert.equal(setClause(ADMIN_MARKET_WRITES.unavailable), setClause(STATUS_WRITES.withdrawn));
  assert.doesNotMatch(setClause(ADMIN_MARKET_WRITES.unavailable), /listing_status|sold_/);
});

test('Loué on a rent listing: closed with the date, no invented price, out of public search', async () => {
  enqueue([LIVE_RENT]);
  enqueue([{ id: 310 }]);
  const result = await adminSetMarketStatus(310, { action: 'closed', soldAt: '2026-11-20', soldPrice: '', now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'let');
  assert.deepEqual(result.before, { listing_status: 'active', status: 1, sold_price: null, sold_at: null });
  assert.equal(calls[1].text, ADMIN_MARKET_WRITES.close);
  assert.deepEqual(calls[1].values, [310, null, '2026-11-20', null, 'rent'], 'no price → sold_price and price_source stay NULL');
});

test('Vendu on a sale listing with a price records it as an admin figure', async () => {
  enqueue([{ ...LIVE_RENT, purpose: 'sale', listing_status: 'under_offer' }]);
  enqueue([{ id: 311 }]);
  const result = await adminSetMarketStatus(311, { action: 'closed', soldAt: '2026-11-27', soldPrice: '85 000', now: NOW });
  assert.equal(result.state, 'sold');
  assert.deepEqual(calls[1].values, [311, 85000, '2026-11-27', 'ADMIN_DASHBOARD', 'sale']);
});

test('a close is refused without a real date, without a purpose, off approved listings, or twice', async () => {
  for (const soldAt of ['', '2026-12-05', '2026-09-30', '28/11/2026', '2026-02-30']) {
    reset();
    enqueue([LIVE_RENT]);
    const result = await adminSetMarketStatus(310, { action: 'closed', soldAt, now: NOW });
    assert.deepEqual(result, { ok: false, reason: 'bad_date' }, soldAt);
    assert.equal(calls.length, 1, `${soldAt}: nothing written`);
  }
  const cases = [
    [{ ...LIVE_RENT, purpose: null }, 'no_purpose'],
    [{ ...LIVE_RENT, approve_status: 0 }, 'not_approved'],
    [{ ...LIVE_RENT, approve_status: 2 }, 'not_approved'],
    [{ ...LIVE_RENT, listing_status: 'closed', status: 0 }, 'already_closed'],
  ];
  for (const [row, reason] of cases) {
    reset();
    enqueue([row]);
    assert.deepEqual(await adminSetMarketStatus(310, { action: 'closed', soldAt: '2026-11-20', now: NOW }), { ok: false, reason });
    assert.equal(calls.length, 1);
  }
  reset();
  enqueue([]);
  assert.deepEqual(await adminSetMarketStatus(999, { action: 'closed', soldAt: '2026-11-20', now: NOW }), { ok: false, reason: 'not_found' });
  assert.deepEqual(await adminSetMarketStatus(310, { action: 'rented' }), { ok: false, reason: 'bad_action' });
});

test('a listing already archived by its agent can still be marked let (the team learnt it later)', async () => {
  enqueue([{ ...LIVE_RENT, status: 0, archived_at: '2026-11-01T00:00:00Z' }]);
  enqueue([{ id: 312 }]);
  const result = await adminSetMarketStatus(312, { action: 'closed', soldAt: '2026-11-02', now: NOW });
  assert.equal(result.ok, true);
});

test('a stale screen updates nothing and says so', async () => {
  enqueue([LIVE_RENT]);
  enqueue([]);
  assert.deepEqual(await adminSetMarketStatus(310, { action: 'unavailable', now: NOW }), { ok: false, reason: 'stale' });
});

test('Plus disponible hides a live listing; an offline or closed one is refused', async () => {
  enqueue([LIVE_RENT]);
  enqueue([{ id: 310 }]);
  assert.equal((await adminSetMarketStatus(310, { action: 'unavailable' })).state, 'off_market');
  assert.equal(calls[1].text, ADMIN_MARKET_WRITES.unavailable);
  assert.deepEqual(calls[1].values, [310]);

  reset();
  enqueue([{ ...LIVE_RENT, status: 0 }]);
  assert.deepEqual(await adminSetMarketStatus(310, { action: 'unavailable' }), { ok: false, reason: 'already_off_market' });
  reset();
  enqueue([{ ...LIVE_RENT, listing_status: 'closed', status: 0 }]);
  assert.deepEqual(await adminSetMarketStatus(310, { action: 'unavailable' }), { ok: false, reason: 'already_closed' });
});

test('Remettre sur le marché: a close is cleared and put back online; a hidden listing comes back as it was', async () => {
  enqueue([{ ...LIVE_RENT, listing_status: 'closed', status: 0, sold_price: '900', sold_at: new Date(2026, 10, 20) }]);
  enqueue([{ id: 310 }]);
  const reopened = await adminSetMarketStatus(310, { action: 'back_on_market' });
  assert.equal(reopened.state, 'on_market');
  assert.deepEqual(reopened.before, { listing_status: 'closed', status: 0, sold_price: 900, sold_at: '2026-11-20' }, 'the audit keeps what was cleared');
  assert.equal(calls[1].text, ADMIN_MARKET_WRITES.reopen_closed);
  assert.match(setClause(ADMIN_MARKET_WRITES.reopen_closed), /listing_status = 'active', sold_price = NULL, sold_at = NULL, price_source = NULL, status = 1, archived_at = NULL/);
  assert.equal(calls.length, 2);

  reset();
  enqueue([{ ...LIVE_RENT, status: 0, listing_status: null }]);
  enqueue([{ id: 313 }]);
  assert.equal((await adminSetMarketStatus(313, { action: 'back_on_market' })).ok, true);
  assert.equal(calls[1].text, ADMIN_MARKET_WRITES.reopen_hidden);
  assert.doesNotMatch(setClause(ADMIN_MARKET_WRITES.reopen_hidden), /listing_status/);
  assert.match(calls[2].sql, /SET auto_paused_at = NULL WHERE id = \$1/, 'an auto-paused listing is reactivated the way statusCheck does it');

  reset();
  enqueue([LIVE_RENT]);
  assert.deepEqual(await adminSetMarketStatus(310, { action: 'back_on_market' }), { ok: false, reason: 'already_on_market' });
});

test('the market state shown to the team follows the three axes', () => {
  assert.equal(adminMarketState(LIVE_RENT), 'on_market');
  assert.equal(adminMarketState({ ...LIVE_RENT, listing_status: null }), 'on_market', 'NULL listing_status is a legacy active row');
  assert.equal(adminMarketState({ ...LIVE_RENT, listing_status: 'under_offer' }), 'under_offer');
  assert.equal(adminMarketState({ ...LIVE_RENT, status: 0 }), 'off_market');
  assert.equal(adminMarketState({ ...LIVE_RENT, status: 0, listing_status: 'closed' }), 'let');
  assert.equal(adminMarketState({ ...LIVE_RENT, purpose: 'sale', status: 0, listing_status: 'closed' }), 'sold');
  assert.equal(adminMarketState({ ...LIVE_RENT, purpose: null, listing_status: 'closed' }), 'closed');
  assert.deepEqual(ADMIN_MARKET_ACTIONS, ['closed', 'unavailable', 'back_on_market']);
});

test('a Postgres date reads back as the stored day, whatever the server timezone', () => {
  assert.equal(dateOnly(new Date(2026, 10, 20)), '2026-11-20');
  assert.equal(dateOnly('2026-11-20'), '2026-11-20');
  assert.equal(dateOnly(null), null);
  assert.equal(dateOnly('Sat Nov 28'), null);
});

test('the actions are gated on listings.edit, audited per listing, and message nobody', () => {
  const source = read('app/admin/listings/[id]/actions.js');
  const body = source.slice(source.indexOf('export async function adminSetMarketStatusAction'));
  const fn = body.slice(0, body.indexOf('\n}\n'));
  assert.match(fn, /requireAdmin\('listings\.edit'\)/);
  assert.match(fn, /recordAudit\(session, \{\s*action: MARKET_AUDIT_ACTION\[result\.state\]/);
  assert.match(fn, /before: result\.before/);
  assert.doesNotMatch(fn, /notify|chakra|sendWhatsApp|engineFetch/i);
  assert.match(source, /let: 'listing\.market\.let'[\s\S]*sold: 'listing\.market\.sold'[\s\S]*off_market: 'listing\.market\.unavailable'[\s\S]*on_market: 'listing\.market\.back_on_market'/);
  // A selection never carries one price onto many listings.
  assert.match(fn, /soldPrice: single \? soldPrice : null/);
});

test('the metadata editor no longer opens or closes a deal behind the market panel', () => {
  const source = read('app/admin/listings/[id]/actions.js');
  assert.match(source, /wasClosed !== \(listingStatus === 'closed'\)[\s\S]*admin\.listingMarket\.errors\.useMarketPanel/);
  assert.match(source, /if \(!soldAt\) return \{ ok: false, error: t\('errors\.transactionDateRequired'\) \}/);
  const editor = read('app/admin/listings/[id]/AdminListingEditor.js');
  assert.doesNotMatch(editor, /<option value="closed">/, 'closing is not offered in the select');
});

test('the queue offers the actions on the approved and suspended tabs, behind listings.edit', () => {
  const table = read('app/admin/listings/ModerationTable.js');
  assert.match(table, /const marketTab = canEditMarket && \(status === 'approved' \|\| status === 'suspended'\)/);
  assert.match(table, /market\.run\(\[\.\.\.selected\], 'unavailable'\)/);
  assert.match(table, /market\.run\(\[\.\.\.selected\], 'back_on_market'\)/);
  assert.match(read('app/admin/listings/page.js'), /canEditMarket=\{can\(session\?\.role, 'listings\.edit'\)\}/);
  assert.match(read('app/admin/listings/[id]/page.js'), /can\(session\?\.role, 'listings\.edit'\) && Number\(listing\.approve_status\) === 1 \? \(\s*<ListingMarketPanel/);
  // The close date starts empty: today would be a guess about when it was let.
  const dialog = read('app/admin/listings/MarketActions.js');
  assert.match(dialog, /type="date" required max=\{today\} value=\{soldAt\}/);
  assert.doesNotMatch(dialog, /useState\(today\)|setSoldAt\(today\)/);
});

test('FR and EN carry every market key the console renders', () => {
  const fr = JSON.parse(read('lib/i18n/fr.json')).admin.listingMarket;
  const en = JSON.parse(read('lib/i18n/en.json')).admin.listingMarket;
  const keys = (obj, prefix = '') => Object.entries(obj).flatMap(([k, v]) => (typeof v === 'object' ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
  assert.deepEqual(keys(fr).sort(), keys(en).sort());
  const used = new Set();
  for (const file of ['app/admin/listings/MarketActions.js', 'app/admin/listings/[id]/ListingMarketPanel.js', 'app/admin/listings/[id]/actions.js', 'app/admin/listings/ModerationTable.js', 'app/admin/listings/ModerationCells.js']) {
    for (const match of read(file).matchAll(/'admin\.listingMarket\.([A-Za-z.]+)'/g)) used.add(match[1]);
  }
  assert.ok(used.size > 20);
  for (const key of used) assert.ok(keys(fr).includes(key), `missing admin.listingMarket.${key}`);
  assert.equal(fr.markUnavailable, 'Plus disponible');
  assert.equal(fr.state.let, 'Loué');
  assert.equal(fr.state.sold, 'Vendu');
});
