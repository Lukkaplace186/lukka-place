/**
 * services/agentMinBudget.js
 *
 * The smallest budget an agency takes (owner, 2026-11-25 —
 * docs/claude/leads-and-enquiries.md, "Agency minimum budget").
 *
 * Lead #99 (Ngaliema/Gombe, 1 chambre, 200–400 $) went to DONYVES, who
 * answered in words: the agency works on requests "à partir de 1500 $ ou
 * plus". Two things went wrong: the alert used one of the two wave-1 places
 * on an agency that would never take it, and the answer reached the
 * listing-intake fallback ("Pour publier un bien…").
 *
 *   agents.min_rental_budget / min_sale_budget   (migrations/20261125_agent_min_budget.sql)
 *     NULL = takes every budget ("not stated", never 0). Set from the admin
 *     agent page, the agent's Réglages, or a typed reply to a request alert.
 *
 *   The matching (services/leadDispatch.js) skips an agency when the
 *   request's budget CEILING (price_max) is under its minimum for that kind
 *   (vente → sale, anything else → rental). A request with no ceiling, or
 *   only a floor ("à partir de 800 $"), is never skipped: the customer may
 *   pay more, and we do not guess.
 *
 *   A typed reply within 24 h of a request alert that states a minimum
 *   ("à partir de 1500 $", "minimum 2000", "pas en dessous de 1000 $") saves
 *   it, records "Pas dispo" on that alert when the request is under it (the
 *   next wave may go at once) and confirms it to the agency. Any other short
 *   text soon after an unanswered alert gets, once, how to answer it — instead
 *   of the listing-intake fallback. A deterministic reading: no model call.
 *
 * Messages run after the write, never throw, and log what was sent.
 */

const db = require('./db');

const SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://lukkaplace.com').replace(/\/+$/, '');
const SETTINGS_LINK = `${SITE_URL}/compte/agent/parametres?section=requests`;

/** A typed reply is read against a request alert this recent. */
const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The "how to answer" hint only this soon after the alert. */
const HINT_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Longer is an advert or a conversation, not an answer. */
const MAX_REPLY_TEXT = 300;

/** Plausible minimums, USD. Outside them the number is not a minimum budget. */
const BOUNDS = {
  rental: { min: 20, max: 50000 },
  sale: { min: 1000, max: 50000000 },
};

const SOURCES = new Set(['admin', 'agent', 'whatsapp']);

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function fold(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’']/g, "'")
    .replace(/[  ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 'sale' for a purchase request, 'rental' otherwise. */
function kindOfLead(lead) {
  return String(lead?.transaction_type || '').toLowerCase() === 'vente' ? 'sale' : 'rental';
}

function positive(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The most the customer said they would pay, or null (not stated). */
function leadCeiling(lead) {
  return positive(lead?.price_max);
}

/**
 * True when this agency's minimum for the request's kind is above what the
 * customer said they would pay at most. Unknown on either side → false.
 * @param {Object} lead  a `leads` row
 * @param {{rental: number|null, sale: number|null}|null} mins
 */
function belowMinimum(lead, mins) {
  if (!mins) return false;
  const ceiling = leadCeiling(lead);
  const floor = positive(mins[kindOfLead(lead)]);
  return ceiling !== null && floor !== null && ceiling < floor;
}

/** "1 500 $" (with "/mois" for a rental when asked). */
function moneyLabel(amount, { kind = null, perMonth = false } = {}) {
  const text = `${Number(amount).toLocaleString('fr-FR').replace(/[  ]/g, ' ')} $`;
  return perMonth && kind === 'rental' ? `${text} par mois` : text;
}

// ---------------------------------------------------------------------------
// Reading a minimum out of a typed reply
// ---------------------------------------------------------------------------

/** "1500", "1 500", "1.500", "1,5k", "2k". */
const AMOUNT = String.raw`(\d{1,3}(?:[ .]\d{3})+|\d+(?:[.,]\d+)?)\s*(k\b)?`;
const CURRENCY = String.raw`(?:\s*(?:\$|usd\b|dollars?\b))?`;
const BEFORE = String.raw`(?:a partir de|a partir d'|des|minimum(?: de)?|min\.?|au moins|au minimum|pas moins de|superieure? (?:ou egale? )?a)`;
const AFTER = String.raw`(?:ou plus|et plus|minimum|au minimum|et au[- ]dessus|au[- ]dessus|ou au[- ]dessus)`;
const BEFORE_RE = new RegExp(String.raw`\b${BEFORE}\s*:?\s*\$?\s*${AMOUNT}${CURRENCY}`);
const AFTER_RE = new RegExp(String.raw`${AMOUNT}${CURRENCY}\s*${AFTER}\b`);
// "pas / rien / jamais en dessous de 1000 $"
const UNDER_RE = new RegExp(String.raw`\b(?:pas|rien|jamais|aucune?)\b[^.!?]{0,40}\ben[- ]dessous (?:de|d')\s*\$?\s*${AMOUNT}${CURRENCY}`);

/** A listing, not an answer: property words end the reading. */
const ADVERT = /\b(chambres?|salons?|parcelle|appartement|studio|villa|m2|garantie|a louer|a vendre|ref|reference|photos?)\b|m²/;
const MONEY_NAMED = /(\$|\busd\b|\bdollars?\b|\bbudgets?\b)/;
const LOCAL_CURRENCY =/\b(fc|francs?|cdf)\b/;
const SALE_WORDS = /\b(vente|ventes|achat|achats|acheter|vendre|acquisition)\b/;
const RENTAL_WORDS = /\b(location|locations|loyer|loyers|louer|logement|logements|bail|mois|mensuel)\b/;

function toAmount(numberText, k) {
  let raw = String(numberText).trim();
  if (/^\d{1,3}(?:[ .]\d{3})+$/.test(raw)) raw = raw.replace(/[ .]/g, '');
  else raw = raw.replace(',', '.');
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.round(k ? n * 1000 : n);
}

/**
 * The minimum budget an agency states in a short text, or null.
 * @param {string} text
 * @param {{fallbackKind?: 'rental'|'sale'}} [options] the alerted request's kind
 * @returns {{amount: number, kind: 'rental'|'sale'}|null}
 */
function parseMinimumBudget(text, { fallbackKind = 'rental' } = {}) {
  const t = fold(text);
  if (!t || t.length > MAX_REPLY_TEXT) return null;
  if (ADVERT.test(t) || LOCAL_CURRENCY.test(t)) return null;
  // Money must be named ("$", "usd", "dollars", "budget"): "au moins 30 ans"
  // or "minimum 3 visites" is not a budget.
  if (!MONEY_NAMED.test(t)) return null;
  const m = BEFORE_RE.exec(t) || AFTER_RE.exec(t) || UNDER_RE.exec(t);
  if (!m) return null;
  const amount = toAmount(m[1], m[2]);
  if (amount === null) return null;
  let kind = fallbackKind === 'sale' ? 'sale' : 'rental';
  if (SALE_WORDS.test(t) && !RENTAL_WORDS.test(t)) kind = 'sale';
  else if (RENTAL_WORDS.test(t) && !SALE_WORDS.test(t)) kind = 'rental';
  const bounds = BOUNDS[kind];
  if (amount < bounds.min || amount > bounds.max) return null;
  return { amount, kind };
}

// ---------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------

function pool() {
  // eslint-disable-next-line global-require
  const pg = require('./postgres');
  if (typeof pg.isConfigured === 'function' && !pg.isConfigured()) return null;
  return pg.getPool();
}

let warnedMissing = false;

/**
 * Each agency's minimums. Agencies with neither set are left out. Before the
 * migration (42703), or without Postgres, an empty Map: nobody is skipped.
 * @param {number[]} agentIds
 * @returns {Promise<Map<number, {rental: number|null, sale: number|null}>>}
 */
async function getMinBudgets(agentIds) {
  const ids = [...new Set((agentIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Map();
  if (!ids.length) return out;
  const p = pool();
  if (!p) return out;
  try {
    const { rows } = await p.query(
      `SELECT id, min_rental_budget, min_sale_budget FROM agents
        WHERE id = ANY($1::int[]) AND (min_rental_budget IS NOT NULL OR min_sale_budget IS NOT NULL)`,
      [ids],
    );
    for (const row of rows) {
      out.set(Number(row.id), { rental: positive(row.min_rental_budget), sale: positive(row.min_sale_budget) });
    }
  } catch (err) {
    if (err.code === '42703') {
      if (!warnedMissing) console.warn('[min-budget] agents.min_*_budget missing — run migrations/20261125_agent_min_budget.sql');
      warnedMissing = true;
    } else {
      console.error(`[min-budget] read failed: ${err.message}`);
    }
  }
  return out;
}

/**
 * Set (or clear, with `amount: null`) one agency's minimum for one kind.
 * @returns {Promise<boolean>} true when the row was written
 */
async function setMinBudget(agentId, { kind, amount, source }) {
  if (!['rental', 'sale'].includes(kind)) throw new Error(`unknown kind '${kind}'`);
  if (!SOURCES.has(source)) throw new Error(`unknown source '${source}'`);
  const value = amount === null || amount === undefined ? null : positive(amount);
  if (amount !== null && amount !== undefined && value === null) throw new Error('minimum must be a positive number');
  const p = pool();
  if (!p) return false;
  const column = kind === 'sale' ? 'min_sale_budget' : 'min_rental_budget';
  const { rowCount } = await p.query(
    `UPDATE agents SET ${column} = $2, min_budget_updated_at = NOW(), min_budget_source = $3
      WHERE id = $1 AND deleted_at IS NULL`,
    [Number(agentId), value, source],
  );
  return rowCount > 0;
}

// ---------------------------------------------------------------------------
// The typed reply
// ---------------------------------------------------------------------------

async function send(to, text, label) {
  try {
    // eslint-disable-next-line global-require
    await require('./chakra').sendWhatsAppMessage(digits(to), text, { previewUrl: false });
    console.log(`[min-budget] ${label}: sent`);
    return true;
  } catch (err) {
    console.error(`[min-budget] ${label}: NOT sent — ${err.message}`);
    return false;
  }
}

function confirmText({ amount, kind }, { saved, passed, lead }) {
  const what = kind === 'sale' ? 'd’achat' : 'de location';
  const lines = saved
    ? [`✅ Bien noté : vous ne recevrez plus que les demandes ${what} à partir de ${moneyLabel(amount, { kind, perMonth: true })}.`]
    : ['✅ Merci, c’est noté.'];
  if (passed) {
    // eslint-disable-next-line global-require
    const budget = require('./leadDispatch').budgetLabel(lead);
    lines.push(`Cette demande${budget ? ` (${budget})` : ''} passe à d’autres agences.`);
  }
  if (saved) lines.push('', `Pour changer ce minimum : ${SETTINGS_LINK}`);
  return lines.join('\n');
}

function hintText(leadId) {
  // eslint-disable-next-line global-require
  const link = require('./leadDispatch').agentLink(leadId);
  return [
    'ℹ️ Pour la demande client que nous venons de vous envoyer : touchez « Je m’en occupe » pour recevoir le numéro du client, ou « Pas dispo ».',
    'Vous ne prenez que des budgets plus élevés ? Écrivez-nous votre minimum en dollars, nous ne vous enverrons plus les demandes en dessous.',
    '',
    `La demande : ${link}`,
  ].join('\n');
}

/**
 * A typed reply from an agency, read against the latest request alert sent
 * to its number. Never throws.
 * @returns {Promise<{handled: boolean, kind?: 'minimum'|'hint', matchId?: number, amount?: number}>}
 */
async function handleLeadAlertTextReply({
  from, text, hasMedia = false, now = new Date(), save = setMinBudget,
}) {
  try {
    if (hasMedia || !text || String(text).length > MAX_REPLY_TEXT) return { handled: false };
    const wa = digits(from);
    if (!wa || db.hasOpenAgentQuestion(wa)) return { handled: false };
    const match = db.latestLeadMatchTo(wa, new Date(now.getTime() - REPLY_WINDOW_MS).toISOString());
    if (!match) return { handled: false };
    const lead = db.getLead(match.lead_id);
    if (!lead) return { handled: false };

    const parsed = parseMinimumBudget(text, { fallbackKind: kindOfLead(lead) });
    if (parsed) {
      let saved = false;
      try {
        saved = await save(match.agent_id, { ...parsed, source: 'whatsapp' });
      } catch (err) {
        console.error(`[min-budget] agent #${match.agent_id}: minimum ${parsed.amount} (${parsed.kind}) NOT saved — ${err.message}`);
      }
      const under = belowMinimum(lead, { [parsed.kind]: parsed.amount });
      let passed = false;
      if (under && !match.claimed_at && !match.declined_at) {
        passed = db.declineLeadMatch({ matchId: match.id, channel: 'whatsapp_text' });
        // eslint-disable-next-line global-require
        if (passed) require('./leadClaims').advanceIfWaveDeclined(lead.id);
      }
      console.log(
        `[min-budget] agent #${match.agent_id} typed a minimum of ${parsed.amount} $ (${parsed.kind}) after lead #${lead.id}: saved ${saved}, passed ${passed}`,
      );
      await send(wa, confirmText(parsed, { saved, passed, lead }), `minimum confirmed to agent #${match.agent_id}`);
      return { handled: true, kind: 'minimum', matchId: match.id, amount: parsed.amount };
    }

    // Not a minimum: once, soon after an alert the agency has not answered,
    // how to answer it — instead of the listing-intake fallback. A listing
    // goes on to intake, and a contact-tap alert sent since is answered by
    // its own handler.
    if (match.claimed_at || match.declined_at) return { handled: false };
    if (now.getTime() - Date.parse(`${String(match.created_at).replace(' ', 'T')}Z`) > HINT_WINDOW_MS) return { handled: false };
    if (ADVERT.test(fold(text))) return { handled: false };
    const tapSince = typeof db.latestContactTapAlertTo === 'function'
      ? db.latestContactTapAlertTo(wa, `${String(match.created_at).replace(' ', 'T')}Z`)
      : null;
    if (tapSince) return { handled: false };
    // "c'est disponible", "visite demain 10h"… answer a contact-tap alert.
    // eslint-disable-next-line global-require
    if (require('./contactTapReplies').classifyAgentReply(text, now)) return { handled: false };
    if (!db.markLeadMatchTextHinted(match.id, now.toISOString())) return { handled: false };
    await send(wa, hintText(lead.id), `how-to-answer hint to agent #${match.agent_id} (lead #${lead.id})`);
    return { handled: true, kind: 'hint', matchId: match.id };
  } catch (err) {
    console.error(`[min-budget] reply from ${from} failed: ${err.message}`);
    return { handled: false };
  }
}

module.exports = {
  parseMinimumBudget,
  belowMinimum,
  leadCeiling,
  kindOfLead,
  moneyLabel,
  getMinBudgets,
  setMinBudget,
  handleLeadAlertTextReply,
  confirmText,
  hintText,
  SETTINGS_LINK,
  BOUNDS,
};
