/**
 * Which listings say « Disponibilité confirmée » because an agent's "pas dispo"
 * was misread? READ-ONLY: lists them for a person to review, changes nothing,
 * messages nobody.
 *
 * From 2026-11-20 until services/availabilityWording.js was deployed, any typed
 * reply to "Un client vous contacte" containing "disponible / dispo / libre /
 * c'est bon" stamped properties.availability_confirmed_at, "Pas dispo" and
 * "Ezali libre te" included.
 *
 *   1. SQLite: every inbound text that followed an alert to that number by less
 *      than 24 h, which the OLD reading called available and today's does not.
 *   2. Postgres: of those listings, the ones whose stamp was written right after
 *      the text. A later stamp means the listing was confirmed again since.
 *
 *   node scripts/recheck-availability-stamps.js --db <copy.db>
 *        [--since 2026-11-20] [--window 120] [--sqlite-only]
 *
 * --db is a COPY, never the live file (refused when it is DB_PATH):
 *   gunzip -c /var/data/backups/lukka_place-<stamp>.db.gz > /tmp/recheck.db
 * --window: seconds the stamp may follow the text (a burst waits up to 45 s).
 * --sqlite-only: step 1 alone, no Postgres connection.
 *
 * services/db.js is never loaded: it migrates the file it opens.
 */
require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { readAvailability } = require('../services/availabilityWording');
const { parseFrenchSlot } = require('../services/visitSchedule');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_REPLY_TEXT = 200;
/** Messages this close were read as one text (routes/webhook.js buffers a burst). */
const BURST_GAP_MS = 20 * 1000;
/** The public badge disappears after this (web lib/listingAvailability.js BADGE_MAX_AGE_DAYS). */
const BADGE_MAX_AGE_DAYS = 30;

// The reading as it was before the fix (contactTapReplies.js at 1d4aa52), frozen: do not update.
const OLD = {
  GONE: /\b(deja (loue|louee|vendu|vendue|pris|prise|occupe|occupee)|n'est plus (disponible|libre)|plus disponible|n'est plus|plus libre|indisponible|deja attribue|a ete (loue|vendu))\b|\b(loue|louee|vendu|vendue)\b/,
  NOTHING: /\b(rien recu|pas recu|aucun message|pas de message|personne (ne )?m'a|pas encore recu|il ne m'a pas (ecrit|appele)|aucun appel)\b/,
  VISIT: /\b(visite|visiter|rdv|rendez[- ]vous|fixe|fixee|fixes|fixees|programme|programmee|on se voit|on s'est fixe)\b/,
  AVAILABLE: /\b(disponible|dispo|libre|toujours (la|libre|disponible)|c'est bon)\b/,
  ADVERT: /(\$|\busd\b|\bfc\b|dollars?\b|\bchambres?\b|\bsalon\b|\bparcelle\b|\bappartement\b|\bstudio\b|\bm2\b|\bm²|\bdimension|\bgarantie\b|\bloyer\b|\bprix\b|\ba (louer|vendre)\b|\bcommune\b|\bquartier\b|\bref\b|\breference\b)/,
};

function oldSaidAvailable(text, now) {
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
  if (!t || t.length > MAX_REPLY_TEXT) return false;
  if ([OLD.ADVERT, OLD.GONE, OLD.NOTHING, OLD.VISIT].some((pattern) => pattern.test(t))) return false;
  return !parseFrenchSlot(text, now) && OLD.AVAILABLE.test(t);
}

/** Step 1. `sqlite` is an open read-only better-sqlite3 handle. */
function findMisreadReplies(sqlite, { since }) {
  const texts = sqlite.prepare(
    `SELECT id, wa_id, body, created_at FROM whatsapp_message_log
      WHERE direction = 'in' AND kind = 'text' AND body IS NOT NULL AND COALESCE(media_count, 0) = 0
        AND created_at >= ? ORDER BY wa_id, created_at, id`,
  ).all(since);
  // The handler's own rule: the newest alert that left, in the 24 h before.
  const latestAlert = sqlite.prepare(
    `SELECT id, property_id, agent_id FROM contact_tap_alerts
      WHERE agent_wa = ? AND created_at >= ? AND created_at <= ? AND sent_via IS NOT NULL
      ORDER BY created_at DESC, id DESC LIMIT 1`,
  );

  const found = [];
  let burst = [];
  for (const row of texts) {
    const at = new Date(row.created_at);
    const previous = burst[burst.length - 1];
    const sameBurst = previous && previous.wa_id === row.wa_id && at - new Date(previous.created_at) <= BURST_GAP_MS;
    burst = sameBurst ? [...burst, row] : [row];

    // Alone, and joined with what came just before it ("Pas" then "dispo").
    const misread = [row.body, burst.map((r) => r.body).join('\n')].find(
      (text) => oldSaidAvailable(text, at) && readAvailability(text) !== 'available',
    );
    if (!misread) continue;
    const alert = latestAlert.get(row.wa_id, new Date(at - DAY_MS).toISOString(), row.created_at);
    if (!alert) continue;
    found.push({
      propertyId: Number(alert.property_id),
      agentId: alert.agent_id == null ? null : Number(alert.agent_id),
      alertId: alert.id,
      text: misread,
      reading: readAvailability(misread) || 'unclear',
      repliedAt: row.created_at,
    });
  }
  return found;
}

/** Step 2. One read-only transaction; `client` is a connected pg client. */
async function readListings(client, ids) {
  await client.query('BEGIN READ ONLY');
  try {
    const { rows } = await client.query(
      `SELECT id, agent_id, status, approve_status, listing_status, availability_confirmed_at
         FROM properties WHERE id = ANY($1::bigint[])`,
      [ids],
    );
    return new Map(rows.map((row) => [Number(row.id), row]));
  } finally {
    await client.query('ROLLBACK');
  }
}

/**
 * @returns {{suspect: object[], confirmedSince: object[], notStamped: object[]}}
 *   suspect: the stamp on the listing today was written by the misread reply.
 */
function sortByStamp(replies, listings, { windowMs, now = new Date() }) {
  const out = { suspect: [], confirmedSince: [], notStamped: [] };
  const byProperty = new Map();
  for (const reply of replies) byProperty.set(reply.propertyId, [...(byProperty.get(reply.propertyId) || []), reply]);

  for (const [propertyId, group] of byProperty) {
    const listing = listings.get(propertyId);
    const stamp = listing?.availability_confirmed_at ? new Date(listing.availability_confirmed_at) : null;
    // 5 s of slack: the two clocks are on different machines.
    const after = (reply) => stamp - new Date(reply.repliedAt);
    const cause = stamp && group.filter((r) => after(r) >= -5000 && after(r) <= windowMs).pop();
    const last = cause || group[group.length - 1];
    const live = Boolean(listing) && Number(listing.status) === 1 && Number(listing.approve_status) === 1
      && (listing.listing_status == null || listing.listing_status === 'active');
    const entry = {
      ...last,
      stampedAt: stamp ? stamp.toISOString() : null,
      badgeVisible: live && Boolean(stamp) && now - stamp <= BADGE_MAX_AGE_DAYS * DAY_MS,
    };
    if (cause) out.suspect.push(entry);
    else if (stamp && after(last) > windowMs) out.confirmedSince.push(entry);
    else out.notStamped.push(entry);
  }
  // What the public sees first, then the clear "gone", then the newest.
  out.suspect.sort((a, b) => (b.badgeVisible - a.badgeVisible)
    || ((b.reading === 'gone') - (a.reading === 'gone')) || b.stampedAt.localeCompare(a.stampedAt));
  return out;
}

const line = (e) => `  #${e.propertyId}  agent #${e.agentId ?? '?'}  ${e.reading.padEnd(8)} ${e.repliedAt.slice(0, 16)}Z  « ${e.text.replace(/\s+/g, ' ')} »`;

function parseArgs(argv) {
  const value = (name) => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1]; };
  const since = new Date(value('--since') || '2026-11-20');
  const windowSeconds = Number(value('--window') ?? 120);
  const db = value('--db');
  if (!db || Number.isNaN(since.getTime()) || !(windowSeconds > 0)) {
    throw new Error('Usage: node scripts/recheck-availability-stamps.js --db <copy.db> [--since YYYY-MM-DD] [--window seconds] [--sqlite-only]');
  }
  if (!fs.existsSync(db)) throw new Error(`no file at ${db}`);
  const live = process.env.DB_PATH || path.join(__dirname, '..', 'lukka_place.db');
  if (fs.existsSync(live) && fs.realpathSync(live) === fs.realpathSync(db)) {
    throw new Error(`${db} is the live database — give a copy`);
  }
  return { db, since: since.toISOString(), windowMs: windowSeconds * 1000, sqliteOnly: argv.includes('--sqlite-only') };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  console.log('READ-ONLY: nothing is written, nobody is messaged.');
  const sqlite = new Database(options.db, { readonly: true, fileMustExist: true });
  let replies;
  try {
    replies = findMisreadReplies(sqlite, options);
  } finally {
    sqlite.close();
  }
  const ids = [...new Set(replies.map((r) => r.propertyId))];
  console.log(`Since ${options.since.slice(0, 10)}: ${replies.length} misread repl${replies.length === 1 ? 'y' : 'ies'} about ${ids.length} listing(s).`);
  if (!ids.length) return;
  if (options.sqliteOnly) {
    console.log('\nStamps not checked (--sqlite-only):');
    replies.forEach((r) => console.log(line(r)));
    return;
  }

  if (!process.env.DB_HOST || !process.env.DB_USER) throw new Error('DB_HOST / DB_USER are not set — run from the engine dir, or use --sqlite-only');
  // eslint-disable-next-line global-require
  const { Client } = require('pg');
  const client = new Client({
    host: process.env.DB_HOST,
    port: Number.parseInt(process.env.DB_PORT, 10) || 5432,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: { rejectUnauthorized: false },
  });
  await client.connect();
  let listings;
  try {
    listings = await readListings(client, ids);
  } finally {
    await client.end();
  }

  const { suspect, confirmedSince, notStamped } = sortByStamp(replies, listings, options);
  const visible = suspect.filter((e) => e.badgeVisible);
  const hidden = suspect.filter((e) => !e.badgeVisible);
  console.log(`\nTO REVIEW — badge shown on the site now: ${visible.length}`);
  visible.forEach((e) => console.log(line(e)));
  console.log(`\nWrong stamp, no badge now (older than ${BADGE_MAX_AGE_DAYS} days, under offer, closed or hidden): ${hidden.length}`);
  hidden.forEach((e) => console.log(line(e)));
  console.log(`\nConfirmed again since, nothing to do: ${confirmedSince.length}. Reply never stamped the listing: ${notStamped.length}.`);
  console.log('"gone" = the agent said it is gone; "unclear" / "not-now" = the reply proves nothing either way: ask before changing it.');
}

module.exports = { oldSaidAvailable, findMisreadReplies, readListings, sortByStamp, parseArgs };

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
