import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listingUpdatedAt, formatUpdated, formatFreshness } from '@/lib/listingView';
import {
  CONTENT_FINGERPRINT_SQL, readOwnListingFingerprint, stampOwnListingIfChanged,
} from '@/lib/agentEdits';
import { createTranslator } from '@/lib/i18n/translate';
import fr from '@/lib/i18n/fr.json' with { type: 'json' };
import en from '@/lib/i18n/en.json' with { type: 'json' };

// "Publiée le … · Mise à jour le …" on the listing page, and the agent-only
// stamp behind it (owner request 2026-12-11; web/CLAUDE.md, "Mise à jour le …").

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');
const tFr = createTranslator({ locale: 'fr', messages: fr });
const tEn = createTranslator({ locale: 'en', messages: en, fallbackMessages: fr });
const DAY = 86400000;

test('no agent update and no confirmation: no "Mise à jour" at all', () => {
  assert.equal(listingUpdatedAt({ created_at: '2026-12-01T10:00:00Z' }), null);
  // updated_at moves with moderation, geocoding, backfills — never read.
  assert.equal(listingUpdatedAt({ created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-10T10:00:00Z' }), null);
});

test('the later of the agent edit and the availability confirmation wins', () => {
  const listing = {
    created_at: '2026-12-01T10:00:00Z',
    last_agent_updated_at: '2026-12-05T09:00:00Z',
    availability_confirmed_at: '2026-12-08T09:00:00Z',
  };
  assert.equal(listingUpdatedAt(listing).toISOString(), '2026-12-08T09:00:00.000Z');
  assert.equal(
    listingUpdatedAt({ ...listing, last_agent_updated_at: '2026-12-09T09:00:00Z' }).toISOString(),
    '2026-12-09T09:00:00.000Z',
  );
  assert.equal(
    listingUpdatedAt({ created_at: '2026-12-01T10:00:00Z', last_agent_updated_at: 'not a date', availability_confirmed_at: null }),
    null,
  );
});

test('an update on the publication\'s own Kinshasa day says nothing new', () => {
  // 22:30 UTC on the 1st is already the 2nd in Kinshasa (UTC+1).
  assert.equal(listingUpdatedAt({ created_at: '2026-12-01T08:00:00Z', last_agent_updated_at: '2026-12-01T20:00:00Z' }), null);
  assert.ok(listingUpdatedAt({ created_at: '2026-12-01T08:00:00Z', last_agent_updated_at: '2026-12-01T23:30:00Z' }));
});

test('"Mise à jour" reads today / yesterday / a date, in both languages', () => {
  const now = Date.now();
  assert.equal(formatUpdated(new Date(now), tFr), "Mise à jour aujourd'hui");
  assert.equal(formatUpdated(new Date(now - DAY), tFr), 'Mise à jour hier');
  assert.match(formatUpdated(new Date(now - 10 * DAY), tFr), /^Mise à jour le \d{1,2} \S+ \d{4}$/);
  assert.equal(formatUpdated(new Date(now), tEn), 'Updated today');
  assert.match(formatUpdated(new Date(now - 10 * DAY), tEn), /^Updated on /);
  assert.equal(formatUpdated(null, tFr), null);
  // The published half is the card's own wording.
  assert.match(formatFreshness(new Date(now - 10 * DAY).toISOString(), tFr), /^Publiée le /);
});

function recordingPool(answer) {
  const calls = [];
  return {
    calls,
    async query(text, values) {
      calls.push({ sql: String(text).replace(/\s+/g, ' ').trim(), values });
      return answer(calls.length, text, values);
    },
  };
}

test('the fingerprint reads what the customer sees, never the whole row or updated_at', () => {
  const sql = CONTENT_FINGERPRINT_SQL;
  assert.doesNotMatch(sql, /to_jsonb\(p\)/);
  assert.doesNotMatch(sql, /updated_at|embedding|view|moderated|approve_status/i);
  for (const part of ['COALESCE(p.price_original, p.price)', 'p.deposit_months', 'p.advance_months', 'p.commission_months',
    'property_slider_images', 'property_contents', 'property_amenities', 'p.videos', 'p.utilities', 'p.has_generator']) {
    assert.ok(sql.includes(part), `fingerprint covers ${part}`);
  }
});

test('the stamp is scoped to the agent and compares the fingerprint in SQL', async () => {
  const pool = recordingPool((n) => (n === 1 ? { rows: [{ fingerprint: 'abc' }] } : { rows: [], rowCount: 1 }));
  const before = await readOwnListingFingerprint(7, 42, { pool });
  assert.equal(before, 'abc');
  assert.match(pool.calls[0].sql, /WHERE p\.id = \$1 AND p\.agent_id = \$2$/);
  assert.deepEqual(pool.calls[0].values, [42, 7]);

  assert.equal(await stampOwnListingIfChanged(7, 42, before, { pool }), true);
  assert.match(pool.calls[1].sql, /^WITH stamped AS \( UPDATE properties p SET last_agent_updated_at = NOW\(\) WHERE p\.id = \$1 AND p\.agent_id = \$3 AND md5\(/);
  assert.match(pool.calls[1].sql, /IS DISTINCT FROM \$2::text RETURNING p\.id, p\.agent_id \)/);
  // The edit log row rides in the same statement: one exists exactly when the date moved.
  assert.match(pool.calls[1].sql, /INSERT INTO listing_agent_edits \(property_id, agent_id, source\) SELECT id, agent_id, 'editor' FROM stamped$/);
  assert.deepEqual(pool.calls[1].values, [42, 'abc', 7]);
});

test('no "before" means no stamp, and a missing column never throws', async () => {
  const pool = recordingPool(() => { throw Object.assign(new Error('column "last_agent_updated_at" does not exist'), { code: '42703' }); });
  assert.equal(await stampOwnListingIfChanged(7, 42, null, { pool }), false);
  assert.equal(pool.calls.length, 0);
  assert.equal(await readOwnListingFingerprint(7, 42, { pool }), null);
  assert.equal(await stampOwnListingIfChanged(7, 42, 'abc', { pool }), false);
  assert.equal(await readOwnListingFingerprint('x', 42, { pool }), null);
});

test('the dashboard editor reads before its writes and stamps after the last one', () => {
  const src = read('app/compte/agent/actions.js');
  const start = src.indexOf('export async function updateListingAction');
  const body = src.slice(start, src.indexOf('\nexport ', start + 10));
  const readAt = body.indexOf('readOwnListingFingerprint(agentId, propertyId)');
  const writeAt = body.indexOf('await updateListing(');
  const galleryAt = body.indexOf('await setListingGallery(');
  const videosAt = body.indexOf('saveListingVideos(agentId, propertyId');
  const stampAt = body.indexOf('await stampOwnListingIfChanged(agentId, propertyId, contentBefore)');
  assert.ok(readAt > 0 && readAt < writeAt, 'fingerprint read before the first write');
  assert.ok(stampAt > galleryAt && stampAt > videosAt, 'stamp after photos and videos');
});

test('admin writes never stamp the agent date', () => {
  for (const rel of ['lib/adminListings.js', 'app/admin/listings/actions.js', 'app/admin/listings/[id]/actions.js']) {
    assert.doesNotMatch(read(rel), /last_agent_updated_at|agentEdits/, rel);
  }
});

test('the listing page shows the dates, and the extra read cannot 42703 it', () => {
  const page = read('app/(site)/listings/[id]/page.js');
  assert.match(page, /<ListingDatesLine listing=\{listing\} \/>/);
  const listings = read('lib/listings.js');
  assert.match(listings, /async function readLastAgentUpdatedAt\(pool, id\) \{\s*try \{/);
  assert.match(listings, /err\?\.code !== '42703'/);
  // Behind the public gate like every properties read (web/CLAUDE.md).
  assert.match(listings, /SELECT p\.last_agent_updated_at FROM properties p WHERE p\.id = \$1 AND \$\{APPROVED_FILTER\}/);
  assert.doesNotMatch(read('lib/listings.js').match(/const SELECT_FIELDS = `[\s\S]*?`;/)[0], /last_agent_updated_at/);
});
