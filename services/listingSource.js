'use strict';

/**
 * What the agent actually sent for a published listing: the inbound WhatsApp
 * messages around the draft's creation, and the text the model read. Read by
 * the admin's review mode (web /admin/listings/review), which shows it beside
 * what we extracted, so a wrong reading (or a customer's enquiry taken for a
 * listing, 2026-11-10: #806, #811) is visible at a glance.
 *
 * Read-only. A listing created on the web form has no SQLite row: it gets
 * `{ channel: 'web' }` and the admin shows the description instead.
 */

const db = require('./db');

/** Inbound messages this long before and after the draft was created belong to it. */
const WINDOW_BEFORE_MS = 15 * 60 * 1000;
const WINDOW_AFTER_MS = 30 * 60 * 1000;
const MAX_MESSAGES = 12;
const MAX_IDS = 100;
const MAX_BODY = 2000;

/**
 * Taps on our own buttons ("❌ Aucun appel", "Je m'en occupe") answer an alert;
 * they are not what the agent wrote about the property (2026-11-10: #813's
 * first line was a check-in tap sent eight minutes before the listing).
 */
const NOT_LISTING_KINDS = new Set(['button', 'interactive']);

/** SQLite's "2026-11-10 10:06:08" (UTC) and ISO strings alike. */
function toMs(value) {
  if (!value) return NaN;
  const text = String(value);
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text.replace(' ', 'T') : `${text.replace(' ', 'T')}Z`);
}

function parseIds(raw) {
  const ids = [];
  for (const part of String(raw || '').split(',')) {
    const id = Number.parseInt(part, 10);
    if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    if (ids.length >= MAX_IDS) break;
  }
  return ids;
}

/** The listing's own inbound messages, by the wamids it was built from (2026-11-30). */
function ownMessages(listing, handle) {
  let wamids = [];
  try {
    wamids = JSON.parse(listing.group_wamids || '[]');
  } catch { /* none */ }
  if (!Array.isArray(wamids)) wamids = [];
  if (listing.wamid && !wamids.includes(listing.wamid)) wamids.unshift(listing.wamid);
  wamids = wamids.filter((w) => typeof w === 'string' && w).slice(0, 60);
  if (!wamids.length) return [];
  return handle
    .prepare(
      `SELECT kind, body, media_count, created_at FROM whatsapp_message_log
       WHERE direction = 'in' AND wamid IN (${wamids.map(() => '?').join(',')}) ORDER BY id`,
    )
    .all(...wamids)
    .filter((row) => !NOT_LISTING_KINDS.has(row.kind));
}

function sourceFor(propertyId, handle = db.db) {
  const listing = handle
    .prepare(
      `SELECT id, wa_id, raw_text, created_at, wamid, group_wamids FROM listings
       WHERE remote_property_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(propertyId);
  if (!listing) return { propertyId, channel: 'web', rawText: null, messages: [] };

  // The messages the listing was built from, when it recorded them: a busy
  // agent sends several listings within minutes, and a time window showed
  // another listing's text beside this one's reading (2026-11-30, site #1669
  // shown with "400$… ITAGA ET VILLAGE"). The window stays for older rows.
  const own = ownMessages(listing, handle);
  if (own.length) {
    return {
      propertyId,
      channel: 'whatsapp',
      rawText: listing.raw_text ? String(listing.raw_text).slice(0, MAX_BODY) : null,
      messages: own.slice(0, MAX_MESSAGES * 2).map((row) => ({
        at: new Date(toMs(row.created_at)).toISOString(),
        kind: row.kind,
        body: row.body ? String(row.body).slice(0, MAX_BODY) : null,
        mediaCount: row.media_count == null ? null : Number(row.media_count),
      })),
    };
  }

  const created = toMs(listing.created_at);
  let messages = [];
  if (Number.isFinite(created) && listing.wa_id) {
    const rows = handle
      .prepare(
        `SELECT kind, body, media_count, created_at FROM whatsapp_message_log
         WHERE wa_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 200`,
      )
      .all(listing.wa_id);
    messages = rows
      .filter((row) => {
        if (NOT_LISTING_KINDS.has(row.kind)) return false;
        const at = toMs(row.created_at);
        return Number.isFinite(at) && at >= created - WINDOW_BEFORE_MS && at <= created + WINDOW_AFTER_MS;
      })
      .reverse()
      .slice(0, MAX_MESSAGES)
      .map((row) => ({
        at: new Date(toMs(row.created_at)).toISOString(),
        kind: row.kind,
        body: row.body ? String(row.body).slice(0, MAX_BODY) : null,
        mediaCount: row.media_count == null ? null : Number(row.media_count),
      }));
  }
  return {
    propertyId,
    channel: 'whatsapp',
    rawText: listing.raw_text ? String(listing.raw_text).slice(0, MAX_BODY) : null,
    messages,
  };
}

/** `{ [propertyId]: source }` for up to MAX_IDS ids; never throws per id. */
function getListingSources(ids, handle = db.db) {
  const out = {};
  for (const id of ids) {
    try {
      out[id] = sourceFor(id, handle);
    } catch (err) {
      console.warn(`[listing-source] #${id}: ${err.message}`);
      out[id] = { propertyId: id, channel: 'unknown', rawText: null, messages: [] };
    }
  }
  return out;
}

module.exports = { parseIds, getListingSources, toMs, WINDOW_BEFORE_MS, WINDOW_AFTER_MS, MAX_IDS };
