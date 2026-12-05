/**
 * services/viewingNotifications.js
 *
 * The outbound half of a viewing request.
 *
 * WHY THIS EXISTS
 * ---------------
 * Both paths that create a `viewing_requests` row — the public "Demander une
 * visite" form (routes/admin.js's POST /viewing-requests) and the WhatsApp
 * buyer assistant's `request_viewing` tool (services/openai.js) — wrote the
 * row and stopped there. Nothing anywhere sent a message. Meanwhile the
 * listing page tells the visitor, in as many words, "votre demande de visite
 * a été envoyée — l'agent vous répondra sur WhatsApp." Confirmed against
 * production: viewing_requests #1..#3 all exist with correct data and not one
 * outbound send was ever attempted for any of them. This module is that
 * missing send.
 *
 * It is NOT services/leadDispatch.js and must not become it. Dispatch answers
 * "who might have a property like this?" and pushes to seven ranked agencies.
 * A viewing request names one specific listing; the only people it concerns
 * are that listing's own agent and Lukka Place's own desk. Broadcasting it to
 * competing agencies would be the wrong message to the wrong people.
 *
 * FAILURE POSTURE
 * Best-effort, exactly like dispatchLead: the row is the transaction that
 * matters and already committed before this runs. Every send is independently
 * try/caught and the function never throws into its caller.
 *
 * DELIVERY, HONESTLY
 * A free-form WhatsApp message only reaches somebody who messaged this
 * business number in the last 24 hours. An agent who has not is only
 * reachable through an approved template, and none is approved for this
 * yet — see VIEWING_REQUEST_TEMPLATE below. So a send logged as "sent" here
 * means Chakra accepted it, which is not the same as delivered; the log line
 * says which channel was used so the two stay distinguishable.
 */

const chakra = require('./chakra');
const {
  VIDEO_AGENT_LINE, VIDEO_CUSTOMER_LINE, VIDEO_PAYMENT_WARNING, isVideoVisit, withVisitMode,
} = require('./visitMode');
const deskAlert = require('./deskAlert');
const propertyRepository = require('./propertyRepository');
const { placeLabel } = require('./locations');
const propertyMatchingService = require('./propertyMatching');
const { parseFrenchSlot, formatSlotFr, resolveScheduledAtInput } = require('./visitSchedule');
const { sendTemplateOutsideWindow, firstName: templateFirstName } = require('./templateOutsideWindow');
const { utcOffsetForCommune } = require('./cities');

/**
 * The clock a visit is read and written in: where the listing is
 * (services/cities.js — Lubumbashi, Goma… are UTC+2). The request's own
 * `commune` (stamped at notify time) first, else the listing's; neither →
 * Kinshasa, exactly as before other cities existed.
 */
function visitClock(request, listing = null) {
  return { utcOffset: utcOffsetForCommune(request?.commune || listing?.commune || null) };
}
const priceExtraction = require('./priceExtraction');
const agentPerformance = require('./agentPerformance');
const pushNotify = require('./pushNotify');

/** properties.price_source for a figure an agent gave us on WhatsApp. */
const PRICE_SOURCE_WHATSAPP = 'WHATSAPP_AGENT_REPLY';

/**
 * Template name as approved in Meta's WhatsApp Manager — env-driven for the
 * same reason AGENT_LEAD_MATCH_TEMPLATE and AGENT_OTP_TEMPLATE are.
 *
 * Deliberately UNSET by default, unlike those two. They each default to a
 * name and then discover at send time that Meta has never heard of it
 * (`(#132001) Template name does not exist in the translation`, logged in
 * production on 2026-09-08 and 2026-09-10), which costs a guaranteed-failing
 * API round trip on every single send. Until somebody actually approves a
 * template and sets this variable, going straight to the session message is
 * both faster and a truer description of what we can do.
 */
// Read at call time (like OPS_WHATSAPP_NUMBER), so the template can be switched
// on the day Meta approves it with `pm2 restart --update-env` and nothing else.
//
// The template this expects (WhatsApp Manager, category UTILITY, language fr):
//   Header  IMAGE (optional — set VIEWING_REQUEST_TEMPLATE_IMAGE to its https
//           URL when the approved template has one, leave it unset when not)
//   Body    "Bonjour {{1}}, vous avez une nouvelle demande de visite.
//            Client : {{2}}
//            Bien : {{3}}
//            Date et heure : {{4}}
//            Confirmez ou proposez une autre heure depuis votre espace."
//   Button  URL, static: "Confirmer la visite" -> /compte/agent/visites
// A static URL button needs no parameter at send time, which is why none is
// sent. The body used to carry the link as a fifth variable; the button
// replaced it (2026-10-10), before any template had been submitted.
const templateName = () => process.env.VIEWING_REQUEST_TEMPLATE || null;
const templateLang = () => process.env.VIEWING_REQUEST_TEMPLATE_LANG || 'fr';
const templateImage = () => process.env.VIEWING_REQUEST_TEMPLATE_IMAGE || null;
// The number the alert is SENT FROM, when the template lives in another
// WhatsApp account than the intake number's (chakra.js senderTarget). Unset:
// the engine's own number, as before. VIEWING_SENDER_ACCESS_TOKEN makes it a
// direct Meta Cloud API call; without it the number is reached through Chakra.
const templateSender = () => {
  const phoneNumberId = (process.env.VIEWING_SENDER_PHONE_NUMBER_ID || '').trim();
  if (!phoneNumberId) return null;
  return {
    phoneNumberId,
    accessToken: process.env.VIEWING_SENDER_ACCESS_TOKEN || null,
    pluginId: process.env.VIEWING_SENDER_PLUGIN_ID || null,
  };
};

// ---------------------------------------------------------------------------
// The rest of the visit lifecycle as templates (2026-10-13)
//
// A template is the only message Meta delivers outside the 24h window, so the
// desk's copy of a new request and the three things a customer is told — visit
// confirmed, another time proposed, visit not possible — each have one. Every
// name is read at call time and unset by default: with no name the message is
// the session text it always was, and a template that fails falls back to
// that text too, so switching one on can never lose a message that used to
// arrive.
//
//   VIEWING_DESK_TEMPLATE         copie_bureau_visite
//       body {{1}} agent  {{2}} customer  {{3}} listing  {{4}} date and time
//   VIEWING_CONFIRMED_TEMPLATE    visite_confirmee_client
//       body {{1}} listing  {{2}} date and time  {{3}} agent
//   VIEWING_PROPOSAL_TEMPLATE     visite_proposition_client
//       body {{1}} listing  {{2}} new date and time
//   VIEWING_UNAVAILABLE_TEMPLATE  visite_indisponible_client
//       body {{1}} listing  {{2}} date and time asked for  {{3}} reason
//
// Two lists of template names say how each one was approved, because sending
// a component a template does not declare is refused by Meta:
//   VIEWING_TEMPLATES_WITH_LINK    templates whose button is a DYNAMIC link
//       ("…/visites?demande={{1}}"); they are sent the request id. A fixed
//       link button needs nothing and must not be listed.
//   VIEWING_TEMPLATES_FROM_SENDER  templates that live in the notifications
//       number's account and go out from it (VIEWING_SENDER_PHONE_NUMBER_ID).
//       The agent alert always does. The desk copy must NOT: its recipient is
//       that very number, and a number cannot message itself (#100).
//   VIEWING_TEMPLATES_WITH_IMAGE   templates approved with a PICTURE header;
//       they are sent VIEWING_REQUEST_TEMPLATE_IMAGE. Without it Meta answers
//       #132012 (seen 2026-10-14 on all four customer/agent templates).
// ---------------------------------------------------------------------------
const LIFECYCLE_TEMPLATE_ENV = {
  desk: 'VIEWING_DESK_TEMPLATE',
  confirmed: 'VIEWING_CONFIRMED_TEMPLATE',
  proposal: 'VIEWING_PROPOSAL_TEMPLATE',
  unavailable: 'VIEWING_UNAVAILABLE_TEMPLATE',
};
const nameList = (key) =>
  String(process.env[key] || '').split(',').map((name) => name.trim()).filter(Boolean);
const templateHasLink = (name) => nameList('VIEWING_TEMPLATES_WITH_LINK').includes(name);
// Templates approved with the alert's three QUICK-REPLY buttons (Accepter /
// Autre créneau / Décliner, in that order). Their payloads are the same
// viewing_accept|reschedule|decline:<id> as the session buttons, so a tap on
// the template answers the request with no typing and no portal (2026-11-09).
const templateHasButtons = (name) => nameList('VIEWING_TEMPLATES_WITH_BUTTONS').includes(name);
const templateFromSender = (name) => nameList('VIEWING_TEMPLATES_FROM_SENDER').includes(name);
const templateHasImage = (name) => nameList('VIEWING_TEMPLATES_WITH_IMAGE').includes(name);

/** The sender option for a template, by the rule above (the agent digest uses it too). */
function senderForTemplate(name) {
  return templateFromSender(name) ? templateSender() : null;
}

/** sendTemplate options for a configured template: sender and picture, by the lists above. */
function templateOptions(name) {
  const sender = senderForTemplate(name);
  const image = templateHasImage(name) ? templateImage() : null;
  return { ...(sender ? { sender } : {}), ...(image ? { headerImage: image } : {}) };
}

/** A body variable Meta accepts: one line, never empty, at most 200 characters. */
function templateValue(value, fallback = 'Non précisé') {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return (text || fallback).slice(0, 200);
}

/**
 * Send one lifecycle template. True when it was accepted; false when none is
 * configured for this kind or the send failed (the caller then sends its text).
 */
async function sendLifecycleTemplate(phone, { kind, bodyParams = [], linkParam, buttons } = {}, label = kind) {
  const name = (process.env[LIFECYCLE_TEMPLATE_ENV[kind]] || '').trim();
  if (!name || !phone) return false;
  // A template approved with quick replies (VIEWING_TEMPLATES_WITH_BUTTONS)
  // gets the payloads; otherwise its link button, as before.
  const withButtons = Array.isArray(buttons) && buttons.length > 0 && templateHasButtons(name);
  try {
    await chakra.sendTemplate(String(phone).replace(/\D/g, ''), name, {
      languageCode: templateLang(),
      bodyParams: bodyParams.map((value) => templateValue(value)),
      ...(withButtons ? { buttons: buttons.map((b) => ({ id: b.id })) } : {}),
      ...(!withButtons && templateHasLink(name) && linkParam != null ? { urlButton: linkParam } : {}),
      ...templateOptions(name),
    });
    return true;
  } catch (err) {
    console.warn(`[viewing] ${label}: template '${name}' failed for ${phone}, falling back to a session message: ${err.message}`);
    return false;
  }
}

/** What the customer is told the visit time is: the agreed instant, else their own words. */
function slotForTemplate(viewingRequest, agreedAt = null) {
  // A video visit says so with the time (services/visitMode.js): the approved
  // templates have no line of their own for it.
  return withVisitMode(
    (agreedAt && formatSlotFr(agreedAt, visitClock(viewingRequest))) || viewingRequest?.requested_time || 'À convenir',
    viewingRequest,
  );
}

/**
 * Lukka Place's own desk, copied on every viewing request so a request
 * against a listing with no attributed agent still reaches a human.
 *
 * No default. The obvious candidate is the central number in
 * NEXT_PUBLIC_WHATSAPP_NUMBER, and it is the wrong one: that IS this
 * engine's own WhatsApp sender, and a WABA number cannot message itself.
 * This has to be a real person's handset, so it is configured or it is
 * skipped — never guessed.
 *
 * Read at CALL TIME, not module load. It used to be a module-level const,
 * which meant pointing ops at a different handset — the on-call phone
 * changing, a number being corrected after a missed request — needed a full
 * `pm2 restart lukka-place-engine --update-env` rather than an env edit. Same
 * reasoning, and the same shape, as web/lib/otpBypass.js's otpBypassEnabled().
 */
function opsNumber() {
  // Normalised in one place (services/opsDesk.js): a local "08…" becomes 243….
  return require('./opsDesk').opsNumber();
}

/**
 * Said once at boot, because the alternative is finding out at 2am.
 *
 * Before this, an unset ops number announced itself only at the moment a
 * request ALSO failed to reach an agent — so a perfectly healthy-looking
 * deployment could be silently dropping the desk copy of every viewing
 * request, every decline survey and every closing price, and nothing said so
 * until the one case where both ends failed at once.
 */
function warnIfOpsUnconfigured() {
  if (opsNumber()) return false;
  console.warn(
    '[viewing] OPS_WHATSAPP_NUMBER is unset — nobody receives the desk copy of a viewing '
      + 'request, the decline survey or a captured closing price. A request on a listing with '
      + 'no verified agent will reach NOBODY.',
  );
  return true;
}

const SITE_URL = (process.env.PUBLIC_SITE_URL || 'https://lukkaplace.com').replace(/\/+$/, '');

function listingLink(listing, propertyId) {
  return listing?.slug ? `${SITE_URL}/listings/${listing.slug}` : `${SITE_URL}/listings/${propertyId}`;
}

/** Where the agent acts on it: their own dashboard's Visit Scheduler. */
function schedulerLink() {
  return `${SITE_URL}/compte/agent/visites`;
}

/**
 * What the listing is called in a message. `title` is already a full human
 * sentence ("2 chambres — Appartement à louer à Lingwala"), so it wins; the
 * reference and the bare id are the honest fallbacks when it is missing.
 */
function listingLabel(listing, propertyId) {
  if (listing?.title) return listing.title;
  if (listing?.reference) return `Réf: ${listing.reference}`;
  return `bien #${propertyId}`;
}

/**
 * "+243 82 112 29 37" is what a person dials; `243821122937` is what we
 * store. Printed with a leading '+' so the recipient can tap it.
 */
function displayPhone(waId) {
  const digits = String(waId || '').replace(/\D/g, '');
  return digits ? `+${digits}` : 'numéro inconnu';
}

/**
 * The one header every message from this module opens with, so a recipient
 * reads it as a Lukka Place system alert rather than a stranger's WhatsApp.
 *
 * It is the first line, not a signature at the bottom, because WhatsApp's
 * notification preview and chat list only ever show the opening characters —
 * branding below the fold is branding nobody sees before deciding whether to
 * open the message.
 */
/** The stamp on every message this module sends, agent- or customer-facing. */
const HEADER_BRAND = '🏠 [Lukka Place]';

const HEADER = `${HEADER_BRAND} Demande de visite`;

/**
 * The agent alert. Every fact the agent needs to answer yes or no is above
 * the fold — including the client's real phone number, so an agent who would
 * rather just call can, without opening anything.
 */
function agentMessage({ listing, lead, viewingRequest, propertyId }) {
  const lines = [
    HEADER,
    `📍 Bien: ${listingLabel(listing, propertyId)}`,
    `👤 Client: ${lead?.name || 'Non précisé'} (${displayPhone(lead?.wa_id)})`,
    `📅 Date souhaitée: ${viewingRequest?.requested_time || 'Non précisée'}`,
  ];
  if (isVideoVisit(viewingRequest)) lines.push(VIDEO_AGENT_LINE);
  if (placeLabel(listing || {})) lines.push(`🗺️ Lieu : ${placeLabel(listing)}`);
  // The portal link, spelled out: the buttons under this message answer it in
  // one tap, but an agent who wants the customer's details, or whose client
  // shows no buttons, needs to know where the request is waiting.
  lines.push('', `👉 Confirmer ou proposer une autre heure dans votre espace : ${schedulerLink()}`);
  // Agents often just WhatsApp the customer from their own phone, which we
  // cannot see (2026-11-07): the request then reads as unanswered and is
  // escalated while they are already talking. Say so where they decide.
  lines.push(
    '',
    "ℹ️ Vous écrivez ou appelez le client directement ? Répondez quand même ici : nous ne voyons pas vos échanges avec lui.",
  );
  lines.push('', listingLink(listing, propertyId));
  return lines.join('\n');
}

/**
 * The three response options, as tappable reply buttons.
 *
 * The id is the only part that carries meaning — it comes back verbatim on
 * the inbound webhook as `interactive.button_reply.id`, which is why it
 * embeds the request id rather than relying on "the most recent request from
 * this agent". An agent holding two open requests must be able to answer the
 * older one, and a tap that arrives a day late must still resolve to the
 * right row.
 *
 * Titles are within WhatsApp's 20-character limit (chakra.js enforces it).
 */
function viewingButtons(viewingRequestId) {
  return [
    { id: `${BUTTON_PREFIX.accept}:${viewingRequestId}`, title: '✅ Accepter' },
    { id: `${BUTTON_PREFIX.reschedule}:${viewingRequestId}`, title: '🕒 Autre créneau' },
    { id: `${BUTTON_PREFIX.decline}:${viewingRequestId}`, title: '❌ Décliner' },
  ];
}

const BUTTON_PREFIX = {
  accept: 'viewing_accept',
  reschedule: 'viewing_reschedule',
  decline: 'viewing_decline',
  // Confirming the concrete slot, once the agent has accepted.
  slotOk: 'viewing_slot_ok',
  slotEdit: 'viewing_slot_edit',
  // "Avez-vous déjà contacté le client ?" — the 2-hour check
  // (services/viewingSweeps.js).
  contactWa: 'viewing_contact_wa',
  contactCall: 'viewing_contact_call',
  contactNot: 'viewing_contact_not',
};

/**
 * The contact check's three answers. A separate message from the alert, not a
 * fourth button on it: WhatsApp allows three reply buttons per message, and
 * the alert's three are taken.
 */
function contactCheckButtons(viewingRequestId) {
  return [
    { id: `${BUTTON_PREFIX.contactWa}:${viewingRequestId}`, title: '💬 Oui, WhatsApp' },
    { id: `${BUTTON_PREFIX.contactCall}:${viewingRequestId}`, title: '📞 Oui, par appel' },
    { id: `${BUTTON_PREFIX.contactNot}:${viewingRequestId}`, title: '⏳ Pas encore' },
  ];
}

const CONTACT_CHECK_MENU = ['', 'Répondez :', '1️⃣ Oui, sur WhatsApp', '2️⃣ Oui, par appel', '3️⃣ Pas encore'].join('\n');

/** The typed answer to the contact check, in button order. */
const CONTACT_CHECK_BY_CHOICE = { 1: 'whatsapp', 2: 'phone', 3: null };

/** Button action -> direct_contact_channel; contact_not records nothing. */
const CONTACT_CHECK_BY_ACTION = { contact_wa: 'whatsapp', contact_call: 'phone', contact_not: null };

function contactCheckText({ listing, request, propertyId, withMenu = false }) {
  const lines = [
    `${HEADER_BRAND} Avez-vous déjà contacté le client ?`,
    '',
    `👤 Client: ${request?.lead_name || 'Non précisé'} (${displayPhone(request?.lead_wa_id)})`,
    `📍 Bien: ${listingLabel(listing, propertyId)}`,
    '',
    "Si vous lui avez écrit ou l'avez appelé depuis votre téléphone, dites-le-nous : "
      + 'nous ne voyons pas ces échanges, et sans votre réponse la demande est signalée comme sans suite.',
  ];
  if (withMenu) lines.push(CONTACT_CHECK_MENU);
  return lines.join('\n');
}

const CONTACT_RECORDED_TEXT = [
  `${HEADER_BRAND} Merci, c'est noté : vous êtes en contact avec le client. 🙏`,
  '',
  `Quand la visite est fixée, confirmez-la dans votre espace : ${SITE_URL}/compte/agent/demandes?tab=visites`,
].join('\n');

const CONTACT_NOT_YET_TEXT =
  `${HEADER_BRAND} Merci. Le client attend votre réponse : répondez à sa demande ci-dessous, ou contactez-le directement.`;

/**
 * "Is this the right time?", asked only when we could parse a real slot out
 * of what the customer wrote.
 *
 * One tap in the common case. The alternative — making every agent type a
 * date after every accept — puts a mandatory round trip on the single action
 * we most want them to complete, and an agent who abandons it leaves the
 * check-in with nothing to fire from.
 */
function slotConfirmButtons(viewingRequestId) {
  return [
    { id: `${BUTTON_PREFIX.slotOk}:${viewingRequestId}`, title: '✅ Confirmer' },
    { id: `${BUTTON_PREFIX.slotEdit}:${viewingRequestId}`, title: '✏️ Autre heure' },
  ];
}

/**
 * The same three options written out, for when buttons aren't available.
 *
 * Not decoration. Two separate things can take the buttons away: this
 * account's Chakra plan may not forward interactive payloads at all (not
 * something this repo can assert either way), and an agent on a client that
 * renders them poorly still has to be able to answer. Everything downstream
 * accepts a typed "1"/"2"/"3" exactly as it accepts a tap, so the loop
 * closes either way.
 */
function buttonFallbackText() {
  return [
    '',
    'Répondez :',
    '1️⃣ Accepter',
    '2️⃣ Proposer un autre créneau',
    '3️⃣ Décliner',
  ].join('\n');
}

/**
 * The desk copy. Says out loud whether the agent was reached, because that
 * is the single thing whoever reads it needs to decide whether to act: an
 * unattributed listing means nobody else was told.
 */
function opsMessage({ listing, lead, viewingRequest, propertyId, agentNotified, agentSkipReason }) {
  const lines = [
    HEADER,
    '',
    `• Bien : ${listingLabel(listing, propertyId)} (#${propertyId})`,
  ];
  if (placeLabel(listing || {})) lines.push(`• Lieu : ${placeLabel(listing)}`);
  lines.push(`• Client : ${lead?.name || 'Non précisé'} (${displayPhone(lead?.wa_id)})`);
  if (viewingRequest?.requested_time) lines.push(`• Créneau souhaité : ${withVisitMode(viewingRequest.requested_time, viewingRequest)}`);
  else if (isVideoVisit(viewingRequest)) lines.push(`• ${withVisitMode('', viewingRequest)}`);
  lines.push(
    '',
    agentNotified
      ? `Agent prévenu : ${listing?.agent_name || `#${listing?.agent_id}`}`
      : `⚠️ Agent NON prévenu (${agentSkipReason}) — à traiter manuellement.`,
    listingLink(listing, propertyId),
  );
  return lines.join('\n');
}

/**
 * Template-first only when a template name is actually configured; session
 * message otherwise, and as the fallback either way. Mirrors
 * leadDispatch.js's posture — a template failure is far more often "not
 * approved yet" than "this number is unreachable".
 *
 * @returns {Promise<'template'|'session'>} the channel that was accepted.
 */
async function send(phone, text, templateParams, buttons = null, linkParam = null) {
  const TEMPLATE_NAME = templateName();
  if (TEMPLATE_NAME && templateParams) {
    try {
      const image = templateImage();
      const withButtons = Boolean(buttons) && templateHasButtons(TEMPLATE_NAME);
      await chakra.sendTemplate(phone, TEMPLATE_NAME, {
        languageCode: templateLang(),
        bodyParams: templateParams,
        ...(image ? { headerImage: image } : {}),
        ...(withButtons ? { buttons: buttons.map((b) => ({ id: b.id })) } : {}),
        ...(!withButtons && templateHasLink(TEMPLATE_NAME) && linkParam != null ? { urlButton: linkParam } : {}),
        ...(templateSender() ? { sender: templateSender() } : {}),
      });
      return withButtons ? 'template-buttons' : 'template';
    } catch (templateErr) {
      console.warn(
        `[viewing] template '${TEMPLATE_NAME}' failed for ${phone}, falling back to a session message: ${templateErr.message}`,
      );
    }
  }

  if (buttons) {
    try {
      await chakra.sendInteractiveButtons(phone, text, buttons);
      return 'buttons';
    } catch (buttonErr) {
      // Falls through to the numbered text, which every handler accepts.
      console.warn(
        `[viewing] interactive buttons failed for ${phone}, falling back to a numbered text: ${buttonErr.message}`,
      );
      await chakra.sendWhatsAppMessage(phone, `${text}\n${buttonFallbackText()}`, { previewUrl: true });
      return 'session-numbered';
    }
  }

  await chakra.sendWhatsAppMessage(phone, text, { previewUrl: true });
  return 'session';
}

/**
 * The agent's WhatsApp alert for a new viewing request, with the reply claim
 * that lets a typed answer ("1", "ok je confirme") resolve to this request.
 * Used directly when the agent has no app, and by pushNotify's late copy.
 *
 * @returns {Promise<string>} the channel that was accepted.
 */
async function sendViewingAlertWhatsApp({ phone, text, templateParams, viewingRequestId }) {
  const channel = await send(
    phone,
    text,
    templateParams,
    viewingRequestId ? viewingButtons(viewingRequestId) : null,
    viewingRequestId ?? null,
  );
  // A tapped button carries the request id; a typed "1" does not. When
  // the buttons didn't go out, claim this agent's next message for this
  // specific request so the numbered reply still resolves.
  // 'buttons' too: an agent who TYPES "ok je confirme" under the
  // interactive alert instead of tapping must not land in intake
  // (2026-11-09 gap analysis — the same loss as request #19).
  if ((channel === 'session-numbered' || channel === 'buttons') && viewingRequestId) {
    dbService.setPendingAgentAction({
      waId: phone,
      kind: PENDING_KINDS.viewingResponse,
      viewingRequestId,
    });
  }
  // A template alert carries no answer buttons, so an agent who replies on
  // WhatsApp types it ("ok je confirme"). Claim their next message for
  // this request too, or it reaches listing intake and is lost.
  if ((channel === 'template' || channel === 'template-buttons') && viewingRequestId) {
    try {
      dbService.setPendingAgentAction({
        waId: phone,
        kind: PENDING_KINDS.viewingAlert,
        viewingRequestId,
      });
    } catch (err) {
      console.error(`[viewing] pending reply claim for request #${viewingRequestId} failed: ${err.message}`);
    }
  }
  return channel;
}

/**
 * pushNotify's late WhatsApp copy: only while the request still waits for
 * this agent (not answered from the app, not reassigned, not closed).
 */
async function sendViewingAlertFallback(data = {}) {
  const request = data.viewingRequestId ? dbService.getViewingRequest(data.viewingRequestId) : null;
  if (!request) return 'skipped: request not found';
  if (request.status !== 'PENDING') return `skipped: request is ${request.status}`;
  if (data.agentId != null && request.agent_id != null && String(request.agent_id) !== String(data.agentId)) {
    return 'skipped: reassigned to another agent';
  }
  const channel = await sendViewingAlertWhatsApp(data);
  return `sent via ${channel}`;
}

/**
 * Tell the listing's agent — and Lukka Place's desk — that somebody asked to
 * visit. Safe to await or to fire and forget; never throws.
 *
 * @param {Object} params
 * @param {Object} params.viewingRequest A real `viewing_requests` row.
 * @param {Object} params.lead           Its parent `leads` row (carries wa_id + name).
 * @param {number|string} [params.propertyId] Defaults to the row's own property_id.
 * @returns {Promise<{agentNotified: boolean, opsNotified: boolean, reason?: string}>}
 */
async function notifyViewingRequest({
  viewingRequest,
  lead,
  propertyId,
  // Admin overrides (reassign / nudge) — see reassignViewing and
  // nudgeViewingAgent below. A normal creation passes none of these.
  agentOverride = null,
  notifyOpsCopy = true,
  recordRouting = true,
  reassign = false,
} = {}) {
  const id = propertyId ?? viewingRequest?.property_id ?? null;

  // A viewing request with no property is the assistant's "I'd like to see
  // something" before a listing was chosen. There is no agent to tell.
  if (!id) {
    console.log(`[viewing] request #${viewingRequest?.id} has no property — nobody to notify`);
    return { agentNotified: false, opsNotified: false, reason: 'no-property' };
  }

  // getListingContactById catches its own query errors and returns null, but
  // the pool it builds first can throw outside that try (a malformed DB_HOST,
  // say). This function promises never to throw, so the lookup is guarded
  // here too rather than trusting the callee's internal posture — caught by
  // scripts/verify-pipeline.js §20, which stubs a throwing lookup.
  let listing = null;
  try {
    listing = await propertyRepository.getListingContactById(id);
  } catch (err) {
    console.error(`[viewing] listing lookup for property #${id} failed: ${err.message}`);
  }

  // An admin-chosen agent stands in for the listing's own one.
  if (listing && agentOverride) listing = withAgent(listing, agentOverride);

  // A demo customer (services/demoAccounts.js) visits with the paired demo
  // agent, never the listing's real one, and the desk gets no copy.
  if (listing && !agentOverride && require('./demoAccounts').isDemoPhone(lead?.wa_id)) {
    const demoAgent = await require('./demoAccounts').pairedAgentContact(lead.wa_id);
    listing = withAgent(listing, demoAgent);
    notifyOpsCopy = false;
  }

  // Same gate as services/postgres.js's resolveAgentId and
  // agentOnboarding's identifySender, for the same reason: an unverified
  // number is a claim somebody typed, not a confirmed destination. Plus the
  // team's direct-routing switch — see propertyRepository.directRoutingBlocker.
  let agentSkipReason = null;
  if (!listing) agentSkipReason = 'listing introuvable ou non approuvée';
  else agentSkipReason = propertyRepository.directRoutingBlocker(listing);

  let agentNotified = false;
  if (!agentSkipReason) {
    try {
      const agentPhone = String(listing.agent_phone).replace(/\D/g, '');
      const whatsapp = {
        phone: agentPhone,
        text: agentMessage({ listing, lead, viewingRequest, propertyId: id }),
        templateParams: [
          listing.agent_name || 'Agent',
          lead?.name || 'Non précisé',
          listingLabel(listing, id),
          // demande_visite_agent_v3's date/time variable carries the mode too.
          withVisitMode(viewingRequest?.requested_time || 'Non précisé', viewingRequest),
        ],
        viewingRequestId: viewingRequest?.id ?? null,
        agentId: listing.agent_id ?? null,
      };
      // The app first (services/pushNotify.js); WhatsApp now when the agent
      // has no app, and again if the push sits unread past PUSH_FALLBACK_MIN
      // (the 15-minute SLA leaves no room to wait longer).
      const outcome = await pushNotify.pushFirst({
        agentId: listing.agent_id,
        phone: agentPhone,
        kind: 'viewing_request',
        refId: viewingRequest?.id,
        title: isVideoVisit(viewingRequest) ? 'Nouvelle visite par appel vidéo' : 'Nouvelle demande de visite',
        body: `${lead?.name || 'Un client'} souhaite visiter ${listingLabel(listing, id)}`
          + (viewingRequest?.requested_time ? ` — ${withVisitMode(viewingRequest.requested_time, viewingRequest)}` : '')
          + '. Répondez dans les 15 minutes.',
        url: viewingRequest?.id ? `/compte/agent/demandes?visite=${viewingRequest.id}` : '/compte/agent/demandes',
        urgent: Boolean(viewingRequest?.id),
        fallback: viewingRequest?.id ? whatsapp : null,
        sendWhatsApp: () => sendViewingAlertWhatsApp(whatsapp),
      });
      const channel = outcome.pushed ? 'push' : outcome.whatsapp;
      agentNotified = true;
      console.log(
        `[viewing] request #${viewingRequest?.id} (property #${id}) -> agent #${listing.agent_id} accepted via ${channel}`,
      );
    } catch (err) {
      agentSkipReason = `échec de l'envoi : ${err.message}`;
      console.error(`[viewing] notifying agent #${listing.agent_id} for request #${viewingRequest?.id} failed: ${err.message}`);
    }
  } else {
    console.warn(`[viewing] request #${viewingRequest?.id} (property #${id}) — agent not notified: ${agentSkipReason}`);
  }

  // Which path this request actually took — the fact /admin/viewings filters
  // on. Recorded from what happened, not from what the listing page offered:
  // a verified agent whose alert failed to send is CENTRAL_FALLBACK.
  const routingType = agentNotified ? 'DIRECT_WA' : 'CENTRAL_FALLBACK';
  if (viewingRequest?.id) {
    if (recordRouting) {
      try {
        dbService.setViewingRouting(viewingRequest.id, {
          agentId: listing?.agent_id ?? null,
          routingType,
          commune: listing?.commune ?? null,
        });
      } catch (err) {
        console.error(`[viewing] routing record for request #${viewingRequest.id} failed: ${err.message}`);
      }
    }
    if (agentNotified) {
      await agentPerformance.logLeadDispatched({
        agentId: listing.agent_id,
        listingId: id,
        viewingRequestId: viewingRequest.id,
        // A reassigned agent's clock starts now, not at the original request.
        leadTimestamp: reassign ? new Date().toISOString() : viewingRequest.created_at,
        reassign,
      });
    }
  }

  let opsNotified = false;
  const ops = notifyOpsCopy ? opsNumber() : null;
  if (ops) {
    try {
      // {{1}} says whether an agent was actually reached, which is the first
      // thing the desk needs to know about a request.
      const asTemplate = await sendLifecycleTemplate(ops, {
        kind: 'desk',
        bodyParams: [
          agentNotified ? listing?.agent_name || 'Agent prévenu' : 'Aucun agent prévenu',
          lead?.name,
          listingLabel(listing, id),
          viewingRequest?.requested_time ? withVisitMode(viewingRequest.requested_time, viewingRequest) : viewingRequest?.requested_time,
        ],
        linkParam: viewingRequest?.id,
      }, 'ops copy');
      if (!asTemplate) {
        await chakra.sendWhatsAppMessage(
          ops,
          opsMessage({ listing, lead, viewingRequest, propertyId: id, agentNotified, agentSkipReason }),
          { previewUrl: true },
        );
      }
      opsNotified = true;
    } catch (err) {
      console.error(`[viewing] ops copy for request #${viewingRequest?.id} failed: ${err.message}`);
    }
  } else if (!agentNotified && notifyOpsCopy) {
    // The one combination where a request reaches nobody at all. Worth a
    // louder line than the per-recipient warnings above, because it is the
    // state the visitor's "l'agent vous répondra" is silently false in.
    console.error(
      `[viewing] request #${viewingRequest?.id} (property #${id}) reached NOBODY — ` +
        `no agent (${agentSkipReason}) and OPS_WHATSAPP_NUMBER is unset`,
    );
  }

  // The customer's app: "request sent" (services/customerAlerts.js, push only).
  // Only on a new request — a reassignment tells them its own way.
  if (!reassign && recordRouting && viewingRequest?.id) {
    // eslint-disable-next-line global-require
    require('./customerAlerts').notifyVisitRequested({ viewingRequest, lead, listingLabel: listing ? listingLabel(listing, id) : null });
  }

  return { agentNotified, opsNotified, routingType, reason: agentSkipReason || undefined };
}

/** The listing row with a different agent's contact fields laid over it. */
function withAgent(listing, agent) {
  return {
    ...listing,
    agent_id: agent?.agent_id ?? null,
    agent_phone: agent?.agent_phone ?? null,
    phone_verified_at: agent?.phone_verified_at ?? null,
    direct_routing_enabled: agent?.direct_routing_enabled,
    agent_name: agent?.agent_name ?? null,
  };
}

/**
 * Admin override: hand a viewing request to a different, verified agent and
 * alert them with the same three buttons.
 *
 * The chosen agent has to pass the same directRoutingBlocker gate as any
 * automatic alert — an admin picking a name from a list is not proof that the
 * person holds the number, and messaging an unverified one would tell a
 * stranger who wants to visit a property.
 *
 * @returns {Promise<{ok: boolean, reason?: string, agentNotified?: boolean}>}
 */
async function reassignViewing(viewingRequestId, agentId) {
  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  if (!request) return { ok: false, reason: 'unknown-request' };
  if (!request.property_id) return { ok: false, reason: 'no-property' };

  let agent = null;
  try {
    agent = await propertyRepository.getAgentContactById(agentId);
  } catch (err) {
    console.error(`[viewing] reassign lookup for agent #${agentId} failed: ${err.message}`);
  }
  const blocker = agent ? propertyRepository.directRoutingBlocker(agent) : 'agent introuvable';
  if (blocker) return { ok: false, reason: blocker };

  // Demo accounts never cross over: a demo customer's visit stays with the
  // paired demo agent, and a real customer's never goes to a demo agent.
  const demoAccounts = require('./demoAccounts');
  const demoLead = demoAccounts.isDemoPhone(request.lead_wa_id);
  if (demoLead || demoAccounts.isDemoPhone(agent.agent_phone)) {
    const pair = demoLead ? await demoAccounts.getPairByPhone(request.lead_wa_id) : null;
    if (!pair || pair.agentId !== Number(agent.agent_id)) {
      return { ok: false, reason: 'compte démo : une visite démo reste avec son agent démo' };
    }
  }

  dbService.reassignViewingRequest(request.id, agent.agent_id);
  const updated = dbService.getViewingRequestWithLead(request.id);
  const result = await notifyViewingRequest({
    viewingRequest: updated,
    lead: dbService.getLead(updated.lead_row_id),
    agentOverride: agent,
    recordRouting: false,
    reassign: true,
  });
  console.log(
    `[viewing] request #${request.id} REASSIGNED to agent #${agent.agent_id} — notified: ${result.agentNotified}`,
  );
  // eslint-disable-next-line global-require
  require('./customerAlerts').notifyVisitChanged(updated, 'reassigned', { agentName: agent.agent_name || null });
  return { ok: true, agentId: agent.agent_id, agentNotified: result.agentNotified, reason: result.reason };
}

/**
 * Re-engagement ping: send the current agent the alert again, buttons and
 * all. Agent only — ops already has the desk copy, and a nudge that also
 * re-pinged ops would train them to ignore the channel.
 */
async function nudgeViewingAgent(viewingRequestId) {
  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  if (!request) return { ok: false, reason: 'unknown-request' };
  if (!request.property_id) return { ok: false, reason: 'no-property' };

  let agentOverride = null;
  if (request.reassigned_at && request.agent_id) {
    agentOverride = await propertyRepository.getAgentContactById(request.agent_id).catch(() => null);
    if (!agentOverride) return { ok: false, reason: 'agent introuvable' };
  }
  const result = await notifyViewingRequest({
    viewingRequest: request,
    lead: dbService.getLead(request.lead_row_id),
    agentOverride,
    notifyOpsCopy: false,
    recordRouting: false,
  });
  return { ok: result.agentNotified, agentNotified: result.agentNotified, reason: result.reason };
}

/**
 * Fire-and-forget wrapper for the two creation paths, same shape and same
 * reasoning as leadDispatch.js's dispatchLeadInBackground: the row is
 * committed first, and a slow or failing WhatsApp API must never hold open
 * the response the visitor is waiting on.
 */
function notifyViewingRequestInBackground(params) {
  setImmediate(() => {
    notifyViewingRequest(params).catch((err) => {
      console.error(`[viewing] unhandled failure for request #${params?.viewingRequest?.id}: ${err.message}`);
    });
  });
}


// ===========================================================================
// THE AGENT FEEDBACK LOOP
//
// Everything above sends the agent one alert. Everything below handles what
// they do with it: accept, propose another slot, or decline — and, when they
// decline because the property is gone, capture the closing price and get the
// customer three real alternatives instead of a dead end.
//
// TWO WAYS IN, ONE SET OF HANDLERS
// A tapped button arrives as `interactive.button_reply.id` and carries the
// request id inside it. A typed "1" does not, so the numbered fallback claims
// the sender's next message via db.setPendingAgentAction — the same mechanism
// the survey and the reschedule prompt use. Either route ends in the same
// three functions, so nothing has to care which one the agent used.
//
// AUTHORISATION
// A button id is a guessable string (`viewing_accept:3`). Every handler
// re-resolves the listing's real agent from Postgres and refuses a sender who
// isn't them, so a stranger cannot confirm, reschedule or kill somebody
// else's viewing by typing an id. The pending-action path is safe by
// construction — the row is keyed by the wa_id we sent the question to.
// ===========================================================================

const dbService = require('./db');

/** Pending-question kinds. See services/db.js's pending_agent_actions table. */
const PENDING_KINDS = {
  viewingResponse: 'VIEWING_RESPONSE',
  declineReason: 'DECLINE_REASON',
  reschedule: 'RESCHEDULE_TIME',
  closingPrice: 'CLOSING_PRICE',
  // A figure read out of a sentence (or by the model) and read back to the
  // agent; pending_agent_actions.amount holds it until they say OUI.
  closingPriceConfirm: 'CLOSING_PRICE_CONFIRM',
  // Asked after an accept when the customer's wording carried no parseable
  // slot ("je suis disponible cette semaine"), so the check-in has a real
  // instant to count from rather than a guess.
  scheduleTime: 'SCHEDULE_TIME',
  // "Avez-vous déjà contacté le client ?" when its buttons did not go out.
  contactCheck: 'CONTACT_CHECK',
  // The alert went out as a Meta TEMPLATE, whose only button is a link: the
  // agent never saw Accepter / Autre créneau / Décliner. Their next WhatsApp
  // message is still about this visit (2026-11-09, request #19) — see
  // handleAgentTextReply.
  viewingAlert: 'VIEWING_ALERT',
};

/**
 * Words that say "yes, the visit is on" — and nothing else. A message counts
 * only when EVERY word in it is one of these or a filler word, at least one is
 * a real yes, and none is a negation: "ok je confirme" and "c'est bon pour la
 * visite" accept, "pas possible", "déjà loué" or "ok mais demain" do not.
 * Anything else is unclear, and an unclear answer is asked again rather than
 * guessed — the customer is messaged on an accept.
 */
const ACCEPT_WORDS = new Set([
  'ok', 'okay', 'oki', 'oui', 'yes', 'accord', 'dac', 'daccord',
  'confirme', 'confirmee', 'confirmer', 'confirmons', 'accepte', 'acceptee', 'accepter',
  'valide', 'validee', 'entendu', 'disponible', 'dispo', 'marche',
]);
const ACCEPT_FILLER = new Set([
  'je', 'j', 'vous', 'nous', 'la', 'le', 'l', 'les', 'pour', 'visite', 'client', 'cliente',
  'c', 'est', 'ca', 'cela', 'bon', 'bien', 'merci', 'bonjour', 'bonsoir', 'monsieur', 'madame',
  'mr', 'mme', 'suis', 'sommes', 'd', 'de', 'du', 'et', 'parfait', 'super', 'tres', 'top',
  'recu', 'demande', 'rdv', 'rendez', 'vous', 'boss', 'chef', 'cher', 'chere',
]);
const ACCEPT_NEGATIONS = new Set([
  'pas', 'non', 'ne', 'n', 'plus', 'jamais', 'deja', 'loue', 'louee', 'vendu', 'vendue',
  'indisponible', 'occupe', 'occupee', 'mais', 'sauf', 'annule', 'annuler', 'autre',
]);

function isPlainAccept(text) {
  const raw = String(text || '');
  if (raw.length > 80) return false;
  const thumbs = /👍|✅|👌/u.test(raw);
  const words = fold(raw).split(/[^a-z]+/).filter(Boolean);
  if (words.length > 12) return false;
  if (/\d/.test(raw)) return false;
  // "c'est bon" is a yes; "bon" alone is not.
  let yes = thumbs || words.some((w, i) => w === 'bon' && words[i - 1] === 'est');
  for (const word of words) {
    if (ACCEPT_NEGATIONS.has(word)) return false;
    if (ACCEPT_WORDS.has(word)) yes = true;
    else if (!ACCEPT_FILLER.has(word)) return false;
  }
  return yes;
}

const DECLINE_REASONS = {
  1: 'Bien déjà loué / vendu',
  2: 'Non disponible aux dates demandées',
  3: 'Autre raison',
};

/**
 * The survey answers as viewing_requests.decline_reason_code. The agent's
 * three options stay as they are; PRICE_TOO_HIGH / LOCATION_DESELECTED /
 * TERMS_UNACCEPTABLE are customer reasons and are collected from the customer
 * (services/viewingSweeps.js), never put in an agent's mouth.
 */
const AGENT_DECLINE_REASON_CODES = {
  1: 'PROPERTY_NO_LONGER_AVAILABLE',
  2: 'OTHER',
  3: 'OTHER',
};

/** Strip accents and case so "déjà loué" and "deja loue" match alike. */
function fold(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/**
 * `viewing_accept:3` -> { action: 'accept', viewingRequestId: 3 }.
 * Anything else is null, so an unrelated button from some other feature is
 * left alone rather than swallowed.
 */
function parseViewingButtonId(replyId) {
  const match = /^viewing_(accept|reschedule|decline|slot_ok|slot_edit|contact_wa|contact_call|contact_not):(\d+)$/.exec(
    String(replyId || '').trim(),
  );
  if (!match) return null;
  return { action: match[1], viewingRequestId: Number.parseInt(match[2], 10) };
}

/**
 * A typed answer to a numbered question: "1", "1.", "1️⃣", "un", and the
 * words themselves.
 *
 * Returns null for anything else ON PURPOSE — every caller then falls through
 * and lets the message be processed normally, exactly as the sale-price
 * follow-up in routes/webhook.js does ("Anything else is not an answer to our
 * question"). Swallowing an unrecognised reply would turn a real listing into
 * a lost message.
 */
function parseNumberedChoice(text) {
  const raw = fold(text)
    // 1️⃣ is U+0031 U+FE0F U+20E3 — drop the variation selector and the
    // keycap so it folds down to a plain "1".
    .replace(/[️⃣]/g, '')
    .replace(/[.)\]]+$/, '')
    .trim();
  if (/^[123]$/.test(raw)) return Number.parseInt(raw, 10);
  if (/^(un|one)$/.test(raw)) return 1;
  if (/^(deux|two)$/.test(raw)) return 2;
  if (/^(trois|three)$/.test(raw)) return 3;
  return null;
}

/**
 * The decline survey's own answer parser, accepting the words an agent
 * actually types instead of the digit we asked for.
 *
 * Ordered most-specific-first: "pas disponible" must not be read as reason 1
 * just because it contains no "loue", and "deja loue" must win over a bare
 * "autre" appearing later in the same sentence.
 */
function parseDeclineReason(text) {
  const numbered = parseNumberedChoice(text);
  if (numbered) return numbered;

  const raw = fold(text);
  if (!raw) return null;
  if (/\b(deja\s+)?(loue|louee|vendu|vendue|pris|prise|occupe|occupee)\b/.test(raw)) return 1;
  if (/(pas|non|plus)\s+(dispo|disponible)|indisponible|autre\s+date|pas\s+libre/.test(raw)) return 2;
  if (/^autre/.test(raw) || /autre\s+raison/.test(raw)) return 3;
  return null;
}

/**
 * "700$", "700 $", "1 200", "1.200 USD" -> a positive integer.
 *
 * Deliberately duplicated from routes/webhook.js's parseSalePrice rather than
 * imported: that module requires this one, so importing back would be a
 * require cycle. The two must stay in agreement — change one, change the
 * other. Same rule the geocoding landmark check documents for its own
 * duplicate in scripts/geocode-listings.js.
 */
function parseClosingPrice(text) {
  const raw = String(text || '').trim();
  const match = /^([\d][\d\s.,]*)\s*(?:\$|usd|dollars?)?$/i.exec(raw);
  if (!match) return null;
  const digits = match[1].replace(/[\s.,]/g, '');
  if (!digits) return null;
  const amount = Number.parseInt(digits, 10);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

/** "passer", "non", "skip" — declining to state the closing price. */
function isPriceDeclined(text) {
  return /^(?:passer?|non|no|skip|prefere?\s*pas|pas\s*maintenant)[\s!.]*$/.test(fold(text));
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const DECLINE_SURVEY_TEXT = [
  `${HEADER_BRAND} Merci. Pour nous aider à garder le site à jour :`,
  '',
  'Pourquoi déclinez-vous cette visite ?',
  '1️⃣ Bien déjà loué / vendu',
  '2️⃣ Non disponible aux dates demandées',
  '3️⃣ Autre raison',
].join('\n');

const CLOSING_PRICE_ASK =
  '📊 Super ! Quel a été le prix final conclu (en USD) ? (Exemple: 700)\n\n' +
  'Répondez _passer_ si vous préférez ne pas le communiquer.';

const CLOSING_PRICE_THANKS = `${HEADER_BRAND} Merci, la transaction est enregistrée. 🎉`;

const CLOSING_PRICE_USD_ONLY =
  `${HEADER_BRAND} Merci ! Pouvez-vous nous donner le montant en dollars (USD) ? (Exemple: 700)`;

const CLOSING_PRICE_REASK =
  `${HEADER_BRAND} D'accord — quel a été le montant exact conclu, en USD ? (Exemple: 700)`;

/** A figure we read out of a sentence, read back before anything is written. */
function closingPriceConfirmText(amount) {
  return [
    `${HEADER_BRAND} Nous avons compris : ${priceExtraction.formatUsd(amount)}.`,
    '',
    'Répondez *OUI* pour confirmer, ou envoyez le bon montant.',
  ].join('\n');
}

/** The receipt: the figure, and — when the listing had an asking price — the real gap. */
function closingPriceThanksText(amount, listPrice, delta) {
  const lines = [CLOSING_PRICE_THANKS, `💰 Prix conclu : ${priceExtraction.formatUsd(amount)}`];
  if (listPrice != null && delta?.deltaPct != null) {
    lines.push(
      `🏷️ Prix affiché : ${priceExtraction.formatUsd(listPrice)} (écart : ${priceExtraction.formatPct(delta.deltaPct)})`,
    );
  }
  return lines.join('\n');
}
const CLOSING_PRICE_SKIPPED =
  `${HEADER_BRAND} Très bien — le bien reste retiré des recherches. Merci de nous avoir prévenus ! 🙌`;
const RESCHEDULE_ASK =
  `${HEADER_BRAND} Quel créneau proposez-vous ? Répondez avec la date et l'heure ` +
  "(ex. _samedi 14h_) et nous le transmettons au client.";
const DECLINE_THANKS = `${HEADER_BRAND} C'est noté, merci de votre réponse. 🙏`;
const SCHEDULE_ASK =
  `${HEADER_BRAND} À quelle date et à quelle heure exactement ? ` +
  'Répondez par exemple _demain 14h_ ou _samedi matin_.';

/** The parsed slot, read back for a one-tap confirmation. */
function slotConfirmText(iso, clock = {}) {
  return [
    `${HEADER_BRAND} Confirmons l'heure`,
    '',
    // Always the full date, never "demain" — this message can be read a day
    // after it was sent, and "demain" would then confirm the wrong day.
    `📅 ${formatSlotFr(iso, clock) || iso}`,
    '',
    "C'est bien cela ?",
  ].join('\n');
}

function slotAgreedText(iso, clock = {}) {
  return [
    `${HEADER_BRAND} Créneau enregistré ✅`,
    `📅 ${formatSlotFr(iso, clock) || iso}`,
    '',
    'Nous demanderons au client comment la visite s\'est passée juste après.',
  ].join('\n');
}

/** The agent's own confirmation that their tap registered. */
function acceptedAgentText(listing, viewingRequest, propertyId) {
  return [
    `${HEADER_BRAND} Visite confirmée ✅`,
    `📍 ${listingLabel(listing, propertyId)}`,
    `📅 ${viewingRequest?.requested_time || 'Créneau à convenir'}`,
    ...(isVideoVisit(viewingRequest) ? [VIDEO_AGENT_LINE] : []),
    '',
    'Le client vient d\'être prévenu sur WhatsApp.',
    schedulerLink(),
  ].join('\n');
}

/**
 * `agreedAt` is the instant the agent picked on the dashboard. When there is
 * one it is what the customer is told — the agent may have moved "samedi
 * matin" to 10h30, and echoing the customer's own phrase back would hide that.
 */
function tenantAcceptedText(listing, viewingRequest, propertyId, agreedAt = null) {
  const label = listing?.reference ? `Réf: ${listing.reference}` : listingLabel(listing, propertyId);
  const lines = [
    `${HEADER_BRAND} Bonne nouvelle !`,
    '',
    `L'agent a confirmé votre visite pour ${label}.`,
  ];
  const agreed = agreedAt ? formatSlotFr(agreedAt, visitClock(viewingRequest, listing)) : null;
  if (agreed) lines.push(`📅 Créneau : ${agreed}`);
  else if (viewingRequest?.requested_time) lines.push(`📅 Créneau : ${viewingRequest.requested_time}`);
  if (isVideoVisit(viewingRequest)) lines.push(VIDEO_CUSTOMER_LINE);
  if (listing?.agent_name) lines.push(`👤 Agent : ${listing.agent_name}`);
  if (listing?.agent_phone) lines.push(`📞 ${displayPhone(listing.agent_phone)}`);
  if (isVideoVisit(viewingRequest)) lines.push('', VIDEO_PAYMENT_WARNING);
  lines.push('', listingLink(listing, propertyId));
  return lines.join('\n');
}

function tenantRescheduleText(listing, proposedTime, propertyId) {
  return [
    `${HEADER_BRAND} L'agent propose un autre créneau`,
    '',
    `📍 ${listingLabel(listing, propertyId)}`,
    `📅 Nouvelle proposition : ${proposedTime}`,
    '',
    'Ce créneau vous convient-il ? Répondez avec un bouton ci-dessous.',
    listingLink(listing, propertyId),
  ].join('\n');
}

/** The three customer messages as template descriptors (sendLifecycleTemplate). */
function confirmedTemplate(listing, viewingRequest, propertyId, agreedAt = null) {
  return {
    kind: 'confirmed',
    bodyParams: [listingLabel(listing, propertyId), slotForTemplate(viewingRequest, agreedAt), listing?.agent_name || 'votre agent'],
    linkParam: viewingRequest?.id,
  };
}

function proposalTemplate(listing, viewingRequest, propertyId, proposedTime) {
  return {
    kind: 'proposal',
    bodyParams: [listingLabel(listing, propertyId), proposedTime],
    linkParam: viewingRequest?.id,
  };
}

function unavailableTemplate(listing, viewingRequest, propertyId, reason) {
  return {
    kind: 'unavailable',
    bodyParams: [listingLabel(listing, propertyId), slotForTemplate(viewingRequest), reason],
    linkParam: viewingRequest?.id,
  };
}

/**
 * The customer's recovery path. Real alternatives or an honest apology —
 * never an empty "here are 3 listings:" followed by nothing.
 */
function tenantAlternativesText(alternatives, opening = 'Bonjour, l\'agent n\'est pas disponible pour ce bien actuellement.') {
  const lines = [opening];
  if (alternatives.length) {
    lines.push('', `Voici ${alternatives.length} logement${alternatives.length > 1 ? 's' : ''} similaire${alternatives.length > 1 ? 's' : ''} disponible${alternatives.length > 1 ? 's' : ''} immédiatement à proximité :`, '');
    for (const alt of alternatives) {
      const price = Number.isFinite(Number(alt.price)) ? ` — ${Number(alt.price).toLocaleString('fr-FR')} $` : '';
      lines.push(`📍 ${alt.title || `Bien #${alt.id}`}${price}`);
      lines.push(listingLink(alt, alt.id));
      lines.push('');
    }
  } else {
    lines.push('', "Nous n'avons pas d'équivalent disponible à l'instant, mais nous vous prévenons dès qu'un bien correspondant est publié.");
  }
  lines.push('Répondez à ce message pour affiner votre recherche.');
  return lines.join('\n');
}

/**
 * The customer's side of an agent calling off a visit that was already agreed.
 * No alternatives here, deliberately: that recovery belongs to DECLINED, and
 * cancelling a confirmed visit is a different fact (root CLAUDE.md, "Status
 * vocabulary"). The customer is pointed back to us to re-plan instead.
 */
function tenantCancelledText(listing, viewingRequest, propertyId) {
  const label = listing?.reference ? `Réf: ${listing.reference}` : listingLabel(listing, propertyId);
  const lines = [
    `${HEADER_BRAND} Visite annulée`,
    '',
    `L'agent a dû annuler votre visite pour ${label}.`,
  ];
  if (viewingRequest?.requested_time) lines.push(`📅 Créneau prévu : ${viewingRequest.requested_time}`);
  lines.push(
    '',
    'Répondez à ce message : nous vous aidons à fixer un autre créneau ou à trouver un bien similaire.',
    listingLink(listing, propertyId),
  );
  return lines.join('\n');
}

/**
 * The desk's copy of a decline or cancellation given on the dashboard. Unlike
 * the WhatsApp decline, no reason survey follows, so this is the only moment
 * ops hears about it — and it says plainly whether the customer was reached.
 */
function opsDashboardAnswerText({ listing, viewingRequest, propertyId, status, tenantNotified }) {
  const verdict = status === 'CANCELLED' ? 'Visite annulée' : 'Visite déclinée';
  return [
    `${HEADER_BRAND} ${verdict} depuis le tableau de bord agent`,
    '',
    `📍 ${listingLabel(listing, propertyId)} (#${propertyId})`,
    `📅 ${viewingRequest?.requested_time || 'Créneau non précisé'}`,
    tenantNotified
      ? '✅ Client prévenu sur WhatsApp.'
      : '⚠️ Client NON prévenu — le message n\'a pas pu partir, à recontacter.',
    '',
    `Demande #${viewingRequest?.id}`,
    listingLink(listing, propertyId),
  ].join('\n');
}

function opsDeclineText({ listing, viewingRequest, propertyId, reasonCode, closedPrice, listPrice, delta }) {
  const lines = [
    `${HEADER_BRAND} Visite déclinée`,
    '',
    `📍 ${listingLabel(listing, propertyId)} (#${propertyId})`,
    `Motif : ${DECLINE_REASONS[reasonCode] || 'Non précisé'}`,
  ];
  if (reasonCode === 1) {
    lines.push(
      '',
      closedPrice != null
        ? `💰 Conclu à ${Number(closedPrice).toLocaleString('fr-FR')} $ — annonce retirée des recherches.`
        : "⚠️ L'agent dit le bien déjà loué/vendu, sans prix communiqué.",
    );
    if (closedPrice != null && listPrice != null && delta?.deltaPct != null) {
      lines.push(`🏷️ Affiché ${priceExtraction.formatUsd(listPrice)} — écart ${priceExtraction.formatPct(delta.deltaPct)}`);
    }
    lines.push('👉 À vérifier et archiver sur le storefront.');
  }
  lines.push('', `Demande #${viewingRequest?.id}`, listingLink(listing, propertyId));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

/** Best-effort send that never throws — every handler is fire-and-forget. */
async function trySend(phone, text, label, template = null) {
  if (!phone) return false;
  if (template && (await sendLifecycleTemplate(phone, template, label))) return true;
  const to = String(phone).replace(/\D/g, '');
  try {
    // The desk gets the generic desk-alert template (services/deskAlert.js)
    // when no lifecycle template covered it, so it needs no 24h window.
    if (to === opsNumber()) await deskAlert.sendDeskAlert(to, text, { label });
    else await chakra.sendWhatsAppMessage(to, text, { previewUrl: true });
    return true;
  } catch (err) {
    console.error(`[viewing] ${label} to ${phone} failed: ${err.message}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Customers: the app first, WhatsApp as before (owner decision 2026-11-10)
// ---------------------------------------------------------------------------

const CUSTOMER_PUSH_TITLES = Object.freeze({
  visit_confirmed: 'Visite confirmée ✅',
  visit_proposal: 'Nouvel horaire proposé',
  visit_unavailable: 'Visite impossible',
  visit_cancelled: 'Visite annulée',
  visit_sla: "L'agent n'a pas encore répondu",
  visit_checkin: 'Comment s’est passée votre visite ?',
  visit_receipt: 'Votre bon de visite',
});

/** A WhatsApp text as a notification line: no link, no brand tag, no bold marks, one line. */
function pushBodyFrom(text) {
  return String(text || '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/🏠 \[Lukka Place\]/g, '')
    .replace(/[*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function customerVisitPath(requestId) {
  return requestId ? `/compte/client/visites?visite=${requestId}` : '/compte/client/visites';
}

/**
 * Tell the customer about their visit: a push to the Lukka Place app when
 * their account has it (services/pushNotify.js, category `visits`, found by
 * the lead's number), else `whatsapp()` — today's send, unchanged. An urgent
 * push left unread for PUSH_CUSTOMER_FALLBACK_MIN also goes on WhatsApp once,
 * as `fallback` describes (FALLBACK_SENDERS in pushNotify), and only while
 * the visit is still in `expectStatus`. Never throws.
 *
 * @returns {Promise<boolean>} whether the customer was reached (push or WhatsApp accepted).
 */
async function tellCustomer(request, { kind, text, urgent = true, whatsapp, fallback = null, expectStatus = null }) {
  const phone = String(request?.lead_wa_id || '').replace(/\D/g, '');
  if (!phone) return false;
  try {
    const outcome = await pushNotify.pushFirst({
      userType: 'customer',
      phone,
      kind,
      category: 'visits',
      refId: request.id,
      title: CUSTOMER_PUSH_TITLES[kind] || 'Votre visite',
      body: pushBodyFrom(text),
      url: customerVisitPath(request.id),
      urgent,
      fallback: urgent && fallback ? { ...fallback, phone, viewingRequestId: request.id, expectStatus } : null,
      sendWhatsApp: whatsapp,
    });
    return outcome.pushed ? true : Boolean(outcome.whatsapp);
  } catch (err) {
    console.error(`[viewing] ${kind} for request #${request?.id} failed: ${err.message}`);
    return false;
  }
}

/**
 * pushNotify's late WhatsApp copy of a visit alert (sender `visit_customer`):
 * only while the visit is still where it was when the push went (an answered
 * proposal or a cancelled visit needs no reminder). `template` + `text` are
 * what the original send would have used; `alsoText` sends the text after a
 * template (the decline's alternatives list).
 */
async function sendCustomerVisitFallback(data = {}) {
  const request = data.viewingRequestId ? dbService.getViewingRequest(data.viewingRequestId) : null;
  if (!request) return 'skipped: request not found';
  if (data.expectStatus && request.status !== data.expectStatus) return `skipped: request is ${request.status}`;
  if (data.proposal) {
    const listing = await propertyRepository.getListingContactById(request.property_id).catch(() => null);
    const ok = await proposalWhatsApp({ request, listing, propertyId: request.property_id, proposed: data.proposal.proposed, reminder: Boolean(data.proposal.reminder) });
    return ok ? 'sent via whatsapp' : 'failed: not accepted';
  }
  const viaTemplate = data.template ? await sendLifecycleTemplate(data.phone, data.template, data.label || 'visit late copy') : false;
  const viaText = (!viaTemplate || data.alsoText) && data.text ? await trySend(data.phone, data.text, data.label || 'visit late copy') : false;
  return viaTemplate || viaText ? 'sent via whatsapp' : 'failed: not accepted';
}

/**
 * Buttons where they work, the same question as text where they do not.
 *
 * Whether this account's Chakra plan forwards interactive payloads at all is
 * not something this repo can assert, so nothing is allowed to depend on it.
 * The text fallback asks for the same answer in words, which every handler
 * downstream already accepts — so the loop closes either way.
 */
/**
 * A visit update the AGENT must hear (customer accepted / refused / cancelled,
 * the team confirmed). Outside their 24 h window: VIEWING_AGENT_UPDATE_TEMPLATE
 * (`visite_mise_a_jour_agent`: agent, listing, what happened, the slot; static
 * "Mes visites" link). Otherwise, or when it cannot go, the usual text.
 * Never throws; returns whether something was accepted for sending.
 */
async function tellAgentVisitUpdate({ phone, listing, propertyId, requestId = null, update, slot, text, label }) {
  const to = String(phone || '').replace(/\D/g, '');
  if (!to) return false;
  // App first (2026-12-05): a push for an agent with the app, else WhatsApp.
  try {
    const outcome = await pushNotify.pushFirst({
      userType: 'agent',
      agentId: listing?.agent_id ?? null,
      phone: to,
      kind: 'visit_update',
      refId: requestId,
      title: 'Mise à jour de visite',
      body: [`${listingLabel(listing, propertyId)} : ${update}`, slot ? `📅 ${slot}` : null].filter(Boolean).join(' · '),
      url: requestId ? `/compte/agent/demandes?visite=${requestId}` : '/compte/agent/demandes?tab=visites',
      sendWhatsApp: async () => {
        if (await tellAgentVisitUpdateWhatsApp({ to, listing, propertyId, update, slot, text, label })) return 'sent';
        throw new Error('not accepted');
      },
    });
    return outcome.pushed || Boolean(outcome.whatsapp);
  } catch {
    return false;
  }
}

async function tellAgentVisitUpdateWhatsApp({ to, listing, propertyId, update, slot, text, label }) {
  if (await sendTemplateOutsideWindow({
    to,
    envName: 'VIEWING_AGENT_UPDATE_TEMPLATE',
    bodyParams: [templateFirstName(listing?.agent_name, 'cher partenaire'), listingLabel(listing, propertyId), update, slot || 'à convenir'],
    label,
  })) return true;
  return trySend(to, text, label);
}

async function sendWithButtons(phone, text, buttons, label) {
  if (!phone) return false;
  const to = String(phone).replace(/\D/g, '');
  try {
    await chakra.sendInteractiveButtons(to, text, buttons);
    return true;
  } catch (err) {
    console.warn(`[viewing] ${label}: interactive send failed (${err.message}) — falling back to text`);
    return trySend(to, text, label);
  }
}

async function notifyOps(text, label) {
  const ops = opsNumber();
  if (!ops) {
    console.warn(`[viewing] ${label}: OPS_WHATSAPP_NUMBER unset — ops not told`);
    return false;
  }
  return trySend(ops, text, label);
}

/**
 * Resolve the request, its customer and its listing at once, and check the
 * sender is the agent that listing actually belongs to.
 *
 * `authorised` is false rather than throwing so a caller can log a refusal
 * and move on. A request whose listing has no agent is NOT authorised for
 * anybody — an unattributed listing means there is no one whose tap counts.
 */
async function resolveContext(viewingRequestId, from) {
  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  if (!request) return { request: null, authorised: false, reason: 'unknown-request' };

  const propertyId = request.property_id;
  let listing = null;
  if (propertyId) {
    try {
      listing = await propertyRepository.getListingContactById(propertyId);
    } catch (err) {
      console.error(`[viewing] context lookup for property #${propertyId} failed: ${err.message}`);
    }
  }

  // Reassigned by an admin: the request now belongs to that agent, and only
  // their taps count — the listing's own agent is no longer authorised on it.
  if (listing && request.reassigned_at && request.agent_id) {
    let assigned = null;
    try {
      assigned = await propertyRepository.getAgentContactById(request.agent_id);
    } catch (err) {
      console.error(`[viewing] assigned agent lookup #${request.agent_id} failed: ${err.message}`);
    }
    listing = withAgent(listing, assigned);
  }

  const senderDigits = String(from || '').replace(/\D/g, '');
  const agentDigits = String(listing?.agent_phone || '').replace(/\D/g, '');
  const authorised = Boolean(agentDigits) && agentDigits === senderDigits;

  return {
    request,
    listing,
    propertyId,
    authorised,
    reason: authorised ? null : 'not-this-listings-agent',
  };
}

// ---------------------------------------------------------------------------
// The three actions
// ---------------------------------------------------------------------------

/**
 * Accepting pins the visit down to a real instant, not just a status.
 *
 * The customer's `requested_time` is free text and stays that way. What the
 * check-in two hours later needs is an actual timestamp, so the accept is
 * where the agent turns "demain matin" into a slot. Two paths:
 *
 *   - parseable ("demain 14h") -> propose it back, one tap to confirm;
 *   - not parseable ("quand vous voulez") -> ask, claiming the agent's next
 *     message.
 *
 * Either way the STATUS is already CONFIRMED and the customer is already
 * told. Scheduling is a refinement on top of an answer that has been given —
 * an agent who ignores the slot question has still accepted the visit, and
 * the customer must not be left waiting on a questionnaire.
 */
/**
 * Stamp the agent's answer for response latency. The SQLite mirror keeps only
 * the first; the Postgres log keeps the first latency and the latest outcome.
 * Never throws — a metrics write must not stop the customer being told.
 */
async function recordAgentResponse(request, outcome, via = 'WHATSAPP') {
  try {
    dbService.recordViewingFirstResponse(request.id);
    dbService.setViewingAgentResponseVia(request.id, via);
  } catch (err) {
    console.error(`[viewing] first-response stamp for #${request.id} failed: ${err.message}`);
  }
  // The same customer's other unanswered requests on this listing are this
  // request said twice: closed now, as duplicates of it, with nobody messaged.
  try {
    const closed = dbService.closeDuplicateViewings(request);
    if (closed.length) {
      console.log(`[viewing] request #${request.id} answered — duplicate(s) ${closed.map((id) => `#${id}`).join(', ')} closed`);
    }
  } catch (err) {
    console.error(`[viewing] closing duplicates of #${request.id} failed: ${err.message}`);
  }
  await agentPerformance.logResponse({ viewingRequestId: request.id, outcome });
}

/**
 * Stamp that a customer-facing message about this request left — accepted by
 * Chakra, which is all this repo can know (no delivery receipts). Written from
 * the WhatsApp and dashboard paths alike, so /admin/viewings can tell an
 * answered request whose customer was told from one whose customer was not.
 * Never throws, same posture as recordAgentResponse.
 */
function markCustomerNotified(viewingRequestId) {
  try {
    dbService.markViewingCustomerNotified(viewingRequestId);
  } catch (err) {
    console.error(`[viewing] customer-notified stamp for #${viewingRequestId} failed: ${err.message}`);
  }
}

/**
 * The exact instant the customer PICKED on the listing page (VisitSlotPicker),
 * while it is still their request: only a PENDING one. Once the agent has
 * proposed another slot, `requested_time` is the agent's proposal and the
 * original pick no longer applies.
 */
function pickedSlot(request) {
  if (request?.status !== 'PENDING' || !request.preferred_slot_at) return null;
  const date = new Date(request.preferred_slot_at);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function handleAccept({ request, listing, propertyId, from }) {
  dbService.updateViewingRequest(request.id, { status: 'CONFIRMED' });
  await recordAgentResponse(request, 'CONFIRMED');
  dbService.clearPendingAgentAction(from);

  // A structured pick is the appointment: pinned at once, the customer told the
  // exact day and hour, and no "is this the right time?" round trip — that
  // step exists only for a slot we READ out of free text.
  const picked = pickedSlot(request);
  if (picked) {
    dbService.setViewingScheduledAt(request.id, picked);
    await trySend(from, acceptedAgentText(listing, request, propertyId), 'accept ack');
    const pickedText = tenantAcceptedText(listing, request, propertyId, picked);
    const pickedTemplate = confirmedTemplate(listing, request, propertyId, picked);
    const toldPicked = await tellCustomer(request, {
      kind: 'visit_confirmed',
      text: pickedText,
      expectStatus: 'CONFIRMED',
      fallback: { template: pickedTemplate, text: pickedText, label: 'accept confirmation' },
      whatsapp: () => trySend(request.lead_wa_id, pickedText, 'accept confirmation', pickedTemplate),
    });
    if (toldPicked) markCustomerNotified(request.id);
    await trySend(from, slotAgreedText(picked, visitClock(request, listing)), 'slot agreed');
    console.log(`[viewing] request #${request.id} ACCEPTED by agent ${from} — picked slot ${picked}, client told: ${toldPicked}`);
    return { action: 'accept', status: 'CONFIRMED', tenantNotified: toldPicked, scheduledAt: picked, awaiting: null };
  }

  await trySend(from, acceptedAgentText(listing, request, propertyId), 'accept ack');
  const acceptText = tenantAcceptedText(listing, request, propertyId);
  const acceptTemplate = confirmedTemplate(listing, request, propertyId);
  const told = await tellCustomer(request, {
    kind: 'visit_confirmed',
    text: acceptText,
    expectStatus: 'CONFIRMED',
    fallback: { template: acceptTemplate, text: acceptText, label: 'accept confirmation' },
    whatsapp: () => trySend(request.lead_wa_id, acceptText, 'accept confirmation', acceptTemplate),
  });
  if (told) markCustomerNotified(request.id);

  const proposal = parseFrenchSlot(request.requested_time, undefined, visitClock(request, listing));
  if (proposal) {
    // Stored now so a check-in still fires if the agent never answers the
    // confirmation — it is the customer's own stated time, not an invention.
    dbService.setViewingScheduledAt(request.id, proposal.iso);
    await sendWithButtons(
      from,
      slotConfirmText(proposal.iso, visitClock(request, listing)),
      slotConfirmButtons(request.id),
      'slot confirm',
    );
  } else {
    dbService.setPendingAgentAction({
      waId: from,
      kind: PENDING_KINDS.scheduleTime,
      viewingRequestId: request.id,
    });
    await trySend(from, SCHEDULE_ASK, 'slot ask');
  }

  console.log(
    `[viewing] request #${request.id} ACCEPTED by agent ${from} — client told: ${told}, ` +
      `slot: ${proposal ? proposal.iso : 'asked'}`,
  );
  return {
    action: 'accept',
    status: 'CONFIRMED',
    tenantNotified: told,
    scheduledAt: proposal ? proposal.iso : null,
    awaiting: proposal ? null : PENDING_KINDS.scheduleTime,
  };
}

/**
 * The agent confirmed the slot we proposed. Nothing to write — handleAccept
 * already stored it — so this is an acknowledgement, which is exactly why it
 * is worth sending: a tap with no visible effect reads as a tap that failed.
 */
async function handleSlotOk({ request, from }) {
  dbService.clearPendingAgentAction(from);
  const when = request.scheduled_at;
  await trySend(from, slotAgreedText(when, visitClock(request)), 'slot agreed');
  console.log(`[viewing] request #${request.id} slot confirmed by ${from}: ${when}`);
  return { action: 'slot-ok', scheduledAt: when };
}

/** The agent wants a different hour: claim their next message for it. */
async function handleSlotEdit({ request, from }) {
  dbService.setPendingAgentAction({
    waId: from,
    kind: PENDING_KINDS.scheduleTime,
    viewingRequestId: request.id,
  });
  await trySend(from, SCHEDULE_ASK, 'slot re-ask');
  console.log(`[viewing] request #${request.id} slot correction requested by ${from}`);
  return { action: 'slot-edit', awaiting: PENDING_KINDS.scheduleTime };
}

async function handleReschedule({ request, from }) {
  dbService.updateViewingRequest(request.id, { status: 'RESCHEDULED' });
  await recordAgentResponse(request, 'RESCHEDULED');
  // The agent's NEXT message is the slot they are proposing.
  dbService.setPendingAgentAction({
    waId: from,
    kind: PENDING_KINDS.reschedule,
    viewingRequestId: request.id,
  });

  await trySend(from, RESCHEDULE_ASK, 'reschedule prompt');
  console.log(`[viewing] request #${request.id} RESCHEDULE requested by agent ${from} — awaiting a slot`);
  return { action: 'reschedule', status: 'RESCHEDULED', awaiting: PENDING_KINDS.reschedule };
}

async function handleDecline({ request, listing, propertyId, from }) {
  dbService.updateViewingRequest(request.id, { status: 'DECLINED' });
  await recordAgentResponse(request, 'DECLINED');
  dbService.setPendingAgentAction({
    waId: from,
    kind: PENDING_KINDS.declineReason,
    viewingRequestId: request.id,
  });

  // The survey and the customer's recovery run together: the customer should
  // not wait on the agent answering a questionnaire to hear that this
  // particular visit isn't happening.
  await trySend(from, DECLINE_SURVEY_TEXT, 'decline survey');
  const alternatives = await sendAlternativesToTenant({ request, listing, propertyId });

  console.log(
    `[viewing] request #${request.id} DECLINED by agent ${from} — ` +
      `${alternatives.count} alternative(s) sent to the client: ${alternatives.sent}`,
  );
  return { action: 'decline', status: 'DECLINED', alternatives: alternatives.count };
}

/**
 * Three real alternatives for the customer, from the same matching engine the
 * WhatsApp assistant uses — same commune, same transaction type, priced around
 * what they were already looking at, and never the listing just declined.
 */
/**
 * Similar homes for a customer OUTSIDE their 24 h window, where a list sent as
 * text never arrives: VIEWING_ALTERNATIVES_TEMPLATE (`biens_similaires_client`:
 * first name, the listing, what happened; dynamic link to the search in the
 * same commune). Returns false inside the window or when it cannot go — the
 * caller then sends its usual list. Only call it when there ARE alternatives:
 * the template says "nous avons sélectionné pour vous des biens similaires".
 */
async function sendSimilarHomesTemplate({ request, listing, propertyId, news, label }) {
  const commune = listing?.commune ? String(listing.commune) : '';
  return sendTemplateOutsideWindow({
    to: request?.lead_wa_id,
    envName: 'VIEWING_ALTERNATIVES_TEMPLATE',
    bodyParams: [templateFirstName(request?.lead_name, 'cher client'), listingLabel(listing, propertyId), news],
    urlButton: commune ? `listings?commune=${encodeURIComponent(commune)}` : 'listings',
    label,
  });
}

async function sendAlternativesToTenant({ request, listing, propertyId, notice = "L'agent n'est pas disponible pour ce bien" }) {
  let alternatives = [];
  try {
    const { data } = await propertyMatchingService.matchProperties({
      commune: listing?.commune || undefined,
      limit: 6,
    });
    alternatives = (data || []).filter((row) => String(row.id) !== String(propertyId)).slice(0, 3);
  } catch (err) {
    console.error(`[viewing] alternatives lookup for request #${request.id} failed: ${err.message}`);
  }

  // The template tells the customer the visit is off wherever they are in the
  // 24h window. It cannot carry a list, so the alternatives still follow as a
  // text — which only lands inside the window, and is the whole message when
  // no template is configured.
  const declineTemplate = unavailableTemplate(listing, request, propertyId, notice);
  const alternativesMessage = notice === LISTING_GONE_NOTICE
    ? tenantAlternativesText(alternatives, "Bonjour, ce bien n'est plus disponible : il vient d'être loué ou vendu.")
    : tenantAlternativesText(alternatives);
  const declineWhatsApp = async () => {
    const viaTemplate = await sendLifecycleTemplate(request.lead_wa_id, declineTemplate, 'decline notice');
    // The list itself is a session text; outside the customer's window the
    // similar-homes template (link to the search) is what arrives instead.
    const listed = !viaTemplate || alternatives.length
      ? (alternatives.length > 0 && await sendSimilarHomesTemplate({
        request, listing, propertyId, news: 'ce bien n\'est plus disponible pour une visite', label: `decline alternatives #${request.id}`,
      })) || await trySend(request.lead_wa_id, alternativesMessage, 'decline alternatives')
      : false;
    return viaTemplate || listed;
  };
  // In the app: one notification; the visit card lists the alternatives.
  const sent = await tellCustomer(request, {
    kind: 'visit_unavailable',
    text: alternatives.length
      ? `${notice}. ${alternatives.length} bien(s) similaire(s) vous attendent.`
      : `${notice}.`,
    fallback: { template: declineTemplate, text: alternativesMessage, alsoText: alternatives.length > 0, label: 'decline notice' },
    whatsapp: declineWhatsApp,
  });
  if (sent) markCustomerNotified(request.id);
  return { count: alternatives.length, sent };
}

/**
 * What an agent may set from the web dashboard, keyed by the TARGET status,
 * listing the statuses it may come from. web/lib/viewingActions.js carries the
 * same table for the UI (ESM, another app) — change one, change the other.
 */
const DASHBOARD_TRANSITIONS = Object.freeze({
  CONFIRMED: Object.freeze(['PENDING', 'RESCHEDULED']),
  RESCHEDULED: Object.freeze(['PENDING', 'RESCHEDULED', 'CONFIRMED']),
  DECLINED: Object.freeze(['PENDING', 'RESCHEDULED']),
  CANCELLED: Object.freeze(['CONFIRMED']),
});

/**
 * An agent's answer given on the WEB dashboard (the Visites tab) — the twin of
 * the WhatsApp buttons below, reached through
 * POST /admin/viewing-requests/:id/agent-response.
 *
 * Before this the dashboard PATCHed the status and nothing else: the customer
 * who had asked to visit heard nothing, first_response_at stayed NULL (so the
 * admin console's response metrics said the agent never answered), and any
 * WhatsApp question still open about the request stayed answerable.
 *
 * Same customer messages as the WhatsApp path, minus everything addressed to
 * the agent's own phone — they acted on the web, and a WhatsApp questionnaire
 * about an answer they already gave would be noise:
 *   CONFIRMED   tenantAcceptedText; pins scheduled_at to the `scheduledAt` the
 *               agent picked (ISO with offset or "samedi 14h"; a day with no
 *               hour or a past instant is refused before anything is sent),
 *               else to the customer's own parseable time, as handleAccept does.
 *   RESCHEDULED tenantRescheduleText with the new slot; scheduled_at follows it
 *               and is CLEARED when the phrase names no instant, so a later
 *               confirmation cannot check in against the old slot.
 *   DECLINED    real alternatives to the customer (sendAlternativesToTenant);
 *               ops told, since no decline survey follows.
 *   CANCELLED   only from CONFIRMED; customer and ops told. Not logged as an
 *               agent_performance_logs outcome: that column's CHECK has no
 *               CANCELLED, and the response was already timed at confirmation.
 *
 * Authorisation is by Postgres agents.id — the dashboard session knows the
 * agent's id, not their phone. Once an admin has reassigned the request only
 * the assigned agent counts (the resolveContext rule); otherwise the listing's
 * agent, or the agent_id stamped when the alert went out, which also keeps
 * answering possible while Postgres is unreachable.
 *
 * Repeating the status a request already has is a no-op that sends nothing
 * (RESCHEDULED excepted — a second proposal is a real answer).
 *
 * @returns {Promise<{ok: true, status: string, unchanged: boolean, tenantNotified: boolean, scheduledAt?: string|null, alternatives?: number}
 *   | {ok: false, reason: string, current?: string}>}
 */
// ---------------------------------------------------------------------------
// The agent's new-time proposal: the customer answers with a tap (2026-11-09)
// ---------------------------------------------------------------------------

/** pending_customer_actions.kind while a proposal waits for the customer's yes/no. */
const PROPOSAL_PENDING_KIND = 'SLOT_PROPOSAL';

/** The customer's two answers. Ids name the request; titles within 20 characters. */
function proposalButtons(viewingRequestId) {
  return [
    { id: `proposal_yes:${viewingRequestId}`, title: '✅ Ce créneau me va' },
    { id: `proposal_no:${viewingRequestId}`, title: '❌ Ne me convient pas' },
  ];
}

function parseProposalButtonId(replyId) {
  const match = /^proposal_(yes|no):(\d+)$/.exec(String(replyId || '').trim());
  if (!match) return null;
  return { accept: match[1] === 'yes', viewingRequestId: Number.parseInt(match[2], 10) };
}

const PROPOSAL_FALLBACK_TEXT = ['', 'Répondez :', '1️⃣ Ce créneau me va', '2️⃣ Il ne me convient pas'].join('\n');

/** "non", "pas possible", "ça ne me convient pas" — a short, plain no. */
function isPlainRefusal(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 60 || /\d/.test(raw)) return false;
  const folded = fold(raw).replace(/[’`]/g, "'").replace(/[.!?👎❌\s]+$/u, '').trim();
  return /^(?:non|no|nope|pas possible|impossible|pas dispo(?:nible)?|je ne (?:peux|suis) pas(?: disponible)?|(?:ca |cela |il )?ne me convient pas|ca ne va pas|pas ce creneau)(?: merci)?$/.test(folded);
}

/**
 * Send the agent's proposal to the customer and wait for their answer:
 * the proposal template with its two quick replies when it is approved with
 * them (VIEWING_TEMPLATES_WITH_BUTTONS), the plain template otherwise, else a
 * session message with the two buttons (numbered text if buttons fail). A
 * typed "oui" / "non" / 1 / 2 answers it whichever went out. Never throws.
 *
 * @returns {Promise<boolean>} whether a message was accepted for sending.
 */
async function sendProposalToCustomer({ request, listing, propertyId, proposed, reminder = false }) {
  const to = String(request?.lead_wa_id || '').replace(/\D/g, '');
  if (!to) return false;
  const told = await tellCustomer(request, {
    kind: 'visit_proposal',
    text: `${reminder ? "Rappel : l'agent attend votre réponse. " : ''}L'agent propose ${proposed || 'un autre horaire'} pour ${listingLabel(listing, propertyId)}. Acceptez ou refusez depuis votre espace.`,
    expectStatus: 'RESCHEDULED',
    fallback: { proposal: { proposed, reminder } },
    whatsapp: () => proposalWhatsApp({ request, listing, propertyId, proposed, reminder }),
  });
  // Claims the customer's next WhatsApp message, so a typed "oui" / "1"
  // answers this proposal whichever channel carried it.
  try {
    dbService.setPendingCustomerAction({ waId: to, kind: PROPOSAL_PENDING_KIND, viewingRequestId: request.id });
  } catch (err) {
    console.error(`[viewing] proposal: pending answer claim for #${request.id} failed: ${err.message}`);
  }
  return told;
}

/** The proposal on WhatsApp: template with buttons, else interactive buttons, else numbered text. */
async function proposalWhatsApp({ request, listing, propertyId, proposed, reminder = false }) {
  const to = String(request?.lead_wa_id || '').replace(/\D/g, '');
  if (!to) return false;
  const label = reminder ? 'proposal reminder' : 'reschedule proposal';
  const buttons = proposalButtons(request.id);
  let told = await sendLifecycleTemplate(
    to,
    { ...proposalTemplate(listing, request, propertyId, proposed), buttons },
    label,
  );
  if (!told) {
    const text = [
      ...(reminder ? [`${HEADER_BRAND} Rappel : l'agent attend votre réponse.`, ''] : []),
      tenantRescheduleText(listing, proposed, propertyId),
    ].join('\n');
    try {
      await chakra.sendInteractiveButtons(to, text, buttons);
      told = true;
    } catch (err) {
      console.warn(`[viewing] ${label}: buttons failed for ${to} (${err.message}) — numbered text`);
      told = await trySend(to, `${text}\n${PROPOSAL_FALLBACK_TEXT}`, label);
    }
  }
  return told;
}

function opsProposalText({ listing, request, propertyId, proposed, headline, footer }) {
  return [
    `${HEADER_BRAND} ${headline}`,
    '',
    `• Bien : ${listingLabel(listing, propertyId)} (#${propertyId})`,
    `• Client : ${request.lead_name || 'Non précisé'} (${displayPhone(request.lead_wa_id)})`,
    `• Agent : ${listing?.agent_name || (request.agent_id ? `#${request.agent_id}` : 'Non attribué')}`,
    `• Créneau proposé : ${proposed || request.requested_time || 'Non précisé'}`,
    '',
    footer,
    `${SITE_URL}/admin/viewings`,
  ].join('\n');
}

/**
 * After an agent's new time went to the customer: stamp it (the reminder
 * clock starts) and copy the desk. Used by the WhatsApp and dashboard paths.
 */
async function recordProposalSent({ request, listing, propertyId, proposed, tenantNotified }) {
  try {
    dbService.markViewingProposalSent(request.id);
  } catch (err) {
    console.error(`[viewing] proposal stamp for #${request.id} failed: ${err.message}`);
  }
  await notifyOps(
    opsProposalText({
      listing,
      request,
      propertyId,
      proposed,
      headline: "🕒 Nouveau créneau proposé par l'agent",
      footer: tenantNotified ? 'En attente de la réponse du client.' : "⚠️ Le message au client n'a pas pu partir — à traiter.",
    }),
    'proposal ops copy',
  );
}

/**
 * The customer's answer to the agent's proposal, from a tap or a typed
 * oui/non. Only the request's own customer may answer (the
 * respondFromCustomer rule; anyone else is told nothing).
 *   yes → ACCEPT_SLOT: CONFIRMED, agent and desk told (respondFromCustomer),
 *         and the customer gets their confirmation.
 *   no  → stays RESCHEDULED, proposal_refused_at stamped, the agent is asked
 *         for another time (their next message is the new proposal), the
 *         customer and the desk are told.
 */
async function answerProposalFromCustomer({ viewingRequestId, waId, accept }) {
  const sender = String(waId || '').replace(/\D/g, '');
  if (accept) {
    const result = await respondFromCustomer({ viewingRequestId, waId: sender, action: 'ACCEPT_SLOT', via: 'WhatsApp' });
    if (result.ok && !result.unchanged) {
      const request = dbService.getViewingRequestWithLead(viewingRequestId);
      await trySend(
        sender,
        [
          `${HEADER_BRAND} C'est confirmé ✅`,
          `📅 ${slotForTemplate(request, request?.scheduled_at)}`,
          '',
          "L'agent est prévenu. Bonne visite !",
        ].join('\n'),
        'proposal accepted ack',
      );
    }
    return { ...result, action: 'accept-slot' };
  }

  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  const owner = String(request?.lead_wa_id || '').replace(/\D/g, '');
  if (!request || !owner || owner !== sender) return { ok: false, reason: 'unknown-request' };
  if (request.status !== 'RESCHEDULED') return { ok: false, reason: 'invalid-transition', current: request.status };
  if (request.proposal_refused_at) return { ok: true, action: 'refuse-slot', unchanged: true, agentNotified: false };

  dbService.markViewingProposalRefused(request.id);
  dbService.clearPendingCustomerActionsForViewing(request.id);

  const propertyId = request.property_id;
  let listing = null;
  if (propertyId) {
    try {
      listing = await propertyRepository.getListingContactById(propertyId);
    } catch (err) {
      console.error(`[viewing] proposal refused: listing #${propertyId} lookup failed: ${err.message}`);
    }
  }
  if (listing && request.reassigned_at && request.agent_id) {
    try {
      const assigned = await propertyRepository.getAgentContactById(request.agent_id);
      if (assigned) listing = withAgent(listing, assigned);
    } catch (err) {
      console.error(`[viewing] proposal refused: assigned agent #${request.agent_id} lookup failed: ${err.message}`);
    }
  }

  // Same gate as respondFromCustomer: only a verified agent is messaged.
  const agentPhone = listing?.phone_verified_at ? String(listing.agent_phone || '').replace(/\D/g, '') : '';
  let agentNotified = false;
  if (agentPhone) {
    dbService.setPendingAgentAction({ waId: agentPhone, kind: PENDING_KINDS.reschedule, viewingRequestId: request.id });
    // Outside the window the template says "proposez-en un autre … ou
    // répondez à ce message": the agent's reply opens the window and the
    // RESCHEDULE_TIME claim set just above reads it as the new time.
    agentNotified = await tellAgentVisitUpdate({
      phone: agentPhone,
      listing,
      propertyId,
      requestId: request?.id,
      update: 'le client ne peut pas à ce créneau, proposez-en un autre',
      slot: request.requested_time,
      text: [
        `${HEADER_BRAND} Le client ne peut pas à ce créneau`,
        `📍 ${listingLabel(listing, propertyId)}`,
        `👤 ${request.lead_name || 'Client'}`,
        `📅 Proposé : ${request.requested_time || 'Non précisé'}`,
        '',
        "Quel autre créneau proposez-vous ? Répondez avec la date et l'heure (ex. _samedi 14h_) et nous le transmettons au client.",
      ].join('\n'),
      label: 'proposal refused agent ask',
    });
  }
  await trySend(
    sender,
    `${HEADER_BRAND} C'est noté. Nous demandons un autre créneau à l'agent et revenons vers vous.`,
    'proposal refused ack',
  );
  await notifyOps(
    opsProposalText({
      listing,
      request,
      propertyId,
      proposed: request.requested_time,
      headline: '❌ Le client refuse le créneau proposé',
      footer: agentNotified ? "L'agent est relancé pour un autre créneau." : "⚠️ L'agent n'a pas pu être relancé — à traiter.",
    }),
    'proposal refused ops copy',
  );
  console.log(`[viewing] request #${request.id}: customer refused the proposed time — agent asked again: ${agentNotified}`);
  return { ok: true, action: 'refuse-slot', unchanged: false, agentNotified };
}

async function handleProposalButtonReply({ from, replyId }) {
  const parsed = parseProposalButtonId(replyId);
  if (!parsed) return { handled: false };
  const result = await answerProposalFromCustomer({ viewingRequestId: parsed.viewingRequestId, waId: from, accept: parsed.accept });
  if (!result.ok) console.warn(`[viewing] proposal button '${replyId}' from ${from} refused — ${result.reason}`);
  return { handled: true, ...result };
}

/** A typed answer while a proposal waits (pending SLOT_PROPOSAL). Anything else falls through. */
async function handleProposalTextReply({ from, text, pending }) {
  const choice = parseNumberedChoice(text);
  const accept = choice === 1 || (choice === null && isPlainAccept(text));
  const refuse = choice === 2 || (choice === null && isPlainRefusal(text));
  if (!accept && !refuse) return { handled: false };
  const result = await answerProposalFromCustomer({ viewingRequestId: pending.viewing_request_id, waId: from, accept });
  if (!result.ok) {
    dbService.clearPendingCustomerAction(from);
    return { handled: false };
  }
  return { handled: true, ...result };
}

/**
 * The DESK confirms a visit the agent agreed outside our loop — on the phone,
 * or on WhatsApp from their own number (2026-11-09, request #19: the agent
 * said "Oui, WhatsApp" to the contact check and the visit could only stay
 * PENDING, because nothing let anyone record that it was on).
 *
 * Needs the agreed instant (a confirmation without one is a guess the
 * customer would travel on). From PENDING or RESCHEDULED only. Then exactly
 * what an agent's dashboard confirmation does for the customer — CONFIRMED,
 * scheduled_at pinned, tenantAcceptedText / the confirmed template — and a
 * short note to the agent so they know the customer was told. It is NOT the
 * agent's response: first_response_at and agent_response_via stay untouched,
 * as they do for a recorded direct contact. Repeating it on a CONFIRMED
 * request is a no-op that sends nothing.
 */
async function confirmFromDesk({ viewingRequestId, scheduledAt, now = new Date() } = {}) {
  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  if (!request) return { ok: false, reason: 'unknown-request' };
  if (scheduledAt === undefined || scheduledAt === null || String(scheduledAt).trim() === '') {
    return { ok: false, reason: 'scheduled-at-required' };
  }
  const resolved = resolveScheduledAtInput(scheduledAt, now, visitClock(request));
  if (resolved.error) return { ok: false, reason: 'scheduled-at-invalid' };
  if (new Date(resolved.value).getTime() <= now.getTime()) return { ok: false, reason: 'scheduled-at-past' };
  const agreedAt = resolved.value;

  if (request.status === 'CONFIRMED') return { ok: true, status: 'CONFIRMED', unchanged: true, tenantNotified: false, agentNotified: false };
  if (!DASHBOARD_TRANSITIONS.CONFIRMED.includes(request.status)) {
    return { ok: false, reason: 'invalid-transition', current: request.status };
  }

  const propertyId = request.property_id;
  let listing = null;
  if (propertyId) {
    try {
      listing = await propertyRepository.getListingContactById(propertyId);
    } catch (err) {
      console.error(`[viewing] desk confirm: listing #${propertyId} lookup failed: ${err.message}`);
    }
  }
  if (request.reassigned_at && request.agent_id) {
    try {
      const assigned = await propertyRepository.getAgentContactById(request.agent_id);
      if (assigned) listing = withAgent(listing, assigned);
    } catch (err) {
      console.error(`[viewing] desk confirm: assigned agent #${request.agent_id} lookup failed: ${err.message}`);
    }
  }

  dbService.clearPendingAgentActionsForViewing(request.id);
  dbService.updateViewingRequest(request.id, { status: 'CONFIRMED' });
  dbService.setViewingScheduledAt(request.id, agreedAt);

  const deskText = tenantAcceptedText(listing, request, propertyId, agreedAt);
  const deskTemplate = confirmedTemplate(listing, request, propertyId, agreedAt);
  const tenantNotified = await tellCustomer(request, {
    kind: 'visit_confirmed',
    text: deskText,
    expectStatus: 'CONFIRMED',
    fallback: { template: deskTemplate, text: deskText, label: 'desk confirmation' },
    whatsapp: () => trySend(request.lead_wa_id, deskText, 'desk confirmation', deskTemplate),
  });
  if (tenantNotified) markCustomerNotified(request.id);

  const agentPhone = String(listing?.agent_phone || '').replace(/\D/g, '');
  const agentNotified = agentPhone
    ? await tellAgentVisitUpdate({
      phone: agentPhone,
      listing,
      propertyId,
      requestId: request?.id,
      update: "l'équipe Lukka Place a confirmé la visite avec le client",
      slot: formatSlotFr(agreedAt, visitClock(request, listing)) || agreedAt,
      text: [
        `${HEADER_BRAND} Visite confirmée par l'équipe ✅`,
        `📍 ${listingLabel(listing, propertyId)}`,
        `👤 ${request.lead_name || 'Client'}`,
        `📅 ${formatSlotFr(agreedAt, visitClock(request, listing)) || agreedAt}`,
        '',
        'Le client vient d\'être prévenu sur WhatsApp.',
        schedulerLink(),
      ].join('\n'),
      label: 'desk confirmation agent copy',
    })
    : false;

  console.log(
    `[viewing] request #${request.id} CONFIRMED by the desk for ${agreedAt} — client told: ${tenantNotified}, agent told: ${agentNotified}`,
  );
  return { ok: true, status: 'CONFIRMED', unchanged: false, tenantNotified, agentNotified, scheduledAt: agreedAt };
}

async function respondFromDashboard({ viewingRequestId, agentId, status, requestedTime, scheduledAt, now = new Date() } = {}) {
  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  if (!request) return { ok: false, reason: 'unknown-request' };
  if (!Object.prototype.hasOwnProperty.call(DASHBOARD_TRANSITIONS, status)) {
    return { ok: false, reason: 'invalid-status' };
  }

  // The instant the agent picked when confirming (web's date + time fields).
  // Only a confirmation carries one; a reschedule is still the free-text
  // proposal the customer reads. Validated before anything is written or
  // sent: a day with no hour is refused by resolveScheduledAtInput, and a time
  // that has already gone by is not an appointment.
  let agreedAt = null;
  if (status === 'CONFIRMED' && scheduledAt !== undefined && scheduledAt !== null && scheduledAt !== '') {
    const resolved = resolveScheduledAtInput(scheduledAt, now, visitClock(request));
    if (resolved.error) return { ok: false, reason: 'scheduled-at-invalid' };
    if (new Date(resolved.value).getTime() <= now.getTime()) return { ok: false, reason: 'scheduled-at-past' };
    agreedAt = resolved.value;
  }

  const propertyId = request.property_id;
  let listing = null;
  if (propertyId) {
    try {
      listing = await propertyRepository.getListingContactById(propertyId);
    } catch (err) {
      console.error(`[viewing] dashboard answer: listing #${propertyId} lookup failed: ${err.message}`);
    }
  }

  const claimant = agentId == null ? '' : String(agentId);
  const stampedAgent = request.agent_id == null ? '' : String(request.agent_id);
  const listingAgent = listing?.agent_id == null ? '' : String(listing.agent_id);
  const authorised = Boolean(claimant) && (
    request.reassigned_at ? stampedAgent === claimant : listingAgent === claimant || stampedAgent === claimant
  );
  if (!authorised) return { ok: false, reason: 'not-this-requests-agent' };

  if (request.status === status && status !== 'RESCHEDULED') {
    return { ok: true, status, unchanged: true, tenantNotified: false };
  }
  if (!DASHBOARD_TRANSITIONS[status].includes(request.status)) {
    return { ok: false, reason: 'invalid-transition', current: request.status };
  }
  const proposed = status === 'RESCHEDULED' ? String(requestedTime || '').trim() : '';
  if (status === 'RESCHEDULED' && !proposed) return { ok: false, reason: 'requested-time-required' };

  // A question still open on WhatsApp about THIS request would otherwise let a
  // "1" typed later re-answer it, and message the customer a contradictory time.
  dbService.clearPendingAgentActionsForViewing(request.id);

  // Reassigned: the customer-facing text names the agent actually handling it.
  if (listing && request.reassigned_at && request.agent_id) {
    try {
      const assigned = await propertyRepository.getAgentContactById(request.agent_id);
      if (assigned) listing = withAgent(listing, assigned);
    } catch (err) {
      console.error(`[viewing] dashboard answer: assigned agent #${request.agent_id} lookup failed: ${err.message}`);
    }
  }

  let tenantNotified = false;
  let alternatives;
  let scheduledAtOut = request.scheduled_at || null;

  if (status === 'CONFIRMED') {
    dbService.updateViewingRequest(request.id, { status: 'CONFIRMED' });
    await recordAgentResponse(request, 'CONFIRMED', 'DASHBOARD');
    // The agent's own pick wins; without one (an older web build, or a caller
    // that sends none) the customer's parseable phrase still pins it, as the
    // WhatsApp accept does.
    // Then the customer's structured pick (PENDING only), then their phrase.
    const picked = agreedAt ? null : pickedSlot(request);
    const proposal = agreedAt ? { iso: agreedAt } : picked ? { iso: picked } : parseFrenchSlot(request.requested_time, undefined, visitClock(request, listing));
    if (proposal) {
      dbService.setViewingScheduledAt(request.id, proposal.iso);
      scheduledAtOut = proposal.iso;
    }
    const confirmText = tenantAcceptedText(listing, request, propertyId, agreedAt || picked);
    const confirmTemplate = confirmedTemplate(listing, request, propertyId, agreedAt || picked);
    tenantNotified = await tellCustomer(request, {
      kind: 'visit_confirmed',
      text: confirmText,
      expectStatus: 'CONFIRMED',
      fallback: { template: confirmTemplate, text: confirmText, label: 'dashboard accept confirmation' },
      whatsapp: () => trySend(request.lead_wa_id, confirmText, 'dashboard accept confirmation', confirmTemplate),
    });
  } else if (status === 'RESCHEDULED') {
    dbService.updateViewingRequest(request.id, { status: 'RESCHEDULED', requestedTime: proposed });
    await recordAgentResponse(request, 'RESCHEDULED', 'DASHBOARD');
    const slot = parseFrenchSlot(proposed, undefined, visitClock(request, listing));
    scheduledAtOut = slot ? slot.iso : null;
    dbService.setViewingScheduledAt(request.id, scheduledAtOut);
    tenantNotified = await sendProposalToCustomer({ request, listing, propertyId, proposed });
    await recordProposalSent({ request, listing, propertyId, proposed, tenantNotified });
  } else if (status === 'DECLINED') {
    dbService.updateViewingRequest(request.id, { status: 'DECLINED' });
    await recordAgentResponse(request, 'DECLINED', 'DASHBOARD');
    const sent = await sendAlternativesToTenant({ request, listing, propertyId });
    tenantNotified = sent.sent;
    alternatives = sent.count;
    await notifyOps(
      opsDashboardAnswerText({ listing, viewingRequest: request, propertyId, status, tenantNotified }),
      'dashboard decline ops copy',
    );
  } else {
    dbService.updateViewingRequest(request.id, { status: 'CANCELLED' });
    dbService.setViewingCancelledBy(request.id, 'AGENT');
    try {
      dbService.recordViewingFirstResponse(request.id);
      dbService.setViewingAgentResponseVia(request.id, 'DASHBOARD');
    } catch (err) {
      console.error(`[viewing] response stamp for #${request.id} failed: ${err.message}`);
    }
    const cancelText = tenantCancelledText(listing, request, propertyId);
    const cancelTemplate = unavailableTemplate(listing, request, propertyId, "L'agent a dû annuler cette visite");
    tenantNotified = await tellCustomer(request, {
      kind: 'visit_cancelled',
      text: cancelText,
      expectStatus: 'CANCELLED',
      fallback: { template: cancelTemplate, text: cancelText, label: 'dashboard cancellation' },
      whatsapp: () => trySend(request.lead_wa_id, cancelText, 'dashboard cancellation', cancelTemplate),
    });
    await notifyOps(
      opsDashboardAnswerText({ listing, viewingRequest: request, propertyId, status, tenantNotified }),
      'dashboard cancellation ops copy',
    );
  }

  // sendAlternativesToTenant stamps its own send; every other branch stamps here.
  if (tenantNotified && status !== 'DECLINED') markCustomerNotified(request.id);

  console.log(
    `[viewing] request #${request.id} ${status} by agent #${claimant} from the dashboard — client told: ${tenantNotified}`,
  );
  return {
    ok: true,
    status,
    unchanged: false,
    tenantNotified,
    scheduledAt: scheduledAtOut,
    ...(alternatives === undefined ? {} : { alternatives }),
  };
}

/**
 * What a CUSTOMER may do to their own viewing request from the Espace Client.
 * The mirror of DASHBOARD_TRANSITIONS, and deliberately smaller:
 *   CANCEL       they changed their plans — from any state still in play.
 *   ACCEPT_SLOT  they take the new time an agent proposed. Until now the only
 *                answer was "reply to this WhatsApp and we pass it on".
 * web/lib/viewingTimeline.js decides which buttons exist from the same rules.
 */
const CUSTOMER_TRANSITIONS = Object.freeze({
  CANCEL: Object.freeze({ from: Object.freeze(['PENDING', 'RESCHEDULED', 'CONFIRMED']), to: 'CANCELLED' }),
  ACCEPT_SLOT: Object.freeze({ from: Object.freeze(['RESCHEDULED']), to: 'CONFIRMED' }),
});

function agentCustomerCancelledText(listing, viewingRequest, propertyId) {
  return [
    `${HEADER_BRAND} Visite annulée par le client`,
    '',
    `📍 ${listingLabel(listing, propertyId)}`,
    `📅 ${viewingRequest?.requested_time || 'Créneau non précisé'}`,
    '',
    "Le client a annulé depuis son Espace Client. Aucune action n'est nécessaire.",
    schedulerLink(),
  ].join('\n');
}

function agentCustomerAcceptedSlotText(listing, viewingRequest, propertyId) {
  return [
    `${HEADER_BRAND} Créneau accepté par le client ✅`,
    '',
    `📍 ${listingLabel(listing, propertyId)}`,
    `📅 ${viewingRequest?.requested_time || 'Créneau à préciser'}`,
    '',
    'La visite est confirmée.',
    schedulerLink(),
  ].join('\n');
}

function opsCustomerAnswerText({ listing, viewingRequest, propertyId, action, agentNotified }) {
  return [
    `${HEADER_BRAND} ${action === 'CANCEL' ? 'Visite annulée' : 'Créneau accepté'} par le client (Espace Client)`,
    '',
    `📍 ${listingLabel(listing, propertyId)} (#${propertyId})`,
    `📅 ${viewingRequest?.requested_time || 'Créneau non précisé'}`,
    agentNotified ? "✅ Agent prévenu sur WhatsApp." : "⚠️ Agent NON prévenu — pas de numéro vérifié ou envoi refusé.",
    '',
    `Demande #${viewingRequest?.id}`,
  ].join('\n');
}

/**
 * A customer's answer from the Espace Client (POST
 * /admin/viewing-requests/:id/customer-response).
 *
 * AUTHORISATION IS THE LEAD'S OWN NUMBER — the customer who asked for the
 * visit, never the listing's agent (that is respondFromDashboard). A request
 * that is not theirs answers exactly like one that does not exist, so a
 * guessed id reveals nothing.
 *
 * The agent and the desk are told; the customer is not messaged on WhatsApp
 * about something they just did on the web.
 */
async function respondFromCustomer({ viewingRequestId, waId, action, via = 'the Espace Client' } = {}) {
  const rule = CUSTOMER_TRANSITIONS[action];
  if (!rule) return { ok: false, reason: 'invalid-action' };

  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  const sender = String(waId || '').replace(/\D/g, '');
  const owner = String(request?.lead_wa_id || '').replace(/\D/g, '');
  if (!request || !owner || owner !== sender) return { ok: false, reason: 'unknown-request' };

  if (request.status === rule.to) {
    return { ok: true, status: rule.to, unchanged: true, agentNotified: false };
  }
  if (!rule.from.includes(request.status)) {
    return { ok: false, reason: 'invalid-transition', current: request.status };
  }

  const propertyId = request.property_id;
  let listing = null;
  if (propertyId) {
    try {
      listing = await propertyRepository.getListingContactById(propertyId);
    } catch (err) {
      console.error(`[viewing] customer answer: listing #${propertyId} lookup failed: ${err.message}`);
    }
  }
  if (listing && request.reassigned_at && request.agent_id) {
    try {
      const assigned = await propertyRepository.getAgentContactById(request.agent_id);
      if (assigned) listing = withAgent(listing, assigned);
    } catch (err) {
      console.error(`[viewing] customer answer: assigned agent #${request.agent_id} lookup failed: ${err.message}`);
    }
  }

  // Nothing still open on WhatsApp may answer this request afterwards.
  dbService.clearPendingAgentActionsForViewing(request.id);
  dbService.clearPendingCustomerActionsForViewing(request.id);

  let agentText;
  if (action === 'CANCEL') {
    dbService.updateViewingRequest(request.id, { status: 'CANCELLED' });
    dbService.setViewingCancelledBy(request.id, 'CUSTOMER');
    agentText = agentCustomerCancelledText(listing, request, propertyId);
  } else {
    dbService.updateViewingRequest(request.id, { status: 'CONFIRMED' });
    // The instant the check-in will be asked against — same parser, same
    // refusal of a day with no hour, as the agent's own confirmation.
    const slot = parseFrenchSlot(request.requested_time, undefined, visitClock(request, listing));
    if (slot) dbService.setViewingScheduledAt(request.id, slot.iso);
    agentText = agentCustomerAcceptedSlotText(listing, request, propertyId);
  }

  // getListingContactById only returns a number for a phone-verified agent
  // (see its doc comment), so an unverified claim is never messaged.
  const agentPhone = listing?.phone_verified_at ? listing.agent_phone : null;
  const agentNotified = await tellAgentVisitUpdate({
    phone: agentPhone,
    listing,
    propertyId,
    requestId: request?.id,
    update: action === 'CANCEL' ? 'le client a annulé la visite' : 'le client accepte votre créneau',
    slot: request.requested_time,
    text: agentText,
    label: `customer ${action.toLowerCase()} agent copy`,
  });
  await notifyOps(
    opsCustomerAnswerText({ listing, viewingRequest: request, propertyId, action, agentNotified }),
    `customer ${action.toLowerCase()} ops copy`,
  );

  console.log(`[viewing] request #${request.id} ${rule.to} by its customer from ${via} — agent told: ${agentNotified}`);
  // A written trace in the customer's app of what they just did (push only).
  // eslint-disable-next-line global-require
  require('./customerAlerts').notifyVisitChanged(request, action === 'CANCEL' ? 'customer-cancelled' : 'customer-accepted');
  return { ok: true, status: rule.to, unchanged: false, agentNotified };
}

/**
 * One tapped button. Returns `{ handled: false }` for anything that isn't
 * ours so routes/webhook.js can carry on with its normal processing.
 */
// ---------------------------------------------------------------------------
// Direct contact — the agent reached the customer from their own phone
// ---------------------------------------------------------------------------

/**
 * Ask the agent, two hours after a request they have not answered, whether
 * they already contacted the customer themselves. Called once per request by
 * the viewing-contact-check sweep. A session message: it reaches an agent who
 * wrote to us in the last 24 h; one who got the alert as a template may not
 * receive it. Never throws.
 *
 * @returns {Promise<{sent: boolean, reason?: string}>}
 */
async function askAgentContactCheck(viewingRequestId) {
  try {
    const ctx = await resolveContext(viewingRequestId, null);
    if (!ctx.request) return { sent: false, reason: 'unknown-request' };
    const { listing, request, propertyId } = ctx;
    if (!listing?.agent_phone) return { sent: false, reason: 'no-agent' };
    if (!listing.phone_verified_at) return { sent: false, reason: 'agent-unverified' };
    if (listing.direct_routing_enabled === false) return { sent: false, reason: 'routing-off' };

    const to = String(listing.agent_phone).replace(/\D/g, '');
    // App first (2026-12-05): an agent with the app answers from the visit
    // on their dashboard; no app → the WhatsApp question below.
    const outcome = await pushNotify.pushFirst({
      userType: 'agent',
      agentId: listing.agent_id ?? null,
      phone: to,
      kind: 'contact_check',
      refId: request.id,
      title: 'Avez-vous contacté le client ?',
      body: `${request.lead_name || 'Un client'} attend votre réponse pour ${listingLabel(listing, propertyId)}.`,
      url: `/compte/agent/demandes?visite=${request.id}`,
      sendWhatsApp: () => askAgentContactCheckWhatsApp({ to, listing, request, propertyId }),
    });
    if (outcome.pushed) return { sent: true, channel: 'push' };
    return outcome.whatsapp;
  } catch (err) {
    console.error(`[viewing] contact check #${viewingRequestId} failed: ${err.message}`);
    return { sent: false, reason: err.message };
  }
}

async function askAgentContactCheckWhatsApp({ to, listing, request, propertyId }) {
  // Outside the agent's 24 h window (they got the template alert and never
  // wrote back): VIEWING_CONTACT_CHECK_TEMPLATE (`contact_client_verif_agent`:
  // agent, customer, listing; quick replies Oui, sur WhatsApp / Oui, par
  // appel / Pas encore = contactCheckButtons, same order).
  if (await sendTemplateOutsideWindow({
    to,
    envName: 'VIEWING_CONTACT_CHECK_TEMPLATE',
    bodyParams: [templateFirstName(listing.agent_name, 'cher partenaire'), request.lead_name || 'Un client', listingLabel(listing, propertyId)],
    buttons: contactCheckButtons(request.id),
    label: `contact check #${request.id}`,
  })) {
    return { sent: true, channel: 'template' };
  }
  try {
    await chakra.sendInteractiveButtons(to, contactCheckText({ listing, request, propertyId }), contactCheckButtons(request.id));
    return { sent: true, channel: 'buttons' };
  } catch (err) {
    console.warn(`[viewing] contact check #${request.id}: interactive failed (${err.message}) — numbered text`);
  }
  const ok = await trySend(to, contactCheckText({ listing, request, propertyId, withMenu: true }), `contact check #${request.id}`);
  // A typed "1" carries no request id, so claim this agent's next message.
  if (ok) dbService.setPendingAgentAction({ waId: to, kind: PENDING_KINDS.contactCheck, viewingRequestId: request.id });
  return ok ? { sent: true, channel: 'session-numbered' } : { sent: false, reason: 'send-failed' };
}

/**
 * The agent's answer to the contact check (a tap or a typed 1/2/3). `channel`
 * null is "Pas encore": nothing is recorded, the alert's three buttons are
 * sent again, and the 15-minute escalation goes ahead if nothing follows.
 */
async function handleContactCheckAnswer({ request, listing, propertyId, from, channel }) {
  dbService.clearPendingAgentAction(from);
  if (channel) {
    const recorded = dbService.recordViewingDirectContact(request.id, { channel, by: 'AGENT_WHATSAPP' });
    // Still unanswered: "contacted" is not "agreed", so ask the one question
    // left — with the three answers, so an agreed visit is CONFIRMED (and the
    // customer told) from this tap, not left PENDING (2026-11-09, request #19).
    // The agent has just tapped, so this session message arrives.
    if (['PENDING', 'RESCHEDULED'].includes(request.status)) {
      const question = [
        `${HEADER_BRAND} Merci, c'est noté. 🙏 La visite est-elle fixée avec le client ?`,
        `📍 ${listingLabel(listing, propertyId)}`,
        `👤 ${request.lead_name || 'Client'}`,
        `📅 ${request.requested_time || 'Créneau à convenir'}`,
        '',
        'Répondez avec un bouton : nous prévenons le client.',
      ].join('\n');
      const to = String(from).replace(/\D/g, '');
      let asked = false;
      try {
        await chakra.sendInteractiveButtons(to, question, viewingButtons(request.id));
        asked = true;
      } catch (err) {
        console.warn(`[viewing] request #${request.id}: "visite fixée ?" buttons failed (${err.message}) — numbered text`);
        asked = await trySend(to, `${question}\n${buttonFallbackText()}`, 'visit fixed question');
      }
      // A typed "1" or "ok" answers it too (handleAgentTextReply).
      dbService.setPendingAgentAction({ waId: to, kind: PENDING_KINDS.viewingResponse, viewingRequestId: request.id });
      console.log(
        `[viewing] request #${request.id}: agent ${from} says customer contacted by ${channel} (recorded: ${recorded}) — asked if the visit is fixed (sent: ${asked})`,
      );
      return { action: 'direct-contact', channel, recorded, askedIfFixed: asked };
    }
    await trySend(from, CONTACT_RECORDED_TEXT, 'contact recorded');
    console.log(`[viewing] request #${request.id}: agent ${from} says customer contacted by ${channel} (recorded: ${recorded})`);
    return { action: 'direct-contact', channel, recorded };
  }
  if (request.status !== 'PENDING') {
    // Answered through the loop in the meantime: nothing left to re-ask.
    await trySend(from, `${HEADER_BRAND} C'est noté, merci. 🙏`, 'contact not yet (answered)');
    return { action: 'contact-not-yet', alreadyAnswered: true };
  }
  const lead = { name: request.lead_name, wa_id: request.lead_wa_id };
  const text = `${CONTACT_NOT_YET_TEXT}\n\n${agentMessage({ listing, lead, viewingRequest: request, propertyId })}`;
  try {
    await chakra.sendInteractiveButtons(String(from).replace(/\D/g, ''), text, viewingButtons(request.id));
  } catch (err) {
    console.warn(`[viewing] request #${request.id}: buttons after "pas encore" failed (${err.message}) — numbered text`);
    await trySend(from, `${text}\n${buttonFallbackText()}`, 'contact not yet');
    dbService.setPendingAgentAction({ waId: from, kind: PENDING_KINDS.viewingResponse, viewingRequestId: request.id });
  }
  console.log(`[viewing] request #${request.id}: agent ${from} has not contacted the customer yet`);
  return { action: 'contact-not-yet' };
}

/**
 * Record a direct contact told to us on the web: the agent from their
 * dashboard (`by` AGENT_DASHBOARD, authorised by agents.id exactly like
 * respondFromDashboard) or the desk (`by` DESK, the console checked the
 * admin's permission). Sends nothing to anybody.
 *
 * @returns {{ok: boolean, reason?: string, recorded?: boolean}}
 */
async function recordDirectContact({ viewingRequestId, channel, by, agentId = null } = {}) {
  const request = dbService.getViewingRequestWithLead(viewingRequestId);
  if (!request) return { ok: false, reason: 'unknown-request' };
  if (!dbService.DIRECT_CONTACT_CHANNELS.includes(channel)) return { ok: false, reason: 'invalid-channel' };
  if (by !== 'AGENT_DASHBOARD' && by !== 'DESK') return { ok: false, reason: 'invalid-source' };
  if (['DECLINED', 'CANCELLED'].includes(request.status)) return { ok: false, reason: 'request-closed' };

  if (by === 'AGENT_DASHBOARD') {
    let listing = null;
    if (request.property_id) {
      try {
        listing = await propertyRepository.getListingContactById(request.property_id);
      } catch (err) {
        console.error(`[viewing] direct contact: listing #${request.property_id} lookup failed: ${err.message}`);
      }
    }
    const claimant = agentId == null ? '' : String(agentId);
    const stampedAgent = request.agent_id == null ? '' : String(request.agent_id);
    const listingAgent = listing?.agent_id == null ? '' : String(listing.agent_id);
    const authorised = Boolean(claimant) && (
      request.reassigned_at ? stampedAgent === claimant : listingAgent === claimant || stampedAgent === claimant
    );
    if (!authorised) return { ok: false, reason: 'not-this-requests-agent' };
  }

  const recorded = dbService.recordViewingDirectContact(request.id, { channel, by });
  // The WhatsApp check may still be waiting on a typed answer; it is settled.
  if (recorded) dbService.clearPendingAgentActionsForViewing(request.id);
  console.log(`[viewing] request #${request.id}: direct contact by ${channel} recorded from ${by} (new: ${recorded})`);
  return { ok: true, recorded };
}

async function handleViewingButtonReply({ from, replyId }) {
  const parsed = parseViewingButtonId(replyId);
  if (!parsed) return { handled: false };

  const ctx = await resolveContext(parsed.viewingRequestId, from);
  if (!ctx.request) {
    console.warn(`[viewing] button '${replyId}' from ${from} names no real request`);
    return { handled: true, ignored: 'unknown-request' };
  }
  if (!ctx.authorised) {
    // Not an error worth telling the sender about: answering a stranger with
    // "that request belongs to someone else" confirms the id is real.
    console.warn(`[viewing] button '${replyId}' from ${from} refused — ${ctx.reason}`);
    return { handled: true, ignored: ctx.reason };
  }

  const args = { ...ctx, from };
  if (parsed.action === 'accept') return { handled: true, ...(await handleAccept(args)) };
  if (parsed.action === 'reschedule') return { handled: true, ...(await handleReschedule(args)) };
  if (parsed.action === 'slot_ok') return { handled: true, ...(await handleSlotOk(args)) };
  if (parsed.action === 'slot_edit') return { handled: true, ...(await handleSlotEdit(args)) };
  if (Object.prototype.hasOwnProperty.call(CONTACT_CHECK_BY_ACTION, parsed.action)) {
    const channel = CONTACT_CHECK_BY_ACTION[parsed.action];
    return { handled: true, ...(await handleContactCheckAnswer({ ...args, channel })) };
  }
  return { handled: true, ...(await handleDecline(args)) };
}

// ---------------------------------------------------------------------------
// Typed answers to a question we asked
// ---------------------------------------------------------------------------

/**
 * The agent typed something and we are waiting on an answer from them.
 *
 * Returns `{ handled: false }` whenever the text is not a plausible answer,
 * so the message falls through to the normal listing-intake pipeline. That is
 * the same posture routes/webhook.js's sale-price follow-up already takes,
 * and it is what keeps a real property advert from being eaten because a
 * questionnaire happened to be open.
 */
/**
 * The agent's first message after a TEMPLATE alert (pending VIEWING_ALERT).
 *
 *   - "1"/"2"/"3", or a plain yes ("ok je confirme") -> answered, exactly as a
 *     tap would be;
 *   - any other short text with no photo and no figure ("comment faire ?",
 *     "c'est où ?") -> asked once which of the three they mean, with the
 *     buttons (numbered text when buttons fail); the pending question becomes
 *     VIEWING_RESPONSE, so the next "1" or "ok" lands;
 *   - anything longer, with a figure or with media -> not ours: it falls
 *     through to listing intake, and the claim stays for the next message.
 *
 * Only while the request is still PENDING and the sender is still its agent.
 */
async function handleTemplateAlertReply({ ctx, from, text, hasMedia = false }) {
  if (!ctx.authorised || ctx.request.status !== 'PENDING') {
    dbService.clearPendingAgentAction(from);
    return { handled: false };
  }
  const args = { ...ctx, from };
  const choice = parseNumberedChoice(text);
  if (choice === 2) return { handled: true, ...(await handleReschedule(args)) };
  if (choice === 3) return { handled: true, ...(await handleDecline(args)) };
  if (choice === 1 || (!hasMedia && isPlainAccept(text))) {
    console.log(`[viewing] request #${ctx.request.id}: typed reply to the template alert read as an accept`);
    return { handled: true, ...(await handleAccept(args)) };
  }

  const raw = String(text || '').trim();
  if (hasMedia || !raw || raw.length > 80 || /\d/.test(raw)) return { handled: false };

  const question = [
    `${HEADER_BRAND} Votre réponse concerne la demande de visite ?`,
    `📍 ${listingLabel(ctx.listing, ctx.propertyId)}`,
    `👤 ${ctx.request.lead_name || 'Client'}`,
    `📅 ${ctx.request.requested_time || 'Créneau à convenir'}`,
  ].join('\n');
  const to = String(from).replace(/\D/g, '');
  let sent = false;
  try {
    await chakra.sendInteractiveButtons(to, question, viewingButtons(ctx.request.id));
    sent = true;
  } catch (err) {
    console.warn(`[viewing] clarify buttons failed for ${to} (${err.message}) — numbered text`);
    sent = await trySend(to, `${question}\n${buttonFallbackText()}`, 'alert clarify');
  }
  dbService.setPendingAgentAction({
    waId: to,
    kind: PENDING_KINDS.viewingResponse,
    viewingRequestId: ctx.request.id,
  });
  console.log(`[viewing] request #${ctx.request.id}: unclear reply to the template alert — asked which answer (sent: ${sent})`);
  return { handled: true, action: 'clarify', sent };
}

async function handleAgentTextReply({ from, text, hasMedia = false }) {
  const pending = dbService.getPendingAgentAction(from);
  if (!pending) return { handled: false };

  const ctx = await resolveContext(pending.viewing_request_id, from);
  if (!ctx.request) {
    dbService.clearPendingAgentAction(from);
    return { handled: false };
  }

  if (pending.kind === 'VISIT_DONE') {
    // The bon de visite question (services/visitReceipt.js — required here, not
    // at the top: it requires this module).
    // eslint-disable-next-line global-require
    return require('./visitReceipt').handleVisitDoneTextReply({ from, text, pending });
  }

  if (pending.kind === PENDING_KINDS.viewingAlert) {
    return handleTemplateAlertReply({ ctx, from, text, hasMedia });
  }

  if (pending.kind === PENDING_KINDS.viewingResponse) {
    const choice = parseNumberedChoice(text) || (isPlainAccept(text) ? 1 : null);
    if (!choice) return { handled: false };
    const args = { ...ctx, from };
    if (choice === 1) return { handled: true, ...(await handleAccept(args)) };
    if (choice === 2) return { handled: true, ...(await handleReschedule(args)) };
    return { handled: true, ...(await handleDecline(args)) };
  }

  if (pending.kind === PENDING_KINDS.contactCheck) {
    const choice = parseNumberedChoice(text);
    if (!choice) return { handled: false };
    return {
      handled: true,
      ...(await handleContactCheckAnswer({ ...ctx, from, channel: CONTACT_CHECK_BY_CHOICE[choice] })),
    };
  }

  if (pending.kind === PENDING_KINDS.scheduleTime) {
    // Typed answer to "what date and time exactly?". Unparseable text falls
    // through to ordinary intake rather than being eaten — the same posture
    // every other branch here takes, and what stops a real property advert
    // being swallowed because a question happened to be open.
    const clock = visitClock(ctx.request, ctx.listing);
    const slot = parseFrenchSlot(text, undefined, clock);
    if (!slot) return { handled: false };

    dbService.setViewingScheduledAt(ctx.request.id, slot.iso);
    dbService.clearPendingAgentAction(from);
    await trySend(from, slotAgreedText(slot.iso, clock), 'slot agreed');
    console.log(`[viewing] request #${ctx.request.id} scheduled for ${slot.iso} by ${from}`);
    return { handled: true, action: 'slot-set', scheduledAt: slot.iso };
  }

  if (pending.kind === PENDING_KINDS.reschedule) {
    const proposed = String(text || '').trim().slice(0, 200);
    if (!proposed) return { handled: false };
    dbService.updateViewingRequest(ctx.request.id, { requestedTime: proposed });
    // A reschedule that names a real instant also pins the check-in to it.
    // The customer still has to agree, so the status stays RESCHEDULED — but
    // when they do, there is already a slot to count from.
    const rescheduled = parseFrenchSlot(proposed, undefined, visitClock(ctx.request, ctx.listing));
    if (rescheduled) dbService.setViewingScheduledAt(ctx.request.id, rescheduled.iso);
    dbService.clearPendingAgentAction(from);

    const told = await sendProposalToCustomer({
      request: ctx.request, listing: ctx.listing, propertyId: ctx.propertyId, proposed,
    });
    if (told) markCustomerNotified(ctx.request.id);
    await recordProposalSent({
      request: ctx.request, listing: ctx.listing, propertyId: ctx.propertyId, proposed, tenantNotified: told,
    });
    await trySend(
      from,
      `${HEADER_BRAND} Nouveau créneau transmis au client : ${proposed} ✅`,
      'reschedule ack',
    );
    console.log(`[viewing] request #${ctx.request.id} rescheduled to "${proposed}" — client told: ${told}`);
    return { handled: true, action: 'reschedule-proposed', proposed, tenantNotified: told };
  }

  if (pending.kind === PENDING_KINDS.declineReason) {
    const reason = parseDeclineReason(text);
    if (!reason) return { handled: false };
    dbService.setViewingDeclineReason(ctx.request.id, `${reason} — ${DECLINE_REASONS[reason]}`);
    dbService.setViewingDeclineCode(ctx.request.id, AGENT_DECLINE_REASON_CODES[reason], 'AGENT');

    if (reason === 1) {
      // The property is gone. Retire it now on what the agent told us, and
      // ask for the figure that upgrades 'under_offer' to a real 'closed'
      // transaction record — the same two-step the WhatsApp status flow in
      // routes/webhook.js already performs, landing on the same columns.
      await takeListingOffMarket(ctx, from);
      return { handled: true, action: 'declined-already-taken', awaiting: PENDING_KINDS.closingPrice };
    }

    dbService.clearPendingAgentAction(from);
    await trySend(from, DECLINE_THANKS, 'decline thanks');
    await notifyOps(
      opsDeclineText({ ...ctx, viewingRequest: ctx.request, reasonCode: reason, closedPrice: null }),
      'ops decline note',
    );
    console.log(`[viewing] request #${ctx.request.id} decline reason = ${reason} (${DECLINE_REASONS[reason]})`);
    return { handled: true, action: 'declined-reason-recorded', reason };
  }

  if (pending.kind === PENDING_KINDS.closingPrice) {
    // services/priceExtraction.js: a bare figure is written straight away,
    // exactly as before; one read out of a sentence or by the model is read
    // back first; a property advert or a franc amount is never taken as one.
    const parsed = await priceExtraction.parseAgentPriceResponse(text);
    if (parsed.declined) return { handled: true, ...(await skipClosingPrice(ctx, from)) };
    if (parsed.amount === null) {
      if (parsed.reason === 'cdf') {
        await trySend(from, CLOSING_PRICE_USD_ONLY, 'closing price usd only');
        return { handled: true, action: 'closing-price-needs-usd' };
      }
      return { handled: false };
    }
    if (parsed.needsConfirmation) {
      dbService.setPendingAgentAction({
        waId: from,
        kind: PENDING_KINDS.closingPriceConfirm,
        viewingRequestId: ctx.request.id,
        amount: parsed.amount,
      });
      await trySend(from, closingPriceConfirmText(parsed.amount), 'closing price confirm');
      console.log(`[viewing] property #${ctx.propertyId} closing price ${parsed.amount} read (${parsed.source}) — awaiting OUI`);
      return {
        handled: true,
        action: 'closing-price-confirm-asked',
        amount: parsed.amount,
        source: parsed.source,
        awaiting: PENDING_KINDS.closingPriceConfirm,
      };
    }
    return { handled: true, ...(await recordClosingPrice(ctx, from, parsed.amount)) };
  }

  if (pending.kind === PENDING_KINDS.closingPriceConfirm) {
    const amount = Number(pending.amount);
    if (priceExtraction.isAffirmative(text) && Number.isFinite(amount) && amount > 0) {
      return { handled: true, ...(await recordClosingPrice(ctx, from, amount)) };
    }
    // A corrected figure replaces the one we read back — it is the agent's
    // own bare answer, which is the most certain form there is.
    const corrected = priceExtraction.parseBarePrice(text);
    if (corrected !== null) return { handled: true, ...(await recordClosingPrice(ctx, from, corrected)) };
    if (/^(non|no)[\s!.]*$/.test(fold(text))) {
      dbService.setPendingAgentAction({
        waId: from,
        kind: PENDING_KINDS.closingPrice,
        viewingRequestId: ctx.request.id,
      });
      await trySend(from, CLOSING_PRICE_REASK, 'closing price re-ask');
      return { handled: true, action: 'closing-price-reasked', awaiting: PENDING_KINDS.closingPrice };
    }
    if (priceExtraction.isPriceDeclined(text)) return { handled: true, ...(await skipClosingPrice(ctx, from)) };
    return { handled: false };
  }

  return { handled: false };
}

/**
 * Write the close: sold_price + sold_at + price_source in one UPDATE, the
 * asking price back for the delta, and a receipt stating both. The delta is
 * computed here for the message only — it is derived again at read time
 * everywhere else and never stored.
 */
async function recordClosingPrice(ctx, from, amount) {
  dbService.clearPendingAgentAction(from);
  let recorded = false;
  let listPrice = ctx.listing?.price != null ? Number(ctx.listing.price) : null;
  try {
    const result = await require('./postgres').recordSoldPrice(remotePropertyIdFor(ctx), amount, {
      source: PRICE_SOURCE_WHATSAPP,
    });
    recorded = result.updated;
    if (result.listPrice != null) listPrice = result.listPrice;
  } catch (err) {
    console.error(`[viewing] could not close property #${ctx.propertyId}: ${err.message}`);
  }
  const delta = priceExtraction.computePriceDelta(listPrice, amount);

  await trySend(from, closingPriceThanksText(amount, listPrice, delta), 'closing price thanks');
  await notifyOps(
    opsDeclineText({ ...ctx, viewingRequest: ctx.request, reasonCode: 1, closedPrice: amount, listPrice, delta }),
    'ops closed note',
  );
  console.log(
    `[viewing] property #${ctx.propertyId} closed at ${amount} (list ${listPrice ?? '?'}, `
      + `delta ${delta.deltaPct ?? '?'}%, written: ${recorded})`,
  );
  return {
    action: 'closing-price-recorded',
    amount,
    recorded,
    listPrice,
    deltaUsd: delta.deltaUsd,
    deltaPct: delta.deltaPct,
    source: PRICE_SOURCE_WHATSAPP,
  };
}

/**
 * No price given: the listing stays as takeListingOffMarket left it — closed
 * with sold_price NULL (off the site), or under offer when it could not be
 * closed. No price is invented.
 */
async function skipClosingPrice(ctx, from) {
  dbService.clearPendingAgentAction(from);
  await trySend(from, CLOSING_PRICE_SKIPPED, 'closing price skipped');
  await notifyOps(
    opsDeclineText({ ...ctx, viewingRequest: ctx.request, reasonCode: 1, closedPrice: null }),
    'ops closed note',
  );
  return { action: 'closing-price-skipped' };
}

/** The engine-side listing row behind a Postgres property, if we have one. */
function remotePropertyIdFor(ctx) {
  return Number(ctx.propertyId);
}

/** Told to the agent when their "déjà loué / vendu" took the listing off the site. */
function listingTakenDownText(propertyId) {
  return [
    `${HEADER_BRAND} C'est noté : l'annonce n° ${propertyId} est retirée du site (louée / vendue).`,
    `Erreur ? Remettez-la en ligne depuis votre espace : ${SITE_URL}/compte/agent/biens`,
  ].join('\n');
}

const LISTING_GONE_NOTICE = "Ce bien n'est plus disponible";

/**
 * The listing's own agent answered "1 — Bien déjà loué / vendu" (2026-11-11,
 * owner): the listing leaves the site at once as let / sold, without a price
 * (optional since 2026-11-09; the closing-price question that follows fills
 * it), and every other customer with a live visit on it is told and offered
 * similar homes. A reassigned agent is authorised on the VISIT, not on the
 * listing: postgres.closeListingFromAgent refuses, and the listing is only
 * marked under offer, as before.
 */
async function takeListingOffMarket(ctx, from) {
  const pg = require('./postgres');
  const remoteId = remotePropertyIdFor(ctx);
  let closed = false;
  let underOffer = false;
  try {
    closed = await pg.closeListingFromAgent(remoteId, ctx.listing?.agent_id ?? null);
    if (!closed) underOffer = await pg.markPropertyUnderOffer(remoteId);
  } catch (err) {
    console.error(`[viewing] could not take property #${ctx.propertyId} off the site: ${err.message}`);
  }
  console.log(`[viewing] property #${ctx.propertyId} ${closed ? 'closed (let/sold, off the site)' : `not closed — under_offer written: ${underOffer}`}`);

  if (closed) {
    dbService.markViewingListingClosed(ctx.request.id);
    await trySend(from, listingTakenDownText(ctx.propertyId), 'listing taken down');

    // Everyone else waiting on a visit of this listing: declined with the
    // same reason, and offered similar homes. The agent is not asked again.
    const others = dbService.listLiveViewingsOnProperty(ctx.propertyId, ctx.request.id);
    for (const other of others) {
      try {
        dbService.updateViewingRequest(other.id, { status: 'DECLINED' });
        dbService.setViewingDeclineReason(other.id, `1 — ${DECLINE_REASONS[1]} (annonce retirée, demande #${ctx.request.id})`);
        dbService.setViewingDeclineCode(other.id, 'PROPERTY_NO_LONGER_AVAILABLE', 'AGENT');
        dbService.clearPendingAgentActionsForViewing(other.id);
        const alternatives = await sendAlternativesToTenant({
          request: other, listing: ctx.listing, propertyId: ctx.propertyId, notice: LISTING_GONE_NOTICE,
        });
        console.log(`[viewing] request #${other.id} declined: property #${ctx.propertyId} is let/sold — ${alternatives.count} alternative(s), told: ${alternatives.sent}`);
      } catch (err) {
        console.error(`[viewing] closing request #${other.id} on taken-down property #${ctx.propertyId} failed: ${err.message}`);
      }
    }
  }

  dbService.setPendingAgentAction({
    waId: from,
    kind: PENDING_KINDS.closingPrice,
    viewingRequestId: ctx.request.id,
  });
  await trySend(from, CLOSING_PRICE_ASK, 'closing price ask');
  return { closed, underOffer };
}

module.exports = {
  senderForTemplate,
  templateOptions,
  templateValue,
  notifyViewingRequest,
  sendViewingAlertWhatsApp,
  sendViewingAlertFallback,
  tellCustomer,
  sendSimilarHomesTemplate,
  tellAgentVisitUpdate,
  sendCustomerVisitFallback,
  pushBodyFrom,
  notifyViewingRequestInBackground,
  reassignViewing,
  nudgeViewingAgent,
  AGENT_DECLINE_REASON_CODES,
  closingPriceConfirmText,
  closingPriceThanksText,
  CLOSING_PRICE_USD_ONLY,
  PRICE_SOURCE_WHATSAPP,
  opsNumber,
  warnIfOpsUnconfigured,
  notifyOps,
  // Exposed for scripts/verify-pipeline.js.
  agentMessage,
  opsMessage,
  listingLabel,
  displayPhone,
  listingLink,
  HEADER,
  viewingButtons,
  buttonFallbackText,
  BUTTON_PREFIX,
  slotConfirmButtons,
  slotConfirmText,
  slotAgreedText,
  SCHEDULE_ASK,
  // Direct contact (the 2-hour check, the dashboard and the desk).
  askAgentContactCheck,
  recordDirectContact,
  contactCheckButtons,
  contactCheckText,
  CONTACT_RECORDED_TEXT,
  // The feedback loop.
  handleViewingButtonReply,
  handleAgentTextReply,
  respondFromDashboard,
  confirmFromDesk,
  PROPOSAL_PENDING_KIND,
  proposalButtons,
  parseProposalButtonId,
  isPlainRefusal,
  sendProposalToCustomer,
  answerProposalFromCustomer,
  handleProposalButtonReply,
  handleProposalTextReply,
  opsProposalText,
  DASHBOARD_TRANSITIONS,
  respondFromCustomer,
  CUSTOMER_TRANSITIONS,
  tenantCancelledText,
  opsDashboardAnswerText,
  parseViewingButtonId,
  parseNumberedChoice,
  isPlainAccept,
  parseDeclineReason,
  parseClosingPrice,
  isPriceDeclined,
  tenantAcceptedText,
  tenantRescheduleText,
  tenantAlternativesText,
  opsDeclineText,
  DECLINE_SURVEY_TEXT,
  CLOSING_PRICE_ASK,
  DECLINE_REASONS,
  PENDING_KINDS,
  // Shared with services/visitReceipt.js (bon de visite).
  resolveContext,
  trySend,
  sendWithButtons,
  withAgent,
  pickedSlot,
  // Shared with services/directVisit.js (« Visite fixée » on a direct contact).
  confirmedTemplate,
  markCustomerNotified,
  schedulerLink,
  visitClock,
  HEADER_BRAND,
};
