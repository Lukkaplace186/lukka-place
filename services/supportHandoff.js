/**
 * Questions that are not listings go to the service client, in one tap
 * (owner, 2026-11-26).
 *
 * WHY
 * The intake number (+243 976 321 848) reads listings. A question, a
 * complaint or an account problem sent to it used to get either the
 * publishing how-to with our support number written out ("notre équipe :
 * +243 846 962 654", to be typed into WhatsApp by hand) or, with a draft
 * open, was silently treated as a correction of that draft. Now the reply
 * carries a wa.me link to the service-client number with the person's own
 * question already typed in: one tap opens that chat, one tap sends it.
 *
 * WHAT COUNTS AS A QUESTION
 * Only the model's intent "question", with no listing, no correction and no
 * "OK". Measured on the hard cases (2026-11-26, gpt-4o and gpt-5.1 alike):
 * corrections come back as intent "listing" + is_correction, a bare "non" or
 * "c'est déjà loué" as "listing"/"other" — none of them "question" — while
 * the complaint about links did. "other" (chit-chat) keeps the how-to.
 * A known customer never reaches this: routes/webhook.js hands them to the
 * buyer assistant first, which answers property questions itself.
 *
 * The service-client number is answered by people (Chakra inbox / phone),
 * not by this engine: replies to it never reach our webhook.
 */

const DEFAULT_SUPPORT_NUMBER = '243846962654';

/** Read at call time, like every number in this engine. */
function supportNumber() {
  const digits = String(process.env.SUPPORT_WHATSAPP_NUMBER || '').replace(/\D/g, '');
  return /^\d{7,15}$/.test(digits) ? digits : DEFAULT_SUPPORT_NUMBER;
}

/** "+243 846 962 654" for a 243 number, "+<digits>" otherwise. */
function supportNumberLabel() {
  const n = supportNumber();
  const m = /^243(\d{3})(\d{3})(\d{3})$/.exec(n);
  return m ? `+243 ${m[1]} ${m[2]} ${m[3]}` : `+${n}`;
}

const MAX_PREFILL_CHARS = 500;

/** The question as it will be pre-typed: trimmed, cut on a word near 500 chars. */
function prefillQuestion(question) {
  const text = String(question || '').replace(/\s+\n/g, '\n').trim();
  if (text.length <= MAX_PREFILL_CHARS) return text;
  const cut = text.slice(0, MAX_PREFILL_CHARS);
  const space = cut.lastIndexOf(' ');
  return `${(space > MAX_PREFILL_CHARS * 0.6 ? cut.slice(0, space) : cut).trim()}…`;
}

/** wa.me link to the service client, the question typed in when there is one. */
function supportLink(question = null) {
  const q = prefillQuestion(question);
  const text = q
    ? `Bonjour Lukka Place, j'ai une question :\n${q}`
    : "Bonjour Lukka Place, j'ai une question.";
  return `https://wa.me/${supportNumber()}?text=${encodeURIComponent(text)}`;
}

/**
 * @param {Object|null} extracted the model's reading
 * @param {Object} [o]
 * @param {boolean} [o.hasText]  the burst carried text (a question is words)
 * @param {boolean} [o.hasMedia] photos/videos came with it — those belong to a listing
 * @param {boolean} [o.knownAgent] the sender is an agent: their "other" goes too.
 *   Measured on production messages (2026-11-26): gpt-4o reads an agent's
 *   problems written as statements — "J'ai déjà un compte", "Le lien ne s'ouvre
 *   pas", "Il ne décroche toujours pas" — as "other", and the publishing
 *   how-to is no answer to an agent who already publishes. A newcomer's
 *   "other" (chit-chat, another business's automatic greeting) keeps it.
 */
function isSupportQuestion(extracted, { hasText = true, hasMedia = false, knownAgent = false } = {}) {
  if (!extracted || !hasText || hasMedia) return false;
  return (extracted.intent === 'question' || (knownAgent && extracted.intent === 'other'))
    && !extracted.is_listing
    && !extracted.is_correction
    && !extracted.is_confirmed;
}

/**
 * The facts a correction can change on a draft. Wording fields (summary,
 * features, amenities) are left out: the model re-words them on every read.
 */
const DRAFT_FACT_FIELDS = [
  'transaction_type', 'property_type', 'parcelle_subtype', 'city', 'commune', 'quartier',
  'price', 'currency', 'price_period', 'deposit_months', 'advance_months', 'commission_months',
  'bedrooms', 'bathrooms', 'surface_area_sqm', 'units_count', 'furnished', 'reference',
  'office_count', 'floor_level', 'plot_dimensions',
];

function foldFact(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  const n = Number(value);
  if (typeof value === 'number' || (String(value).trim() !== '' && Number.isFinite(n))) return n;
  return String(value).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Which facts this reading would change on the draft (fields the reading
 * leaves empty change nothing). A correction asked as a question ("on peut
 * mettre 1200$ ?") changes something whatever the model calls it; a complaint
 * read with the draft's own values changes nothing (2026-11-26).
 */
function draftChanges(extracted, draft) {
  if (!extracted || !draft) return [];
  return DRAFT_FACT_FIELDS.filter((f) => {
    const next = foldFact(extracted[f]);
    const before = foldFact(draft[f]);
    // The location step fills city "Kinshasa" on every Kinshasa read; on a
    // draft stored without a city it is the same place, not a change.
    if (f === 'city' && before === null && next === 'kinshasa') return false;
    return next !== null && next !== before;
  });
}

/**
 * @param {Object} p
 * @param {string} p.question  the sender's own words
 * @param {boolean} [p.pending] a draft listing is waiting for this sender
 * @param {boolean} [p.repeat]  they were handed a link in the last half hour
 */
function supportReply({ question, pending = false, repeat = false }) {
  const link = supportLink(question);
  if (repeat) {
    return `Pour cette question aussi, touchez ce lien (votre message est déjà écrit) :\n${link}`;
  }
  const lines = [
    'Ce numéro sert à publier les annonces. Pour votre question, notre *service client* vous répond directement sur WhatsApp.',
    '',
    'Touchez ce lien : votre message est déjà écrit, il suffit de l’envoyer.',
    link,
  ];
  if (pending) {
    lines.push('', 'Votre annonce en attente n’a pas changé : répondez *OK* pour la publier, ou envoyez une correction.');
  }
  return lines.join('\n');
}

/**
 * The desk's copy of a handed-over question (owner, 2026-11-26: "copy to
 * desk"). The link only works if the sender taps it; this copy means the team
 * sees every question anyway, with who asked and a way to reach them. Goes
 * through deskAlert (the approved `alerte_bureau` template when set): first
 * line = subject, the rest = details.
 */
function deskCopyText({ from, question, agent = null, profileName = null, pendingId = null }) {
  const digits = String(from || '').replace(/\D/g, '');
  const who = agent
    ? `${[agent.first_name, agent.agency_name].filter(Boolean).join(' · ') || `Agent #${agent.id}`} (agent #${agent.id})`
    : (String(profileName || '').trim() || 'Contact sans compte');
  const words = String(question || '').replace(/\s+/g, ' ').trim();
  const lines = [
    '❓ Question transmise au service client',
    `De : ${who}, +${digits}`,
    `Message : « ${words.length > 400 ? `${words.slice(0, 399)}…` : words} »`,
  ];
  if (pendingId) lines.push(`Annonce en attente : brouillon #${pendingId} (inchangé)`);
  if (agent) lines.push(`Profil : https://lukkaplace.com/admin/agents/${agent.id}`);
  lines.push('Il a reçu le lien vers le service client ; s’il n’écrit pas, contactez-le.');
  return lines.join('\n');
}

/**
 * Fire-and-forget: never throws, logs what was sent or that nobody was told.
 * Demo numbers (2430000…) are never copied.
 */
async function copyToDesk({ from, question, profileName = null, pendingId = null }) {
  const digits = String(from || '').replace(/\D/g, '');
  try {
    if (!digits || digits.startsWith('2430000')) return 'skipped';
    // eslint-disable-next-line global-require
    const desk = require('./opsDesk').opsNumber();
    if (!desk) {
      console.warn(`[support-handoff] question from …${digits.slice(-4)}: OPS_WHATSAPP_NUMBER unset — desk not told`);
      return 'no-desk';
    }
    let agent = null;
    try {
      // eslint-disable-next-line global-require
      const found = await require('./agentOnboarding').findAgentByPhone(digits);
      if (found && !found.deleted_at) agent = found;
    } catch (err) {
      console.warn(`[support-handoff] agent lookup for …${digits.slice(-4)} failed: ${err.message}`);
    }
    const text = deskCopyText({ from: digits, question, agent, profileName, pendingId });
    // eslint-disable-next-line global-require
    const how = await require('./deskAlert').sendDeskAlert(desk, text, { label: 'support handoff' });
    console.log(`[support-handoff] question from …${digits.slice(-4)} copied to the desk (${how})`);
    return how;
  } catch (err) {
    console.error(`[support-handoff] desk copy for …${digits.slice(-4)} failed: ${err.message}`);
    return 'failed';
  }
}

/** Senders handed a link, and when — one process, so memory is enough. */
const sentAt = new Map();
const REPEAT_WINDOW_MS = 30 * 60 * 1000;

function wasRecentlyHandedOff(from, now = Date.now()) {
  const last = sentAt.get(from);
  return Boolean(last && now - last < REPEAT_WINDOW_MS);
}

function markHandedOff(from, now = Date.now()) {
  sentAt.set(from, now);
}

module.exports = {
  DEFAULT_SUPPORT_NUMBER,
  supportNumber,
  supportNumberLabel,
  supportLink,
  isSupportQuestion,
  draftChanges,
  DRAFT_FACT_FIELDS,
  supportReply,
  deskCopyText,
  copyToDesk,
  wasRecentlyHandedOff,
  markHandedOff,
  _resetForTests: () => sentAt.clear(),
};
