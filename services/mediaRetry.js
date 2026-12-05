/**
 * services/mediaRetry.js
 *
 * Inbound photos that Chakra refuses for a moment (2026-11-26).
 *
 * 2026-11-25: three agent bursts (listings #1683, #1684, #1689) lost 12 of
 * their photos to "Chakra downloadMedia … failed (404): Not Found" — every
 * one of them downloaded fine the next day. The 404 is transient (Chakra not
 * ready yet, or refusing a burst of 20–40 parallel requests), but the webhook
 * tried each photo once and published without it.
 *
 * Three layers:
 *  1. downloadPhoto retries a transient failure (404, 408, 429, 5xx, network)
 *     a few seconds later, inside the request.
 *  2. mapLimit keeps a burst to a few downloads at a time instead of all.
 *  3. A photo still missing is recorded in `media_retry` (SQLite); the
 *     `media-retry` job tries again every 10 minutes for 48 hours and adds
 *     what arrives to the listing the burst became (re-synced when published).
 *
 * The direct-URL route (Chakra's attachment proxy keyed on the webhook URL's
 * `mid`) is skipped unless MEDIA_DIRECT_URL=on: it answered 404 to all 362
 * attempts of 2026-11-25 → 26 and never once delivered a photo, so it only
 * doubled the requests. MEDIA_RETRY=off stops the job.
 */

const { db } = require('./db');

/** Waits before each retry of a transient failure, inside the request. */
const RETRY_DELAYS_MS = [2000, 5000];
/** Downloads of one burst running at once. */
const DOWNLOAD_CONCURRENCY = 4;
/** How long the job keeps trying a missing photo. */
const MAX_AGE_HOURS = 48;

db.exec(`
  CREATE TABLE IF NOT EXISTS media_retry (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    wamid       TEXT NOT NULL,
    media_id    TEXT NOT NULL,
    mime_type   TEXT,
    block       INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    done_at     TEXT,
    outcome     TEXT,
    listing_id  INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_media_retry_media ON media_retry (media_id);
  CREATE INDEX IF NOT EXISTS idx_media_retry_open ON media_retry (done_at);
`);

function directUrlEnabled() {
  return String(process.env.MEDIA_DIRECT_URL || '').trim().toLowerCase() === 'on';
}

function retryJobEnabled() {
  return String(process.env.MEDIA_RETRY || '').trim().toLowerCase() !== 'off';
}

/** A failure worth trying again later: Chakra's 404/408/429/5xx, or no answer. */
function isTransient(err) {
  const message = String(err?.message || '');
  const status = message.match(/failed \((\d{3})/);
  if (status) {
    const code = Number(status[1]);
    return code === 404 || code === 408 || code === 429 || code >= 500;
  }
  // No HTTP status: timeout, reset, DNS — the network, not the media.
  return /timeout|ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|network/i.test(message);
}

/** MEDIA_RETRY_DELAYS_MS ("2000,5000") overrides the waits, read at call time. */
function retryDelays() {
  const raw = String(process.env.MEDIA_RETRY_DELAYS_MS || '').trim();
  if (!raw) return RETRY_DELAYS_MS;
  const parsed = raw.split(',').map((n) => Number.parseInt(n, 10)).filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.slice(0, 5);
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Runs `fn` over `items` with at most `limit` running at once; results in
 * input order.
 */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Downloads one photo ref: the media id, retried on a transient failure.
 *
 * @param {{id?: string, url?: string, mimeType?: string}} ref
 * @param {object} [options]
 * @param {object} [options.chakra]   injected in tests
 * @param {number[]} [options.delays] waits before each retry
 * @returns {Promise<{image: object|null, error: Error|null, transient: boolean}>}
 */
async function downloadPhoto(ref, { chakra = require('./chakra'), delays = retryDelays(), label = '' } = {}) {
  if (ref.url && directUrlEnabled()) {
    try {
      return { image: await chakra.downloadMediaByUrl(ref.url, ref.mimeType), error: null, transient: false };
    } catch (err) {
      console.warn(`[chakra] ${label}: direct media URL failed (${err.message})${ref.id ? ' — retrying via media id' : ''}`);
    }
  }
  if (!ref.id) {
    return { image: null, error: new Error('no media id'), transient: false };
  }
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleep(delays[attempt - 1]);
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const image = await chakra.downloadMedia(ref.id);
      if (attempt > 0) console.log(`[chakra] media ${ref.id} for ${label} downloaded on try ${attempt + 1}`);
      return { image, error: null, transient: false };
    } catch (err) {
      lastError = err;
      if (!isTransient(err)) break;
    }
  }
  return { image: null, error: lastError, transient: isTransient(lastError) };
}

/**
 * Records photos the request could not get, for the job to try again.
 * A media id already recorded is left as it is.
 */
function recordMissing(wamid, refs) {
  if (!wamid || !refs?.length) return 0;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO media_retry (wamid, media_id, mime_type, block, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  let recorded = 0;
  for (const ref of refs) {
    if (!ref?.id) continue;
    recorded += insert.run(String(wamid), String(ref.id), ref.mimeType || null, ref.block ?? 0, now).changes;
  }
  if (recorded) console.log(`[media-retry] ${wamid}: ${recorded} photo(s) recorded to try again later`);
  return recorded;
}

function closeRow(id, outcome, listingId = null, error = null) {
  db.prepare(
    'UPDATE media_retry SET done_at = ?, outcome = ?, listing_id = ?, last_error = COALESCE(?, last_error) WHERE id = ?',
  ).run(new Date().toISOString(), outcome, listingId, error, id);
}

/**
 * One pass of the `media-retry` job: each open photo is downloaded again
 * (no in-request delays — the next pass is the delay) and added to the
 * listing its burst became. A photo whose burst never became a listing
 * (a chat, a refused draft) waits until it is 48 hours old, then is dropped.
 *
 * @returns {Promise<{tried: number, added: number, gaveUp: number}>}
 */
async function retryMissingMedia({ chakra = require('./chakra'), now = new Date() } = {}) {
  const dbService = require('./db');
  const { persistImages } = require('./mediaStorage');
  const cutoff = new Date(now.getTime() - MAX_AGE_HOURS * 3600e3).toISOString();
  const rows = db.prepare('SELECT * FROM media_retry WHERE done_at IS NULL ORDER BY id LIMIT 100').all();
  const result = { tried: 0, added: 0, gaveUp: 0 };
  const touched = new Map();

  for (const row of rows) {
    const listing = dbService.findByWamid(row.wamid);
    const expired = row.created_at < cutoff;
    if (!listing) {
      if (expired) {
        closeRow(row.id, 'no_listing');
        result.gaveUp += 1;
      }
      continue;
    }
    result.tried += 1;
    // eslint-disable-next-line no-await-in-loop
    const { image, error } = await downloadPhoto({ id: row.media_id, mimeType: row.mime_type }, { chakra, delays: [], label: row.wamid });
    if (!image) {
      db.prepare('UPDATE media_retry SET attempts = attempts + 1, last_error = ? WHERE id = ?')
        .run(String(error?.message || 'failed').slice(0, 300), row.id);
      if (expired) {
        closeRow(row.id, 'gave_up', listing.id);
        result.gaveUp += 1;
        console.warn(`[media-retry] media ${row.media_id} for listing #${listing.id}: given up after ${MAX_AGE_HOURS} h (${error?.message})`);
      }
      continue;
    }
    // Its own file name: the burst's files are <wamid>-<i>, and index 0 here
    // would overwrite the burst's first photo.
    const [photoPath] = persistImages([image], `${row.wamid}_late_${row.media_id}`);
    dbService.applyListingCorrection(listing.id, null, null, [], [photoPath]);
    closeRow(row.id, 'added', listing.id);
    result.added += 1;
    touched.set(listing.id, (touched.get(listing.id) || 0) + 1);
  }

  for (const [listingId, count] of touched) {
    const row = dbService.getListing(listingId);
    console.log(`[media-retry] listing #${listingId}: ${count} late photo(s) added (${row?.status})`);
    if (row?.status === 'published') dbService.resyncListing(listingId);
  }
  return result;
}

module.exports = {
  RETRY_DELAYS_MS,
  DOWNLOAD_CONCURRENCY,
  MAX_AGE_HOURS,
  directUrlEnabled,
  retryJobEnabled,
  isTransient,
  mapLimit,
  downloadPhoto,
  recordMissing,
  retryMissingMedia,
};
