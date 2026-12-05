/**
 * « Clients sans réponse d'agent » — the ops desk's morning list (2026-11-21).
 *
 * WHY: since 2026-11-09 agents were alerted ("Un client vous contacte",
 * services/contactTapAlert.js) about 109 customer contacts; 31 answered the
 * alert, 13 said "Rien reçu", 65 never answered. A customer who gets no reply
 * does not come back, and nobody was looking at those 65.
 *
 * WHAT IT CAN KNOW: the customer's WhatsApp goes straight to the agent's own
 * number, so their conversation is invisible here. "No answer" means the agent
 * did not answer OUR ALERT (no « J'ai répondu » / « Visite fixée » / « Rien
 * reçu », no typed reply we could read, no outcome on "Faites le point") — not
 * proof that the customer was ignored. The message says so; the desk calls the
 * agent to find out.
 *
 * WHAT IT DOES: once a day, in the Kinshasa hour UNANSWERED_CONTACTS_HOUR
 * (default 8) from minute 30, every alert created in the last 48 h and at least
 * UNANSWERED_CONTACTS_AFTER_HOURS (default 4) hours ago with no answer and no
 * outcome, not yet listed, goes into ONE message to the desk (OPS_WHATSAPP_NUMBER)
 * through services/deskAlert.js — the `alerte_bureau` template when
 * DESK_ALERT_TEMPLATE is set (it is in production), else a session message that
 * reaches the desk only inside its 24 h window (services/opsDesk.js keepalive).
 * Per contact: the listing (n°, title, commune), the agent and their number,
 * what the customer asked, the time, and the customer's number only when they
 * left it in « Je veux le visiter » (the move follow-up and the hand-over
 * already give the desk a customer's number). As many as fit the template's
 * 700-character body; the rest are counted and linked
 * (/admin/contacts?reponse=sans).
 *
 * Idempotence: per contact on the row (`contact_tap_alerts.desk_digest_at`,
 * stamped after the desk accepted the message), per day by `job_runs`.
 * Nothing to list = nothing sent. Demo agents and customers are never listed.
 * UNANSWERED_CONTACTS_DIGEST=off disables (all three env vars read at call time).
 */

const dbService = require('./db');
const deskAlert = require('./deskAlert');

const JOB_NAME = 'unanswered-contacts-digest';
const HOUR_MS = 60 * 60 * 1000;
/** Looks back this far, so a contact too fresh at yesterday's run is caught today. */
const LOOKBACK_MS = 48 * HOUR_MS;
const MIN_GAP_MS = 20 * HOUR_MS;
/** After a failed send, wait this long before the next try inside the hour. */
const RETRY_AFTER_MS = 15 * 60 * 1000;
const RUN_FROM_MINUTE = 30;
const DEFAULT_AFTER_HOURS = 4;
const DEFAULT_HOUR = 8;
/** Never more than this many contacts written out, whatever the template allows. */
const MAX_LISTED = 10;

const INTENT_FR = {
  visit: 'veut visiter',
  video_visit: 'veut visiter (vidéo)',
  availability: 'demande si disponible',
  question: 'a une question',
};

function enabled() {
  return String(process.env.UNANSWERED_CONTACTS_DIGEST || '').trim().toLowerCase() !== 'off';
}

function afterHours() {
  const n = Number.parseFloat(process.env.UNANSWERED_CONTACTS_AFTER_HOURS);
  return Number.isFinite(n) && n >= 1 && n <= 36 ? n : DEFAULT_AFTER_HOURS;
}

function hourKinshasa() {
  const n = Number.parseInt(process.env.UNANSWERED_CONTACTS_HOUR, 10);
  return Number.isFinite(n) && n >= 0 && n <= 23 ? n : DEFAULT_HOUR;
}

function siteUrl() {
  return (process.env.PUBLIC_SITE_URL || 'https://lukkaplace.com').replace(/\/+$/, '');
}

function deskNumber() {
  return String(process.env.OPS_WHATSAPP_NUMBER || '').replace(/\D/g, '');
}

/** job_runs timestamps are SQLite CURRENT_TIMESTAMP (UTC, no zone). */
function sqliteMs(value) {
  if (!value) return null;
  const ms = Date.parse(`${String(value).replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** "20/11 18:42", Kinshasa time (UTC+1, no daylight saving). */
function kinshasaShort(iso) {
  const ms = Date.parse(String(iso || ''));
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + HOUR_MS);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

function oneLine(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** What the customer did, in the desk's words. A call has no intent. */
function askedFr(row) {
  if (row.kind === 'call') return 'a appuyé sur Appeler';
  return INTENT_FR[row.intent] || 'a appuyé sur WhatsApp';
}

/** The contacts due at `now`: 48 h back, at least `afterHours()` old, unanswered, never listed. */
function dueContacts(now = Date.now()) {
  return dbService.listUnansweredContactTapAlerts({
    from: new Date(now - LOOKBACK_MS).toISOString(),
    to: new Date(now - afterHours() * HOUR_MS).toISOString(),
  });
}

/**
 * Listing and agent names for the rows, from Postgres (public listing gate;
 * a listing no longer public falls back to its number and the agent's own row).
 * Never throws: an unknown name is left out, never guessed.
 */
async function defaultLookup(rows) {
  // eslint-disable-next-line global-require
  const repo = require('./propertyRepository');
  const listings = new Map();
  const agents = new Map();
  for (const id of [...new Set(rows.map((r) => Number(r.property_id)))]) {
    try {
      const listing = await repo.getListingContactById(id);
      if (listing) listings.set(id, listing);
    } catch { /* left unnamed */ }
  }
  for (const id of [...new Set(rows.map((r) => Number(r.agent_id)).filter(Boolean))]) {
    const viaListing = [...listings.values()].find((l) => Number(l.agent_id) === id);
    if (viaListing) {
      agents.set(id, { name: viaListing.agent_name || null, phone: viaListing.agent_phone || null });
      continue;
    }
    try {
      const agent = await repo.getAgentContactById(id);
      if (agent) agents.set(id, { name: agent.agent_name || null, phone: agent.agent_phone || null });
    } catch { /* left unnamed */ }
  }
  return { listings, agents };
}

/** One contact, one line. */
function contactLine(row, { listings = new Map(), agents = new Map() } = {}) {
  const listing = listings.get(Number(row.property_id));
  const agent = agents.get(Number(row.agent_id));
  const place = listing
    ? [oneLine(listing.title || (listing.reference ? `Réf. ${listing.reference}` : ''), 38), listing.commune].filter(Boolean).join(', ')
    : '';
  const agentDigits = String(agent?.phone || '').replace(/\D/g, '');
  const agentLabel = agent?.name || (row.agent_id ? `agent n° ${row.agent_id}` : 'agent inconnu');
  const customerDigits = String(row.customer_phone || '').replace(/\D/g, '');
  return [
    `• ${kinshasaShort(row.created_at)} — n° ${row.property_id}${place ? ` ${place}` : ''}`,
    `${oneLine(agentLabel, 30)}${agentDigits ? ` +${agentDigits}` : ''}`,
    `client ${askedFr(row)}${customerDigits ? ` (${row.customer_name ? `${oneLine(row.customer_name, 24)} ` : ''}+${customerDigits})` : ''}`,
    row.sent_via ? null : "l'alerte n'est pas partie",
  ].filter(Boolean).join(' · ');
}

/**
 * The desk's message: as many contacts as fit the desk template's body
 * (deskAlert.DETAILS_MAX) and MAX_LISTED, the rest counted, then the link.
 * @returns {{text: string, listed: number}}
 */
function digestText(rows, names = {}, { hours = afterHours() } = {}) {
  const lines = rows.map((row) => contactLine(row, names));
  const head = [
    `📋 Clients sans réponse d'agent : ${rows.length}`,
    `Plus de ${String(hours).replace('.', ',')} h sans réponse de l'agent à notre alerte (nous ne voyons pas leur WhatsApp) : appelez l'agent.`,
  ];
  const link = `Liste : ${siteUrl()}/admin/contacts?reponse=sans&days=7`;
  const build = (n) => [
    ...head,
    '',
    ...lines.slice(0, n),
    n < lines.length ? `+ ${lines.length - n} autre${lines.length - n > 1 ? 's' : ''} sur la liste` : null,
    '',
    link,
  ].filter((line) => line !== null).join('\n');
  let n = Math.min(lines.length, MAX_LISTED);
  // The template carries everything after the first line in one 700-character variable.
  while (n > 0 && deskAlert.deskAlertParams(build(n))[1].length >= deskAlert.DETAILS_MAX) n -= 1;
  return { text: build(n), listed: n };
}

/**
 * One pass. Throws only when the desk send fails (the scheduler records the
 * failure and retries after RETRY_AFTER_MS inside the hour); nothing is
 * stamped then, so the contacts are listed the next time.
 *
 * @returns {Promise<{due: number, listed: number, sent: string|null, reason?: string}>}
 */
async function runUnansweredContactsDigest({
  now = Date.now(), send = deskAlert.sendDeskAlert, lookup = defaultLookup,
} = {}) {
  if (!enabled()) return { due: 0, listed: 0, sent: null, reason: 'off' };
  const rows = dueContacts(now);
  if (rows.length === 0) {
    console.log('[unanswered-contacts] nothing to list — no message sent');
    return { due: 0, listed: 0, sent: null, reason: 'none' };
  }
  const desk = deskNumber();
  if (!desk) {
    console.error(`[unanswered-contacts] ${rows.length} contact(s) without an agent answer and OPS_WHATSAPP_NUMBER is unset — nobody told`);
    return { due: rows.length, listed: 0, sent: null, reason: 'no-desk' };
  }
  let names = {};
  try {
    names = await lookup(rows);
  } catch (err) {
    console.warn(`[unanswered-contacts] names unavailable (${err.message}) — listing numbers only`);
  }
  const { text, listed } = digestText(rows, names);
  let via;
  try {
    via = await send(desk, text, { previewUrl: false, label: 'unanswered contacts' });
  } catch (err) {
    console.error(`[unanswered-contacts] desk message failed (${rows.length} contact(s), none stamped): ${err.message}`);
    throw err;
  }
  const stamped = dbService.markContactTapAlertsDigested(rows.map((r) => r.id), new Date(now).toISOString());
  console.log(
    `[unanswered-contacts] desk told (${via}): ${rows.length} contact(s), ${listed} written out — alerts ${rows.map((r) => `#${r.id}`).join(', ')}; ${stamped} stamped`,
  );
  return { due: rows.length, listed, sent: via };
}

/** Cheap: the hour, then one job_runs row. */
function due(now = new Date()) {
  if (!enabled()) return false;
  if (now.getUTCHours() !== (hourKinshasa() + 23) % 24 || now.getUTCMinutes() < RUN_FROM_MINUTE) return false;
  const last = dbService.getLastJobRun(JOB_NAME);
  if (!last) return true;
  const succeeded = sqliteMs(last.succeeded_at);
  if (succeeded != null && now.getTime() - succeeded < MIN_GAP_MS) return false;
  const tried = sqliteMs(last.last_run_at);
  return tried == null || now.getTime() - tried >= RETRY_AFTER_MS;
}

const unansweredContactsJob = { name: JOB_NAME, shouldRun: due, run: () => runUnansweredContactsDigest() };

module.exports = {
  JOB_NAME,
  LOOKBACK_MS,
  MAX_LISTED,
  afterHours,
  hourKinshasa,
  dueContacts,
  contactLine,
  digestText,
  kinshasaShort,
  runUnansweredContactsDigest,
  due,
  unansweredContactsJob,
};
