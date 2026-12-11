/**
 * routes/webhook.js
 *
 * Inbound webhook for Chakra Chat.
 *
 * Pipeline: Chakra payload -> services/openai.js -> services/db.js -> services/chakra.js
 *
 * Mounted at POST /webhook by index.js.
 */

const crypto = require('crypto');
const express = require('express');

const { parseMessage, draftContextFromListing } = require('../services/openai');
const {
  insertListing,
  attributeListingToAgent,
  findByWamid,
  findLatestPendingListing,
  setDraftAsideAsCustomerMessage,
  clearOnboardingSession,
  findRecentPublishedListing,
  resyncListing,
  findListingAwaitingSalePrice,
  setAwaitingSalePrice,
  getActiveConversation,
  publishListing,
  expandAndPublishListing,
  applyListingCorrection,
  getListing,
  touchEngineMarker,
} = require('../services/db');
const chakra = require('../services/chakra');
const { statusEventsOf, recordStatusEvents } = require('../services/sendStatus');
const { recordInbound, lastInboundAt } = require('../services/sessionWindow');
const messageLog = require('../services/messageLog');
const { scheduleReferralAnnouncement } = require('../services/referralAnnounce');
const { persistImages, persistVideos } = require('../services/mediaStorage');
const mediaRetry = require('../services/mediaRetry');
const listingMedia = require('../services/listingMedia');
const { inferListingLocation, communeNamedIn, placeKey } = require('../services/locations');
const { handleBuyerMessage } = require('../services/buyerConversation');
const { matchQuickReply, FALLBACK_REPLY } = require('../services/quickReplies');
const supportHandoff = require('../services/supportHandoff');

/** How long after the assistant's last turn a message still continues that search. */
const BUYER_FOLLOW_UP_MS = 2 * 60 * 60 * 1000;

/**
 * This sender's open assistant conversation, if it moved in the last 2 h and
 * the AI still answers it (a human-taken thread stays with the human).
 */
function recentBuyerConversation(from, now = Date.now()) {
  const conversation = getActiveConversation(from);
  if (!conversation || !conversation.ai_active) return null;
  const at = Date.parse(`${String(conversation.updated_at || conversation.created_at || '').replace(' ', 'T')}Z`);
  return Number.isFinite(at) && now - at < BUYER_FOLLOW_UP_MS ? conversation : null;
}

/** Senders who got FALLBACK_REPLY, and when — one process, so memory is enough. */
const fallbackSentAt = new Map();
const FALLBACK_QUIET_MS = 30 * 60 * 1000;
const { extractPdfText } = require('../services/documentText');
const onboarding = require('../services/agentOnboarding');
const listingBoundary = require('../services/listingBoundary');
const groupRelay = require('../services/groupRelay');
const listingCard = require('../services/listingCard');
const voiceNotes = require('../services/voiceNotes');
const phoneChallenges = require('../services/phoneChallenges');
const agentDigest = require('../services/agentDigest');
const {
  handleViewingButtonReply,
  handleAgentTextReply,
  handleProposalButtonReply,
} = require('../services/viewingNotifications');
const {
  handleCheckinButtonReply,
  handleCustomerTextReply,
} = require('../services/viewingSweeps');
const {
  handleAvailabilityButtonReply,
  handleAvailabilityTextReply,
} = require('../services/availabilityCheck');
const { handleStatusButtonReply } = require('../services/agentStatusCheck');
const { handleVisitDoneButtonReply } = require('../services/visitReceipt');
const { handleTapButtonReply } = require('../services/contactTapAlert');
const { handleLeadButtonReply } = require('../services/leadClaims');
const practicalFacts = require('../services/practicalFacts');
const { handleAgentCommand, parseAgentCommand } = require('../services/agentCommands');
const { handleListingEnquiry, carriesEnquiryOpening } = require('../services/listingEnquiry');
const customerIdentity = require('../services/customerIdentity');
const { handleContactLink } = require('../services/contactRelay');
const salesReferral = require('../services/salesReferral');
const opsDesk = require('../services/opsDesk');
const listingQuota = require('../services/listingQuota');
const resendGuard = require('../services/resendGuard');

const router = express.Router();

// HMAC-SHA256 webhook verification (apidocs.chakrahq.com/doc-919167): Chakra
// signs every delivery with the team's "HMAC secret" (set in their dashboard
// under Admin > Team > Secrets) over the raw request body, sent as
// `X-Chakra-Signature-256` — hex-encoded, no 'sha256=' prefix (unlike Meta's
// own scheme, which index.js's /webhook/meta path uses).
//
// Fails closed like the legacy path: with no secret configured, every request
// is rejected unless ALLOW_UNSIGNED_WEBHOOKS=true is set explicitly for local
// testing — a missing secret in production is a misconfiguration, not a
// reason to start trusting unauthenticated traffic.
const WEBHOOK_HMAC_SECRET = process.env.CHAKRA_WEBHOOK_HMAC_SECRET;
const ALLOW_UNSIGNED_WEBHOOKS = process.env.ALLOW_UNSIGNED_WEBHOOKS === 'true';

/** A bare amount: "1200", "1 200", "1200$", "1.200 USD". Null if not one.
 *  Anchored on purpose: a sentence that merely CONTAINS a number is not an
 *  answer to "at what price?", and must never close a transaction without the
 *  confirmation step services/viewingNotifications.js adds for that case.
 *  One definition now, in services/priceExtraction.js — the copy that used to
 *  live here existed only to dodge a require cycle that module does not have. */
const { parseBarePrice: parseSalePrice } = require('../services/priceExtraction');

/** "passer", "non", "skip" — declining to state the sale price. */
function isDeclined(text) {
  return /^(?:passer?|non|no|skip|prefere?\s*pas|je\s*prefere\s*pas|pas\s*maintenant)[\s!.]*$/i.test(
    String(text || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''),
  );
}

/** Constant-time compare; a length mismatch is already a mismatch. */
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function verifyWebhookSecret(req, res, next) {
  if (!WEBHOOK_HMAC_SECRET) {
    if (ALLOW_UNSIGNED_WEBHOOKS) {
      console.warn(
        '[chakra] CHAKRA_WEBHOOK_HMAC_SECRET unset — skipping verification (ALLOW_UNSIGNED_WEBHOOKS=true)',
      );
      return next();
    }
    console.error('[chakra] CHAKRA_WEBHOOK_HMAC_SECRET is not set — rejecting webhook');
    return res.sendStatus(500);
  }

  const signature = req.get('x-chakra-signature-256');
  if (!signature) {
    console.warn('[chakra] rejected — no X-Chakra-Signature-256 header');
    return res.sendStatus(401);
  }

  // `verify` only runs when body-parser handles the request, so an absent
  // rawBody means there was nothing signable to begin with.
  if (!req.rawBody?.length) {
    console.warn('[chakra] rejected — empty or unparsed body');
    return res.sendStatus(401);
  }

  const expected = crypto.createHmac('sha256', WEBHOOK_HMAC_SECRET).update(req.rawBody).digest('hex');

  if (!safeEqual(signature, expected)) {
    console.warn('[chakra] rejected — signature mismatch');
    return res.sendStatus(401);
  }

  return next();
}

/**
 * Normalise an inbound payload into `{ wamid, from, text, type }` entries.
 *
 * Chakra's send API is a pass-through of Meta's, so its inbound webhook is
 * expected to be Meta-shaped too (entry[].changes[].value.messages[]). That is
 * the primary path. The flatter shapes are tolerated as a fallback because the
 * inbound contract is not published — verify against a real Chakra delivery and
 * delete whichever branches turn out to be dead.
 */
/**
 * Normalise one WhatsApp message object (Meta's shape, which Chakra passes
 * through verbatim inside its own envelope).
 *
 * @param {Object} message      The message object itself.
 * @param {Array}  [contacts]   Sibling `contacts` array, for the profile name.
 * @param {string} [fallbackWamid] Envelope-level id, used if the message has none.
 * @returns {Object|null} Normalised message, or null if there is no sender.
 */
function normaliseMessage(message, contacts = [], fallbackWamid = null) {
  if (!message || typeof message !== 'object') return null;

  const list = Array.isArray(contacts) ? contacts : [];
  const from = message.from || message.sender || message.msisdn || list[0]?.wa_id;
  if (!from) return null;

  // A tapped reply button (or a picked list row). `id` is ours — it is
  // whatever we put in the outbound payload, so it is the only part that
  // carries meaning; `title` is the label the agent saw and is used as the
  // message text so anything downstream that only understands text still
  // reads something sensible rather than a null.
  //
  // Without this, a button tap arrives with no text and no media, fails
  // isUsable(), matches no UNSUPPORTED_MESSAGE_TYPES entry, and is dropped in
  // silence — which is exactly how a 3-way feedback loop would appear to work
  // while doing nothing at all.
  const buttonReply =
    message.interactive?.button_reply ??
    message.interactive?.list_reply ??
    // Meta's older quick-reply shape, still emitted by some providers.
    (message.button ? { id: message.button.payload, title: message.button.text } : null);

  const text =
    message.text?.body ??
    (typeof message.text === 'string' ? message.text : undefined) ??
    message.image?.caption ??
    message.video?.caption ??
    message.caption ??
    message.body ??
    (buttonReply?.title ? String(buttonReply.title) : undefined) ??
    null;

  // Media references: an id needs a download hop, a url can be fetched directly.
  // Real Chakra payloads carry BOTH for images, so keep the pair together and let
  // the download step decide which route works.
  const media = [];
  const candidates = [
    message.image,
    // Videos are kept and published with the listing (services/listingMedia.js),
    // tagged with a video mime type so the burst splits them from photos.
    message.video ? { ...message.video, mime_type: message.video.mime_type || 'video/mp4' } : null,
    // A PDF flyer is a real listing, not an unsupported attachment (see
    // services/documentText.js). Other document types are deliberately left
    // out so they still get the "send text or a photo" reply.
    looksLikePdf(message.document) ? message.document : null,
    // Voice notes are transcribed (services/voiceNotes.js). Tagged with an
    // audio mime type so the burst splits them from photos by that alone.
    message.audio ? { ...message.audio, mime_type: message.audio.mime_type || 'audio/ogg' } : null,
    message.voice ? { ...message.voice, mime_type: message.voice.mime_type || 'audio/ogg' } : null,
    message.media,
    message.attachment,
    ...(Array.isArray(message.attachments) ? message.attachments : []),
    ...(Array.isArray(message.media) ? message.media : []),
  ].filter((entry) => entry && typeof entry === 'object');

  for (const entry of candidates) {
    const id = entry.id ? String(entry.id) : null;
    const url = typeof (entry.url || entry.link) === 'string' ? entry.url || entry.link : null;
    if (id || url) {
      media.push({ id, url, mimeType: entry.mime_type || entry.mimeType || null });
    }
  }

  const wamid = message.id || message.message_id || fallbackWamid || null;

  const profile =
    list.find((c) => c.wa_id === from)?.profile?.name ??
    list[0]?.profile?.name ??
    message.profile_name ??
    message.name;

  // When the sender pressed Send (seconds), and the message they quoted with
  // "Répondre" (2026-11-24): a forwarded video's webhook can arrive after the
  // next post's text, and a video sent on its own names its listing by quoting
  // it (services/groupRelay.js).
  const sentAt = Number.parseInt(message.timestamp, 10);
  const contextWamid = message.context?.id || message.context?.message_id || null;

  return {
    wamid: wamid ? String(wamid) : null,
    from: String(from).replace(/^\+/, ''),
    type: message.type || (media.length ? 'image' : 'text'),
    text: text === null || text === undefined ? null : String(text),
    media,
    profileName: profile,
    replyId: buttonReply?.id ? String(buttonReply.id) : null,
    timestamp: Number.isFinite(sentAt) ? sentAt : null,
    contextWamid: contextWamid ? String(contextWamid) : null,
  };
}

/** Is this attachment a PDF? Checked on the declared mime type AND the
 *  filename, since WhatsApp sometimes sends application/octet-stream. */
function looksLikePdf(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const mime = String(entry.mime_type || entry.mimeType || '').toLowerCase();
  const name = String(entry.filename || entry.file_name || entry.name || '').toLowerCase();
  return mime.includes('pdf') || name.endsWith('.pdf');
}

/** A message is worth processing if it has text, an image, a tapped button,
 *  or any combination. */
function isUsable(message) {
  return Boolean(message && (message.text?.trim() || message.media.length || message.replyId));
}

/**
 * A real WhatsApp message we recognise but deliberately don't parse — worth a
 * reply telling the agent so, rather than a silent drop (previously logged as
 * an "UNRECOGNISED payload" with no feedback to the sender at all).
 */
// 'audio' / 'voice' stay listed: a voice note whose media reference is
// missing still deserves the reply rather than silence.
const UNSUPPORTED_MESSAGE_TYPES = new Set([
  'video', 'audio', 'voice', 'document', 'sticker', 'location', 'contacts',
]);

function isUnsupportedType(message) {
  return Boolean(message && !isUsable(message) && UNSUPPORTED_MESSAGE_TYPES.has(message.type));
}

function extractInboundMessages(body) {
  if (!body || typeof body !== 'object') {
    return [];
  }

  const collected = [];

  // Shape A — Meta's webhook envelope (also used by POST /webhook/meta).
  if (Array.isArray(body.entry)) {
    for (const entry of body.entry) {
      for (const change of entry?.changes || []) {
        const value = change?.value || {};
        // Delivery/read receipts arrive in the same envelope with no `messages`.
        for (const message of value.messages || []) {
          const normalised = normaliseMessage(message, value.contacts);
          if (isUsable(normalised) || isUnsupportedType(normalised)) collected.push(normalised);
        }
      }
    }
    if (collected.length) return collected;
  }

  // Shape B — Chakra's event envelope. Confirmed live shape:
  //   { event: 'message',
  //     payload: { messageId, externalId, wabaId, timestamp,
  //                message: { from, id, type, text: { body } | image: {…} },
  //                contacts: [{ wa_id, profile: { name } }] } }
  const payload = body.payload;
  if (payload && typeof payload === 'object') {
    const envelopeWamid = payload.messageId || payload.message_id || payload.externalId || body.id;

    // Some events wrap a single message, others an array.
    const inner = Array.isArray(payload.messages)
      ? payload.messages
      : [payload.message].filter(Boolean);

    for (const message of inner) {
      const normalised = normaliseMessage(message, payload.contacts, envelopeWamid);
      if (isUsable(normalised) || isUnsupportedType(normalised)) collected.push(normalised);
    }

    // Fallback for a flatter variant where the fields sit on `payload` itself
    // (e.g. { payload: { contact: { msisdn }, body } }).
    if (collected.length === 0) {
      const contact = payload.contact || {};
      const flattened = normaliseMessage(
        {
          from: contact.msisdn || contact.phone || contact.wa_id || payload.from || payload.msisdn,
          id: payload.id,
          type: payload.type,
          text: payload.body ?? payload.text,
          media: payload.media || payload.image,
          name: contact.name || contact.profile_name,
        },
        payload.contacts,
        envelopeWamid,
      );
      if (isUsable(flattened) || isUnsupportedType(flattened)) collected.push(flattened);
    }

    if (collected.length) {
      for (const message of collected) {
        if (!message.wamid) {
          // Dedupe, burst grouping and the in-flight guard all key on this.
          console.warn(
            `[chakra] message from ${message.from} has no id — deduplication is disabled for it`,
          );
        }
      }
      return collected;
    }
  }

  // Shape C — a bare flat message object.
  const flat = normaliseMessage(body.message || body.data || body, body.contacts, body.id);
  if (isUsable(flat) || isUnsupportedType(flat)) collected.push(flat);

  return collected;
}

/**
 * Fetch the bytes for each media reference.
 *
 * Tries the URL embedded in the webhook first — one hop, and independent of the
 * media endpoint path, which Chakra does not document — then falls back to the
 * media-id route.
 *
 * A failed download is logged and skipped rather than fatal: if the agent also
 * typed a caption, extracting from the text alone still produces a usable
 * listing, which beats dropping the message entirely.
 */
async function downloadImages(refs, label, { retryLater = true } = {}) {
  // A few at a time, each retried on a transient Chakra 404/5xx, and a photo
  // still missing recorded for the media-retry job (services/mediaRetry.js,
  // 2026-11-26: 12 photos of 3 bursts were lost to a one-off 404). The
  // direct-URL route runs only with MEDIA_DIRECT_URL=on — it never worked.
  const missing = [];
  const results = await mediaRetry.mapLimit(
    refs,
    mediaRetry.DOWNLOAD_CONCURRENCY,
    async (ref) => {
      const { image, error, transient } = await mediaRetry.downloadPhoto(ref, { chakra, label });
      if (!image && ref.id) {
        console.warn(`[chakra] media ${ref.id} for ${label} could not be downloaded: ${error?.message}`);
        if (transient) missing.push(ref);
      }

      if (image) {
        image.block = ref.block ?? 0;
        console.log(
          `[chakra] media ${ref.id || 'url'} downloaded (${image.mimeType}, ` +
            `${Math.max(1, Math.round(image.sizeBytes / 1024))} KB)`,
        );
      }

      return image;
    },
  );

  // A relay burst can split into several listings, so its primary wamid
  // does not say which one a late photo belongs to: not recorded.
  if (missing.length && retryLater) {
    try {
      mediaRetry.recordMissing(label, missing);
    } catch (err) {
      console.error(`[media-retry] ${label}: could not record ${missing.length} missing photo(s): ${err.message}`);
    }
  }

  return results.filter(Boolean);
}

/**
 * Download and store a burst's videos (services/listingMedia.js), one at a
 * time — a 16 MB clip is held in memory whole, and three at once on a busy
 * engine is what a memory cap is for. A failed video is logged and skipped,
 * like a failed photo. The returned array carries `.blocks`: which text
 * block each stored video arrived with, for a paste of several properties.
 */
async function downloadAndStoreVideos(refs, label) {
  const stored = [];
  const blocks = [];
  let failed = 0;
  for (const ref of refs || []) {
    try {
      const video = await chakra.downloadVideo(ref);
      const [webPath] = persistVideos([video], `${label}-${stored.length}`);
      stored.push(webPath);
      blocks.push(ref.block ?? 0);
      console.log(`[chakra] ${label}: video stored (${video.mimeType}, ${Math.round(video.sizeBytes / 1024)} KB)`);
    } catch (err) {
      failed += 1;
      console.warn(`[chakra] ${label}: video could not be downloaded: ${err.message}`);
    }
  }
  stored.blocks = blocks;
  // How many were sent and not kept: the relay's receipt says so (2026-11-24)
  // instead of "sans photo ni vidéo".
  stored.failed = failed;
  return stored;
}

// ---------------------------------------------------------------------------
// Multi-turn confirmation
//
// A saved listing starts 'pending_confirmation'. The agent's next message is
// either an 'OK'/'Oui' (publish as-is, no AI call needed) or anything else,
// which is treated as a correction and merged into the same row — see
// services/db.js applyListingCorrection.
// ---------------------------------------------------------------------------

// "OK" sends the listing to moderation (approve_status = 0), not onto the
// site, so the reply must not say it is visible: agents went looking for it
// and found nothing. Approval sends its own "maintenant en ligne" message.
const PUBLISHED_REPLY =
  'Merci ! Votre annonce est bien reçue ✅ Notre équipe la vérifie : elle sera en ligne après validation, et nous vous prévenons ici dès sa mise en ligne.';

/**
 * Confirmation wording. A multi-unit building publishes several linked
 * listings from one message, and saying "votre annonce" for four of them
 * would leave the agent unsure whether the other three landed.
 */
function publishedReply(ids = []) {
  const rows = (Array.isArray(ids) ? ids : []).map((id) => getListing(id)).filter(Boolean);
  if (rows.length === 0) return PUBLISHED_REPLY;
  // One receipt naming every listing the OK created, so an agent who pasted
  // three properties can see all three landed as three (launch, 2026-10-20).
  const many = rows.length > 1;
  return [
    many
      ? `✅ *${rows.length} annonces bien reçues et en cours de modération !*`
      : '✅ *Annonce bien reçue et en cours de modération !*',
    ...rows.map((row, i) => `${many ? `${i + 1}.` : '•'} ${listingCard.listingSummaryLine(row)}`),
    '',
    many
      ? 'Notre équipe les vérifie, et nous vous prévenons ici dès leur mise en ligne.'
      : 'Notre équipe la vérifie, et nous vous prévenons ici dès sa mise en ligne.',
  ].join('\n');
}

/**
 * Confirm a pending draft and tell the agent the outcome — the "OK" path,
 * "c'est bon, publiez", and the Publier / commune buttons all end here
 * (services/draftPublish.js holds the checks).
 *
 * @returns {Promise<string>} the gate's outcome
 */
async function confirmDraft(listingId, { from, text = '', primaryWamid, via }) {
  // eslint-disable-next-line global-require
  const { publishDraft } = require('../services/draftPublish');
  const result = await publishDraft(listingId, { sender: from, text });
  const replyTo = { replyToMessageId: primaryWamid || undefined };
  if (result.outcome === 'published') {
    // No receipt by default (owner, 2026-11-21): the agent's own tap or "OK"
    // is the confirmation, and the next message is "votre annonce est en
    // ligne" with its link. PUBLISH_RECEIPT=on brings the receipt back.
    if (publishReceiptEnabled()) await chakra.sendWhatsAppMessage(from, publishedReply(result.ids), replyTo);
    console.log(`[db] listing #${listingId} published (${via} from ${from})${publishReceiptEnabled() ? '' : ' — no receipt'}`);
  } else if (result.outcome === 'no_media') {
    // Deliberately still pending: the agent sends a photo and confirms again.
    await chakra.sendWhatsAppMessage(from, PHOTO_REQUIRED_REPLY, replyTo);
    console.log(`[db] listing #${listingId} NOT published — no photo or video (${via} from ${from})`);
  } else if (result.outcome === 'quota' || result.outcome === 'held') {
    await chakra.sendWhatsAppMessage(from, result.reply, { ...replyTo, previewUrl: true });
  } else {
    // A tap on an old card, or "OK" and Publier both sent: the draft was
    // already sent (or is gone). Nothing more to say — silence, logged.
    console.log(`[draft] ${via} from ${from} on listing #${listingId}, which is no longer a draft`);
  }
  return result.outcome;
}

/** INTAKE_ACK=on sends "Bien reçu ✅ Je prépare votre fiche…" (off by default since 2026-11-21). */
function intakeAckEnabled() {
  return String(process.env.INTAKE_ACK || '').trim().toLowerCase() === 'on';
}

/** PUBLISH_RECEIPT=on sends "✅ Annonce bien reçue et en cours de modération" (off by default since 2026-11-21). */
function publishReceiptEnabled() {
  return String(process.env.PUBLISH_RECEIPT || '').trim().toLowerCase() === 'on';
}

/** INTAKE_BUTTONS=off sends the card as text ending on "Répondez OK" (read at call time). */
function intakeButtonsEnabled() {
  return String(process.env.INTAKE_BUTTONS || '').trim().toLowerCase() !== 'off';
}

/**
 * Send a draft's card: with its buttons when they are on and fit (1,024
 * characters), else — or when the interactive send fails — as plain text
 * ending on the typed instruction. Never leaves the agent without the card.
 *
 * @returns {Promise<'buttons'|'text'>}
 */
async function sendIntakeReply(from, { text, buttons, fallbackText }, { primaryWamid, suffix = null } = {}) {
  const withSuffix = (body) => (suffix ? `${body}\n\n${suffix}` : body);
  if (buttons?.length && intakeButtonsEnabled()) {
    const body = withSuffix(text);
    if (body.length <= 1024) {
      try {
        await chakra.sendInteractiveButtons(from, body, buttons);
        return 'buttons';
      } catch (err) {
        console.error(`[intake] card buttons to ${from} failed, sending text: ${err.message}`);
      }
    }
  }
  await chakra.sendWhatsAppMessage(from, withSuffix(fallbackText ?? text), {
    replyToMessageId: primaryWamid || undefined,
  });
  return 'text';
}

const FIX_PROMPT_REPLY =
  "Écrivez ici ce qu'il faut corriger (ex. : « 4 chambres », « 1 200 $ », « c'est à Kintambo »). Je mets la fiche à jour.";
const PHOTOS_PROMPT_REPLY = 'Envoyez vos photos ou vidéos ici : je les ajoute à la fiche.';
const COMMUNE_PROMPT_REPLY = 'Dans quelle commune se trouve le bien ? Répondez avec le nom de la commune.';

/**
 * The draft card's buttons (listingCard.DRAFT_BUTTON). Only the number the
 * draft came from may act on it; a tap on an old card is answered, never
 * re-published.
 *
 * @returns {Promise<{handled: boolean}>}
 */
async function handleDraftButtonReply({ from, replyId, primaryWamid }) {
  const tap = listingCard.parseDraftButton(replyId);
  if (!tap) return { handled: false };
  const listing = getListing(tap.listingId);
  if (!listing || String(listing.wa_id) !== String(from)) {
    console.warn(`[draft] ${from} tapped ${replyId} on a listing that is not theirs — ignored`);
    return { handled: true };
  }
  const replyTo = { replyToMessageId: primaryWamid || undefined };
  const pendingDraft = listing.status === 'pending_confirmation';

  if (tap.action === 'publish' || (tap.action === 'commune' && !pendingDraft)) {
    await confirmDraft(listing.id, { from, primaryWamid, via: `${tap.action} button` });
  } else if (tap.action === 'fix') {
    await chakra.sendWhatsAppMessage(from, FIX_PROMPT_REPLY, replyTo);
  } else if (tap.action === 'photos') {
    await chakra.sendWhatsAppMessage(from, pendingDraft ? PHOTOS_PROMPT_REPLY : ALREADY_SENT_REPLY, replyTo);
  } else if (tap.action === 'commune') {
    // eslint-disable-next-line global-require
    const commune = tap.commune === '*' ? null : require('../services/locations').resolveCommune(tap.commune);
    if (!commune) {
      await chakra.sendWhatsAppMessage(from, COMMUNE_PROMPT_REPLY, replyTo);
    } else {
      // The commune button IS the confirmation: the card was just above it.
      applyListingCorrection(listing.id, { commune }, null, [], [], []);
      console.log(`[draft] listing #${listing.id}: commune ${commune} chosen by ${from}`);
      await confirmDraft(listing.id, { from, primaryWamid, via: 'commune button' });
    }
  }
  return { handled: true };
}

/** A tap on a card whose draft was already sent to moderation (or withdrawn). */
const ALREADY_SENT_REPLY =
  'Cette annonce a déjà été envoyée en vérification ✅ Je vous préviens ici dès sa mise en ligne.';

/**
 * A listing with no photo is not publishable — a storefront card with no image
 * is worse than no card. Sent instead of publishing, on every confirmation
 * path, so the draft stays pending and the agent can still send the photo.
 */
const PHOTO_REQUIRED_REPLY =
  '⚠️ *Photo ou vidéo obligatoire* : Vous ne pouvez pas publier une annonce sans photo ni vidéo. ' +
  'Veuillez envoyer au moins une photo ou une vidéo du bien pour finaliser la publication sur Lukka Place. 📸';

/**
 * A video with no caption and no draft to attach it to: there is nothing to
 * read a listing from (the model does not watch videos), so ask for the text
 * rather than storing a listing with no facts.
 */
const VIDEO_NEEDS_TEXT_REPLY =
  'Merci pour la vidéo 🎬 Pour publier l’annonce, renvoyez-la avec sa *description* ' +
  '(type de bien, prix, commune et quartier) — en légende ou dans un message juste après.';

/** The video arrived but could not be fetched — said, never a silent drop. */
const VIDEO_DOWNLOAD_FAILED_REPLY =
  "Nous n'avons pas pu récupérer votre vidéo 🎬 Merci de la renvoyer dans quelques minutes, " +
  'avec la description du bien en légende.';

/**
 * Sent once per new submission (see enqueueMessage), not once per message —
 * the GPT-4o extraction + image handling that follows can take a real,
 * noticeable few seconds to tens of seconds, and a WhatsApp user staring at
 * silence has no other signal that anything is happening.
 */
const ACK_REPLY = 'Bien reçu ✅ Je prépare votre fiche… ⏳';

/** Sent when the extraction call fails, so the agent is never left on the ack above. */
const EXTRACTION_FAILED_REPLY =
  'Désolé, nous n’avons pas pu traiter votre message pour le moment. 🙏 ' +
  'Merci de le renvoyer dans quelques minutes (avec les photos si c’est une annonce).';

const STATUS_ASK_PRICE_REPLY =
  "C'est noté, le bien est retiré des recherches. ✅\n\n"
  + "À quel prix la transaction s'est-elle conclue ? Répondez avec le montant "
  + '(ex. _1200_) pour finaliser, ou _passer_ si vous préférez ne pas le communiquer.';

const STATUS_CLOSED_REPLY = 'Merci ! La transaction est enregistrée. 🎉';

const DRAFT_WITHDRAWN_REPLY = "C'est noté : cette annonce ne sera pas publiée. ✅";

const STATUS_SKIPPED_REPLY =
  'Très bien, le bien reste retiré des recherches. Merci de nous avoir prévenus ! 🙌';

const STATUS_AVAILABLE_REPLY = "C'est fait, le bien est de nouveau visible sur Lukka Place. ✅";

const STATUS_FAILED_REPLY =
  "Je n'ai pas pu mettre à jour l'annonce à l'instant — notre équipe s'en occupe. "
  + "L'annonce est peut-être encore visible quelques minutes.";

const PDF_UNREADABLE_REPLY =
  "J'ai bien reçu votre document, mais il ne contient pas de texte lisible "
  + "(c'est probablement un scan). 📄\n\n"
  + "Envoyez-le plutôt en *photo*, ou tapez les informations principales — je m'occupe du reste.";

const UNSUPPORTED_MEDIA_REPLY =
  'Bonjour 👋 Pour publier une annonce, envoyez-la en *texte* ou en *photo* (avec légende). ' +
  'Les vidéos et les messages vocaux sont aussi acceptés. Les autres formats (document, position, contact) ne sont pas encore pris en charge.';

const VOICE_UNREADABLE_REPLY =
  "Désolé, nous n'avons pas pu écouter votre message vocal. 🎙️ Pouvez-vous le renvoyer, " +
  "ou écrire l'annonce (type de bien, commune, prix, chambres) ?";

/**
 * Short, affirmative-only replies that publish a pending draft — the typed
 * twin of the card's Publier button. WHOLE-MESSAGE only: the message must be
 * made of these words, emojis and a "merci" and nothing else, so "ok mais 4
 * chambres", "oui, change le prix à 900$" or "ok 570" never publish (they go
 * to the model as corrections), and a question ("correct ?") never does.
 * Widened 2026-11-21 (owner): bien, bon, top, vas-y, valide, good, well,
 * done, 👌 ✅ 🙏…
 */
const AFFIRMATIVE_WORDS = [
  // French
  'ok', 'okay', 'okey', 'oki', 'oui', 'ouais', 'd.accord', 'dac', 'bon', 'bien', 'tres bien', 'top', 'super',
  'parfait', 'exact', 'exactement', 'correct', 'nickel', 'valide', 'validez?', 'publiez?', 'publier', 'publies?',
  'vas.y', 'allez.y', 'go', 'c.est bon', 'c.est bien', 'c.est ca', 'c.est correct', 'c.est juste', 'c.est parfait',
  'c.est top', 'c.est nickel', 'tout est bon', 'tout est correct', 'vous pouvez publier', 'tu peux publier',
  // English
  'yes', 'yep', 'yeah', 'good', 'all good', 'looks good', 'well', 'publish', 'confirm', 'confirmed', 'done',
  'great', 'fine', 'perfect',
  // A "merci" / "thanks" closing the answer
  'merci(?: beaucoup)?', 'thanks', 'thank you',
];
const AFFIRMATIVE_EMOJI = '(?:👍|👌|✅|🙏)(?:\\u{1F3FB}|\\u{1F3FC}|\\u{1F3FD}|\\u{1F3FE}|\\u{1F3FF}|\\u{FE0F})*';
const AFFIRMATIVE_TOKEN = `(?:${AFFIRMATIVE_WORDS.join('|')}|${AFFIRMATIVE_EMOJI})`;
const AFFIRMATIVE_PATTERN = new RegExp(
  // Not thanks alone ("merci beaucoup" is not a yes), then any mix of tokens.
  `^(?!(?:(?:merci(?: beaucoup)?|thanks|thank you)[\\s,!.]*)+$)${AFFIRMATIVE_TOKEN}(?:[\\s,!.]*${AFFIRMATIVE_TOKEN})*[\\s!.]*$`,
  'iu',
);

/** Strip accents so "c'est bon" matches "c'est bon" and "cest bon" alike. */
function normaliseForMatch(text) {
  return text
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

function isAffirmative(text) {
  return Boolean(text) && AFFIRMATIVE_PATTERN.test(normaliseForMatch(text));
}

/**
 * Message ids currently being processed — see the same guard in index.js.
 * Providers retry on timeout, and a retry that arrives mid-extraction would
 * otherwise pay for a second gpt-4o call.
 */
const inFlight = new Set();

// ---------------------------------------------------------------------------
// Burst grouping
//
// WhatsApp sends every photo as its own message, so one listing with five photos
// arrives as five webhooks seconds apart. Without buffering that becomes five
// database rows, five model calls and five replies. Messages from the same
// sender are therefore collected and processed as a single listing.
//
// Read lazily so tests (and a restart-free config change) can adjust them.
// ---------------------------------------------------------------------------

/** Quiet period after the last message before a burst is considered finished. */
function groupIdleMs() {
  const value = Number.parseInt(process.env.GROUP_IDLE_MS, 10);
  return Number.isFinite(value) ? value : 8000;
}

/**
 * How long a listing's TEXT waits for its photos (2026-11-21). Agents send the
 * description first and the photos after — 10 s later on 2026-11-21 (Josué,
 * 9 photos): the 8 s idle window read the text alone ("Aucune photo" card),
 * then read the photos as a second message (a second card), 31 s and two
 * model calls for one listing. A text that stands alone as a listing, with no
 * photo yet, now waits up to GROUP_TEXT_WAIT_MS for them; once photos arrive
 * the ordinary idle window runs from the last one.
 */
function groupTextWaitMs() {
  const value = Number.parseInt(process.env.GROUP_TEXT_WAIT_MS, 10);
  return Number.isFinite(value) ? value : 20000;
}

/** Hard ceiling from the first message, so a steady trickle still gets flushed. */
function groupMaxWaitMs() {
  const value = Number.parseInt(process.env.GROUP_MAX_WAIT_MS, 10);
  return Number.isFinite(value) ? value : 45000;
}

/**
 * How long to keep waiting for the rest of a listing.
 *
 * A fixed 8s window splits an agent who types a listing across several slow
 * messages into two half-drafts: the first flushes and is extracted alone, the
 * second arrives as a "correction" to it. A longer window for everyone is not
 * the fix — that would make every fast, complete listing feel sluggish, and
 * snappiness is the point of this path. So: wait longer only when what we have
 * so far reads as UNFINISHED.
 */
function adaptiveIdleMs(text, baseIdle) {
  const raw = String(text || '').trim();
  if (!raw) return baseIdle;

  const normalised = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // Dangling ending — punctuation, or a connector that cannot end a sentence.
  const danglingEnd =
    /[:,;\-\u2013\u2014+/]$/.test(normalised)
    || /(?:^|\s)(?:et|avec|plus|ou|de|du|dans|pour|sur|au|aux)$/.test(normalised);

  // Names a property but states no money yet — the commonest way a listing
  // arrives in two halves.
  const namesProperty =
    /(?:louer|location|vendre|vente|villa|appartement|apartement|parcelle|studio|maison|duplex|terrain|morcellement|lotissement|bureau|boutique|entrepot|chambre|piece)/
      .test(normalised);
  // Generous on purpose: a false "has price" costs only the ordinary wait,
  // while a false "no price" delays a finished listing.
  const hasPrice = /[$\u20ac]|usd|fc|cdf|dollars?|\d{3,}/.test(normalised);

  if (danglingEnd || (namesProperty && !hasPrice)) {
    // 2.5x, bounded by the burst ceiling so this can never outlive the group,
    // and never SHORTER than the normal wait (a plain Math.min would be, once
    // the ceiling drops below the base).
    return Math.max(baseIdle, Math.min(Math.round(baseIdle * 2.5), groupMaxWaitMs()));
  }

  return baseIdle;
}

/** sender wa_id -> { messages, idleTimer, maxTimer } */
const pendingGroups = new Map();

/**
 * Add a message to its sender's pending group, (re)arming the debounce.
 *
 * Set GROUP_IDLE_MS=0 to disable grouping and process each message on arrival.
 */
function enqueueMessage(message) {
  const idle = groupIdleMs();

  if (idle <= 0) {
    return processGroup([message]);
  }

  const key = message.from;

  // A button tap is a complete answer on its own (2026-11-21, the card's
  // Publier / Corriger buttons): whatever is buffered goes first as its own
  // burst, then the tap at once — never merged into a burst, where the tap
  // handler would answer and the buffered messages would be dropped, and never
  // kept waiting the 8 s idle time.
  if (message.replyId) {
    flushSender(key, 'before a button tap');
    return processGroup([message]);
  }

  let group = pendingGroups.get(key);

  if (!group) {
    group = { messages: [], idleTimer: null, maxTimer: null };
    pendingGroups.set(key, group);
    // A relay's forwards (staff, no card to wait for) may wait longer for a
    // video still on its way (services/groupRelay.js relayMaxWaitMs).
    const ceiling = groupRelay.isRelaySender(key) ? Math.max(groupMaxWaitMs(), groupRelay.relayMaxWaitMs()) : groupMaxWaitMs();
    group.maxTimer = setTimeout(() => flushSender(key, 'max wait'), ceiling);

    // Burst-aware ack: fires once, when a brand-new group opens for this
    // sender — not per message in the burst. Two conditions, both required:
    // - No listing already awaiting this sender's 'OK' — that reply is a
    //   fast confirmation/correction (no gpt-4o call), so an extra "please
    //   wait" there would just be noise ahead of the real, near-instant reply.
    // - The message actually carries media. Enqueue time is before any
    //   classification (gpt-4o hasn't run yet), so there's no way to know
    //   here whether this will turn out to be a listing, a buyer-search
    //   message, a greeting, or — critically — a conversation currently
    //   under human handoff, where the system must stay completely silent.
    //   Gating on "has a photo" is a proxy for "this is actually a listing
    //   submission, not a fast text-only chat message": listings are
    //   submitted with photos, buyer/greeting/handoff traffic overwhelmingly
    //   isn't, and text-only extraction is fast enough not to need an ack
    //   anyway. A first version of this ack fired unconditionally and broke
    //   exactly this — sent an ack even while human-handoff silence should
    //   have suppressed any reply — caught by scripts/verify-pipeline.js.
    // Not to a known customer, nor with the storefront enquiry as caption:
    // "nous traitons votre annonce" is the agent's ack (2026-11-10, a
    // customer's screenshot got it). Decided after the role lookup, so it is
    // still fire-and-forget.
    // Since 2026-11-21 a text that stands alone as a listing ("Appartement 2
    // chambres à louer, Gombe, 800$") is acked too — a text-first agent used
    // to wait 20-45 s in silence — and so is a NEW listing sent while an older
    // draft is pending. Plain chat (no media, not a listing) still gets none,
    // which keeps the human-handoff silence above intact.
    const looksLikeListing = Boolean(message.text) && listingBoundary.standsAloneAsListing(message.text);
    // Off by default since 2026-11-21 (owner): the card itself comes within
    // seconds, and two "Bien reçu" per listing made the flow feel longer.
    // INTAKE_ACK=on brings it back.
    if (intakeAckEnabled() && (message.media?.length || looksLikeListing)
      && (!findLatestPendingListing(key) || looksLikeListing)
      // Staff forwarding group posts get one receipt per burst, nothing else.
      && !groupRelay.isRelaySender(key)
      && !(message.text && carriesEnquiryOpening(message.text))) {
      customerIdentity.senderRole(key)
        .catch(() => null)
        .then((role) => {
          if (role?.role === 'customer') {
            console.log(`[customer] ${key}: media from a customer — no listing ack`);
            return undefined;
          }
          return chakra.sendWhatsAppMessage(key, ACK_REPLY);
        })
        .catch((err) => {
          console.error(`[chakra] failed to send ack to ${key}: ${err.message}`);
        });
    }
  }

  // A retry arriving mid-burst must not be buffered twice.
  if (message.wamid && group.messages.some((m) => m.wamid === message.wamid)) {
    console.log(`[dedupe] ${message.wamid} already buffered — skipped`);
    return undefined;
  }

  group.messages.push(message);

  // An "OK" to a draft is a complete answer: nothing more is coming for it,
  // and it publishes without a model call, so the idle wait was the whole of
  // its delay. Anything buffered before it (photos sent with the OK) goes too.
  if (!message.media?.length && isAffirmative(message.text) && findLatestPendingListing(key)) {
    flushSender(key, 'confirmation');
    return undefined;
  }

  if (group.idleTimer) {
    clearTimeout(group.idleTimer);
  }
  // Re-armed against everything buffered so far, not just this message: an
  // agent who has sent "Villa a louer Ngaliema" and nothing else is still
  // typing, and flushing them at 8s costs them a split listing.
  const buffered = group.messages.map((m) => m.text || '').filter(Boolean).join(' ');
  let wait = adaptiveIdleMs(buffered, idle);
  // A listing's text with no photo yet: its photos are usually still uploading.
  if (!group.messages.some((m) => m.media?.length) && buffered && listingBoundary.standsAloneAsListing(buffered)
    && !findLatestPendingListing(key)) {
    wait = Math.max(wait, Math.min(groupTextWaitMs(), groupMaxWaitMs()));
  }
  // A relay's last forwarded post has no photo or video yet: a long video's
  // webhook comes well after its text (2026-11-24, a 2 min 13 s video missed
  // its listing and the text became draft n° 1573).
  if (groupRelay.isRelaySender(key) && groupRelay.burstAwaitsMedia(group.messages)) {
    wait = Math.max(wait, Math.min(groupRelay.relayTextWaitMs(), groupRelay.relayMaxWaitMs()));
  }
  if (wait !== idle) {
    console.log(`[group] ${key}: listing looks unfinished — waiting ${wait}ms instead of ${idle}ms`);
  }
  group.idleTimer = setTimeout(() => flushSender(key, 'idle'), wait);

  return undefined;
}

/**
 * Read every PDF in a burst and return their combined text.
 *
 * Failures are per-document and never fatal: one unreadable attachment must
 * not cost the agent the caption or the photos that came with it.
 */
async function extractPdfsText(refs, label) {
  const parts = [];
  for (const ref of refs) {
    if (!ref.id) continue;
    try {
      const { buffer, contentType } = await chakra.downloadMediaRaw(ref.id);
      const result = await extractPdfText(buffer, contentType || ref.mimeType);
      if (result.ok) parts.push(result.text);
      else console.log(`[pdf] ${label}: document skipped (${result.reason})`);
    } catch (err) {
      console.warn(`[pdf] ${label}: could not read document: ${err.message}`);
    }
  }
  return parts.join('\n\n').trim();
}

/** Close a sender's group and hand it to the pipeline. */
function flushSender(key, reason) {
  const group = pendingGroups.get(key);
  if (!group) return;

  pendingGroups.delete(key);
  clearTimeout(group.idleTimer);
  clearTimeout(group.maxTimer);

  if (group.messages.length > 1) {
    console.log(`[group] ${key}: ${group.messages.length} messages merged (${reason})`);
  }

  processGroup(group.messages).catch((err) => {
    console.error(`[group] ${key} failed: ${err.message}`);
  });
}

/** Flush every pending group now — for shutdown and for tests. */
function flushAll() {
  for (const key of [...pendingGroups.keys()]) {
    flushSender(key, 'flushAll');
  }
}

/**
 * Run one burst of messages from a single sender through the pipeline as one
 * listing: one model call, one row, one reply.
 *
 * @param {Array<Object>} messages One or more normalised inbound messages.
 */
async function processGroup(messages) {
  if (!messages || messages.length === 0) return;

  const from = messages[0].from;
  const wamids = messages.map((m) => m.wamid).filter(Boolean);
  // The row is keyed on the first message; the rest are recorded in group_wamids
  // so a redelivery of any of them is recognised as already processed.
  const primaryWamid = wamids[0] || null;
  const label = primaryWamid || from;

  // Captions arrive spread across the burst; keep arrival order.
  let text = messages
    .map((m) => (m.text ? String(m.text).trim() : ''))
    .filter(Boolean)
    .join('\n');
  let hasText = Boolean(text);

  // VIEWING FEEDBACK BUTTONS — first, before the dedupe and before any
  // billable work.
  //
  // A tap is unambiguous and self-describing: the id names the action AND the
  // request it applies to, so none of the context this function builds
  // afterwards is needed to act on it. It also has to come before the
  // pending-draft branch below: an agent holding an unconfirmed listing who
  // taps "✅ Accepter" would otherwise have the button's label read as a
  // correction to that draft.
  const buttonReplyId = messages.map((m) => m.replyId).find(Boolean);
  if (buttonReplyId) {
    try {
      // A relay picking which draft its video or photos go with
      // (services/groupRelay.js, `relay_att:*` ids only).
      const relayTap = await groupRelay.handleRelayButton({ from, replyId: buttonReplyId, replyToMessageId: primaryWamid || undefined });
      if (relayTap.handled) return;
      // The intake card's Publier / Corriger / Ajouter des photos / commune
      // buttons (services/listingCard.js). Only `draft_*` ids; the rest fall through.
      const draftTap = await handleDraftButtonReply({ from, replyId: buttonReplyId, primaryWamid });
      if (draftTap.handled) return;
    } catch (err) {
      console.error(`[draft] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      await chakra.sendWhatsAppMessage(from, EXTRACTION_FAILED_REPLY).catch(() => {});
      return;
    }
    try {
      const outcome = await handleViewingButtonReply({ from, replyId: buttonReplyId });
      if (outcome.handled) return;
    } catch (err) {
      // Never let the feedback loop take down the intake pipeline this
      // process also serves.
      console.error(`[viewing] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // The CUSTOMER's answer to an agent's new time ("Ce créneau me va" /
      // "Ne me convient pas"). Only that request's customer is honoured.
      const proposal = await handleProposalButtonReply({ from, replyId: buttonReplyId });
      if (proposal.handled) return;
    } catch (err) {
      console.error(`[viewing] proposal button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // The post-visit check-in's own buttons. A separate handler because the
      // authorisation rule is the opposite one: the only person entitled to
      // say how a visit went is the CUSTOMER who attended it, never the
      // listing's agent. Each parser returns null for the other's ids, so
      // they cannot swallow each other.
      const feedback = await handleCheckinButtonReply({ from, replyId: buttonReplyId });
      if (feedback.handled) return;
    } catch (err) {
      console.error(`[checkin] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // The 24 h "Un agent vous a-t-il contacté ?" quick replies
      // (services/requestFollowup.js): `suivi:<lead>:yes|wait|stop`, honoured
      // only from that request's own number.
      // eslint-disable-next-line global-require
      const followup = await require('../services/requestFollowup').handleFollowupButtonReply({ from, replyId: buttonReplyId });
      if (followup.handled) return;
    } catch (err) {
      console.error(`[request-followup] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // "Rien n'a changé" on the per-agent request (services/agentStatusCheck.js).
      // The id names the request; the handler re-checks the sender is its
      // agent's verified number and that the request's link is still valid.
      const statusCheck = await handleStatusButtonReply({ from, replyId: buttonReplyId });
      if (statusCheck.handled) return;
    } catch (err) {
      console.error(`[status-check] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // "Toujours disponible ?" (services/availabilityCheck.js). The id names
      // the listing; the handler re-checks the sender is its verified agent
      // and that the listing is still in a state the answer applies to.
      const availability = await handleAvailabilityButtonReply({ from, replyId: buttonReplyId });
      if (availability.handled) return;
    } catch (err) {
      console.error(`[availability] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // Bon de visite: "la visite a-t-elle eu lieu ?" (services/visitReceipt.js).
      // The id names the request; the handler re-checks the sender is its agent.
      const visitDone = await handleVisitDoneButtonReply({ from, replyId: buttonReplyId });
      if (visitDone.handled) return;
    } catch (err) {
      console.error(`[visit-receipt] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // "Un client vous contacte": J'ai répondu / Rien reçu
      // (services/contactTapAlert.js). Only the alerted number may answer.
      const tap = await handleTapButtonReply({ from, replyId: buttonReplyId });
      if (tap.handled) return;
      // « Retirer l'annonce du site ? » after a typed "déjà loué" (services/contactTapReplies.js).
      // eslint-disable-next-line global-require
      const gone = await require('../services/contactTapReplies').handleGoneButtonReply({ from, replyId: buttonReplyId });
      if (gone.handled) return;
    } catch (err) {
      console.error(`[contact-tap] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // A request alert: "Je m'en occupe" / "Pas dispo" (services/leadClaims.js).
      // Only the number the alert went to may answer.
      const claim = await handleLeadButtonReply({ from, replyId: buttonReplyId });
      if (claim.handled) return;
    } catch (err) {
      console.error(`[lead-claims] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
    try {
      // Old fiche pratique buttons (services/practicalFacts.js): `fiche:<listing>:<q>:<value>`.
      // No longer sent; a tap on one still in a chat is saved and thanked.
      // Only the number that sent the listing may answer.
      const fiche = await practicalFacts.handlePracticalButtonReply({ from, replyId: buttonReplyId });
      if (fiche.handled) return;
    } catch (err) {
      console.error(`[fiche] button '${buttonReplyId}' from ${from} failed: ${err.message}`);
      return;
    }
  }

  // OPS DESK — anything from OPS_WHATSAPP_NUMBER (services/opsDesk.js). It
  // reopens the 24h window the desk copies depend on, is answered with when
  // that window closes, and never reaches listing intake: "OK" is not a
  // listing, and a listing forwarded from the desk phone must not be stored.
  if (opsDesk.isOpsSender(from)) {
    try {
      const outcome = await opsDesk.handleDeskMessage({
        from,
        text,
        hasMedia: messages.some((m) => m.media && m.media.length),
        wamid: primaryWamid,
      });
      if (outcome.handled) return;
    } catch (err) {
      console.error(`[ops-desk] message from the desk failed: ${err.message}`);
      return;
    }
  }

  // AGENT COMMANDS — "!mesbiens", "!share 310" (services/agentCommands.js).
  // Only a text of under 40 characters starting with "!" and carrying no
  // media, so nothing else can be read as one; ahead of the pending-draft
  // branch because the prefix is unambiguous.
  if (hasText && messages.every((m) => !(m.media && m.media.length)) && parseAgentCommand(text)) {
    try {
      const outcome = await handleAgentCommand({ from, text });
      if (outcome.handled) return;
    } catch (err) {
      console.error(`[agent-command] from ${from} failed: ${err.message}`);
      return;
    }
  }

  // PHONE VERIFICATION — "Code Lukka Place : 482913" sent from the web
  // verify screen's wa.me link (services/phoneChallenges.js). Matched on the
  // sender's number AND the code, before any listing logic, so the message is
  // never read as a price or a correction.
  // "STOP RÉSUMÉ" — the morning digest's opt-out (services/agentDigest.js).
  if (hasText && agentDigest.isDigestOptOut(text)) {
    agentDigest.optOut(from);
    await chakra.sendWhatsAppMessage(from, agentDigest.OPT_OUT_REPLY, { replyToMessageId: primaryWamid || undefined });
    return;
  }

  if (hasText) {
    const proof = await phoneChallenges.matchPhoneChallenge({ from, text });
    if (proof.handled) {
      await chakra.sendWhatsAppMessage(from, proof.reply, { replyToMessageId: primaryWamid || undefined });
      return;
    }
  }

  // Which property each photo belongs to when one burst carries several
  // (is_multi_property): every message with text opens a new block, and a
  // photo belongs to the block it arrived in. db.expandAndPublishListing uses
  // this only when it lines up exactly with the properties the model found.
  let photoBlock = -1;
  for (const m of messages) {
    if (m.text && String(m.text).trim()) photoBlock += 1;
    for (const ref of m.media || []) ref.block = Math.max(photoBlock, 0);
  }

  const allMediaRefs = messages.flatMap((m) => m.media || []);

  // PDF flyers take a different route from photos: they carry a text layer the
  // ordinary extraction can read, whereas the vision model cannot open them.
  const isPdfRef = (ref) => /pdf/i.test(ref.mimeType || '');
  const pdfRefs = allMediaRefs.filter(isPdfRef);
  const audioRefs = allMediaRefs.filter((ref) => voiceNotes.isAudioMime(ref.mimeType));
  // Photos and videos: `mediaRefs` is both (every "does this burst carry
  // media?" guard below counts a video too); photos go to the vision model,
  // videos are only stored. Each is capped before any download — a 40-photo
  // album costs nothing past the 20 that can be kept (services/listingMedia.js).
  const mediaRefs = allMediaRefs.filter((ref) => !isPdfRef(ref) && !voiceNotes.isAudioMime(ref.mimeType));
  const photoRefs = mediaRefs.filter((ref) => !listingMedia.isVideoMime(ref.mimeType)).slice(0, listingMedia.MAX_LISTING_PHOTOS);
  const videoRefs = mediaRefs.filter((ref) => listingMedia.isVideoMime(ref.mimeType)).slice(0, listingMedia.MAX_LISTING_VIDEOS);
  const profileName = messages.find((m) => m.profileName)?.profileName;

  if (!hasText && mediaRefs.length === 0 && pdfRefs.length === 0 && audioRefs.length === 0) {
    // Stickers, locations: nothing to read, text, visual or spoken.
    console.log(`[chakra] ${label} has no text and no media — skipped`);
    return;
  }

  // Dedupe before any billable work: no gpt-4o call, no media download, no
  // duplicate reply. Any wamid in the burst having been seen means the whole
  // burst is a redelivery.
  for (const wamid of wamids) {
    if (inFlight.has(wamid)) {
      console.log(`[dedupe] ${wamid} already in flight — skipped`);
      return;
    }
    const already = findByWamid(wamid);
    if (already) {
      console.log(`[dedupe] ${wamid} already stored as listing #${already.id} — skipped`);
      return;
    }
  }

  wamids.forEach((wamid) => inFlight.add(wamid));

  try {
    // PDF FLYERS — agencies send the listing as a marketing PDF rather than
    // typing it. Its text layer is folded into the message text, so the whole
    // rest of this pipeline (extraction, correction loop, confirmation) works
    // on it unchanged. A PDF with no text layer is a scan: nothing to read,
    // and the honest answer is to ask for a photo, which the vision model CAN
    // read.
    if (pdfRefs.length) {
      const pdfText = await extractPdfsText(pdfRefs, label);
      if (pdfText) {
        text = [text, pdfText].filter(Boolean).join('\n');
        hasText = true;
        console.log(`[pdf] ${label}: ${pdfText.length} chars read from ${pdfRefs.length} document(s)`);
      } else if (!hasText && mediaRefs.length === 0) {
        await chakra.sendWhatsAppMessage(from, PDF_UNREADABLE_REPLY, {
          replyToMessageId: primaryWamid || undefined,
        });
        console.log(`[pdf] ${label}: no text layer — asked for a photo instead`);
        return;
      }
    }

    // VOICE NOTES — the same move as a PDF flyer: the transcript becomes the
    // message text, so "non c'est 570" said aloud corrects a draft exactly as
    // typed. Per-note failures are never fatal while anything else was sent.
    if (audioRefs.length) {
      const spoken = [];
      for (const ref of audioRefs) {
        if (!ref.id) continue;
        try {
          const { buffer, contentType } = await chakra.downloadMediaRaw(ref.id);
          const result = await voiceNotes.transcribeAudio(buffer, contentType || ref.mimeType);
          if (result.ok) spoken.push(result.text);
          else console.log(`[voice] ${label}: note skipped (${result.reason})`);
        } catch (err) {
          console.warn(`[voice] ${label}: could not transcribe: ${err.message}`);
        }
      }
      if (spoken.length) {
        text = [text, ...spoken].filter(Boolean).join('\n');
        hasText = true;
        console.log(`[voice] ${label}: ${spoken.join(' ').length} chars transcribed from ${spoken.length} note(s)`);
      } else if (!hasText && mediaRefs.length === 0) {
        await chakra.sendWhatsAppMessage(from, VOICE_UNREADABLE_REPLY, {
          replyToMessageId: primaryWamid || undefined,
        });
        return;
      }
    }

    // GROUP RELAY (services/groupRelay.js). The Cloud API never delivers group
    // messages, so staff forward brokers' group posts from a relay number
    // (RELAY_NUMBERS). Each post becomes its own listing straight in the
    // approval queue: no draft, no "OK", no onboarding, and nothing claims the
    // burst before this — a relayed post is never a correction of anything.
    if (groupRelay.isRelaySender(from)) {
      await groupRelay.handleRelayBurst({
        from,
        messages,
        download: (refs) => downloadImages(refs, label, { retryLater: false }),
        downloadVideos: (refs) => downloadAndStoreVideos(refs.slice(0, listingMedia.MAX_LISTING_VIDEOS), label),
        replyToMessageId: primaryWamid || undefined,
      });
      return;
    }

    // A listing already awaits this sender's 'OK' — settle that conversation
    // before touching gpt-4o or inserting anything new.
    const pending = findLatestPendingListing(from);

    // The listing this message is most likely ABOUT once the draft is gone.
    // Before this, replying OK closed the door: "le prix a changé à 1100$"
    // became a brand-new listing or noise, with no way back into the listing
    // just published. Only consulted when nothing is pending, so a draft in
    // play always wins.
    const recentlyPublished = pending ? undefined : findRecentPublishedListing(from);
    const contextListing = pending || recentlyPublished;

    // "AUTRE" confirms only a draft held as a re-send (services/resendGuard.js):
    // the agent is saying it is another property than the one we named.
    if (pending && (isAffirmative(text) || (resendGuard.heldAsResend(pending) && resendGuard.isOtherReply(text)))) {
      // MANDATORY PHOTO GATE.
      //
      // An agent often sends the photo in the same burst as their 'OK', so the
      // draft's own photos are not the whole answer — any media arriving with
      // the confirmation is downloaded and attached first, and only then is
      // "does this listing have a photo?" a fair question to ask. Without that,
      // confirming with the photo attached would be refused for a missing
      // photo the agent had just sent.
      // A video counts as much as a photo (services/listingMedia.js).
      let hasMedia = listingMedia.hasVisualMedia(pending);

      if (!hasMedia && mediaRefs.length) {
        const confirmImages = photoRefs.length ? await downloadImages(photoRefs, label) : [];
        const confirmPaths = confirmImages.length ? persistImages(confirmImages, label) : [];
        const confirmVideos = await downloadAndStoreVideos(videoRefs, label);
        if (confirmPaths.length || confirmVideos.length) {
          applyListingCorrection(pending.id, null, null, wamids, confirmPaths, confirmVideos);
          hasMedia = true;
          console.log(
            `[db] listing #${pending.id} gained ${confirmPaths.length} photo(s) and ${confirmVideos.length} video(s) with the confirmation`,
          );
        }
      }

      // Photo, plan limit, re-send guard, then the publish itself — the same
      // gate every confirmation path uses (services/draftPublish.js). Every
      // refusal leaves the draft pending: the agent fixes it and confirms again.
      await confirmDraft(pending.id, { from, text, primaryWamid, via: 'OK' });
      return;
    }

    // VIEWING FEEDBACK, TYPED — "1", "samedi 14h", "700$": the answer to a
    // question the viewing loop asked this agent.
    //
    // Placed here, after the draft-confirmation branch, so an 'OK' on a
    // pending listing still wins; and modelled on the sale-price follow-up
    // directly below, including its most important property — anything that
    // is not a plausible answer returns handled:false and falls through to
    // ordinary processing, so a real property advert is never swallowed
    // because a questionnaire happened to be open.
    if (hasText) {
      try {
        const outcome = await handleAgentTextReply({ from, text, hasMedia: mediaRefs.length > 0 });
        if (outcome.handled) return;
      } catch (err) {
        console.error(`[viewing] typed reply from ${from} failed: ${err.message}`);
      }
      try {
        // A typed "1"/"2"/"3" answering the post-visit check-in. Same
        // fall-through posture: anything that is not a plausible answer
        // reaches ordinary intake, so a customer who sends a property advert
        // while a check-in is open is not swallowed by it.
        const feedback = await handleCustomerTextReply({ from, text, hasMedia: mediaRefs.length > 0 });
        if (feedback.handled) return;
      } catch (err) {
        console.error(`[checkin] typed reply from ${from} failed: ${err.message}`);
      }
      try {
        // A typed "1"/"2"/"3" (or "oui", "pas encore") answering the 24 h
        // follow-up — only while that question is open (48 h); anything else
        // falls through, the same posture as the check-in above.
        // eslint-disable-next-line global-require
        const followup = await require('../services/requestFollowup').handleFollowupTextReply({ from, text, hasMedia: mediaRefs.length > 0 });
        if (followup.handled) return;
      } catch (err) {
        console.error(`[request-followup] typed reply from ${from} failed: ${err.message}`);
      }
      try {
        // A typed answer to the availability check — "1", "oui", "700 $".
        // Same fall-through posture; its pending row expires after 24h, so a
        // reply days later reaches ordinary processing.
        const availability = await handleAvailabilityTextReply({ from, text });
        if (availability.handled) return;
      } catch (err) {
        console.error(`[availability] typed reply from ${from} failed: ${err.message}`);
      }
      try {
        // What an agency types after a request alert (2026-11-25): a minimum
        // budget ("à partir de 1500 $") is saved and the alert passed on;
        // other short text soon after gets, once, how to answer the alert
        // instead of the listing-intake fallback. A listing falls through.
        // eslint-disable-next-line global-require
        const leadReply = await require('../services/agentMinBudget').handleLeadAlertTextReply({
          from, text, hasMedia: mediaRefs.length > 0,
        });
        if (leadReply.handled) return;
      } catch (err) {
        console.error(`[min-budget] typed reply from ${from} failed: ${err.message}`);
      }
      try {
        // What an agent types after "Un client vous contacte" — "c'est
        // disponible", "visite demain 10h", "déjà loué" (2026-11-20). Only
        // within 24 h of an alert to this number, short text, no other
        // question of ours open; an advert or anything unread falls through.
        // eslint-disable-next-line global-require
        const tapReply = await require('../services/contactTapReplies').handleContactTapTextReply({
          from, text, hasMedia: mediaRefs.length > 0,
        });
        if (tapReply.handled) return;
      } catch (err) {
        console.error(`[contact-tap-reply] typed reply from ${from} failed: ${err.message}`);
      }
    }

    // SALE PRICE FOLLOW-UP — the answer to "at what price did it close?".
    // Checked before the quick replies and before gpt-4o: it is a bare number
    // or a "passer", and asking a language model to recognise either is waste.
    if (hasText) {
      const awaitingPrice = findListingAwaitingSalePrice(from);
      if (awaitingPrice) {
        const amount = parseSalePrice(text);
        if (amount !== null) {
          setAwaitingSalePrice(awaitingPrice.id, false);
          try {
            await require('../services/postgres')
              .markPropertySold(awaitingPrice.remote_property_id, amount, new Date(), {
                source: 'WHATSAPP_AGENT_REPLY',
              });
            console.log(`[status] listing #${awaitingPrice.id} closed at ${amount}`);
          } catch (err) {
            console.error(`[status] could not close listing #${awaitingPrice.id}: ${err.message}`);
          }
          await chakra.sendWhatsAppMessage(from, STATUS_CLOSED_REPLY, {
            replyToMessageId: primaryWamid || undefined,
          });
          return;
        }
        if (isDeclined(text)) {
          // Stays 'under_offer': off the market, transaction not recorded.
          // Honest, and it keeps the market export free of a fabricated price.
          setAwaitingSalePrice(awaitingPrice.id, false);
          await chakra.sendWhatsAppMessage(from, STATUS_SKIPPED_REPLY, {
            replyToMessageId: primaryWamid || undefined,
          });
          return;
        }
        // Anything else is not an answer to our question — fall through and
        // treat it as an ordinary message rather than swallowing it.
      }
    }

    // LISTING ENQUIRY — "je vous contacte via Lukka Place au sujet de ce
    // bien : … https://lukkaplace.com/listings/293".
    //
    // A message WE composed (web/lib/whatsapp.js's buildWhatsAppMessage),
    // carrying our own listing URL. Answered deterministically, before the
    // media download and before parseMessage, for the same reason the quick
    // replies below are: there is nothing here a language model can tell us
    // that the link does not already say, and letting it reach the model is
    // what produced the circular "consultez l'annonce sur notre site" reply
    // to a customer who had just come from that page. See
    // services/listingEnquiry.js.
    //
    // Three guards, each protecting an existing behaviour:
    //   - `!pending`: a draft awaiting confirmation makes every message a
    //     correction of it, never a new enquiry.
    //   - no media: in this pipeline a message carrying photos is a listing
    //     submission by default, and the storefront's enquiry message never
    //     carries any. An agent who pastes a listing link alongside their
    //     own property advert therefore still reaches the intake path.
    //   - `handled: false` from the handler itself — a link naming a
    //     listing that is not live falls straight through, so nothing is
    //     swallowed on the strength of a URL alone.
    // Our own opening line ("je vous contacte via Lukka Place au sujet de ce
    // bien") lifts the no-media guard: no agent's advert carries it, and a
    // customer sends it with a screenshot (2026-11-10). It also stands for the
    // link when the link is missing (services/listingEnquiry.js).
    const enquiryOpening = hasText && carriesEnquiryOpening(text);
    if (!pending && hasText && (mediaRefs.length === 0 || enquiryOpening) && pdfRefs.length === 0) {
      try {
        const enquiry = await handleListingEnquiry({ from, text, primaryWamid });
        if (enquiry.handled) return;
      } catch (err) {
        // Never costs the sender a reply: fall through to the ordinary path.
        console.error(`[enquiry] handling a listing enquiry from ${from} failed: ${err.message}`);
      }
    }
    if (!pending && hasText && mediaRefs.length === 0 && pdfRefs.length === 0) {
      // The same, from an agent's profile / the directory (/agents/<id>) or a
      // project page (/projets/<slug>) — services/contactRelay.js. Same guards.
      try {
        const contact = await handleContactLink({ from, text, primaryWamid });
        if (contact.handled) return;
      } catch (err) {
        console.error(`[contact-relay] handling a contact link from ${from} failed: ${err.message}`);
      }
    }

    // CUSTOMER SIGNUP — "Inscription Lukka Place (— Code : NADIA01)", the
    // message the storefront's "Créer mon compte via WhatsApp" pre-types
    // (services/customerOnboarding.js). Deterministic, before the model and
    // before the sales referral below (whose wording is "parrainage", never
    // matched here). Same guards as the listing enquiry: no draft, no media.
    if (!pending && hasText && mediaRefs.length === 0 && pdfRefs.length === 0) {
      try {
        const signup = await require('../services/customerOnboarding').handleCustomerSignupMessage({ from, text, primaryWamid });
        if (signup.handled) return;
      } catch (err) {
        console.error(`[customer-onboarding] handling a signup from ${from} failed: ${err.message}`);
      }
    }

    // SALES REFERRAL CODE — "… Code parrainage : JEAN01", the message a sales
    // rep's wa.me link pre-types. Deterministic, before the model, like the
    // listing enquiry above: the code is remembered for the account WhatsApp
    // onboarding will create (services/salesReferral.js). Only a message that
    // is NOTHING but the greeting and the code is answered and stops here; a
    // code inside a listing, a name reply or a draft correction is recorded
    // and the message carries on to ordinary processing.
    if (hasText) {
      try {
        const referral = await salesReferral.handleReferralMessage({
          from,
          text,
          primaryWamid,
          canReply: !pending && mediaRefs.length === 0 && pdfRefs.length === 0 && !getActiveConversation(from),
          midOnboarding: onboarding.getSession(from)?.state === 'AWAITING_NAME',
        });
        if (referral.handled) return;
      } catch (err) {
        console.error(`[sales-referral] handling a referral code from ${from} failed: ${err.message}`);
      }
    }

    // KNOWN CUSTOMER (2026-11-10, services/customerIdentity.js). Customers
    // and agents write to the same number since the storefront's WhatsApp
    // buttons route through it, and the agent-first defaults below turned two
    // customers into agents and their screenshots into listings (#806, #811).
    // A sender with a customer signal (lead, open visit, customer account)
    // and no agent signal (agent account, published listing):
    //   - an acknowledgment stays silent, as for anyone;
    //   - any other text goes to the customer assistant, never the agent
    //     how-to, greeting or signup reply;
    //   - a photo with no text gets a question back, never a draft.
    // Not when a draft awaits them, mid-onboarding (that question owns the
    // reply, and refuses sentences), with a PDF, or when the text stands
    // alone as a property on offer — a customer may also have one to let.
    if (!pending && pdfRefs.length === 0 && onboarding.getSession(from)?.state !== 'AWAITING_NAME'
      && (hasText || mediaRefs.length) && !(hasText && listingBoundary.standsAloneAsListing(text))) {
      let role = null;
      try {
        role = await customerIdentity.senderRole(from);
      } catch (err) {
        console.error(`[customer] role lookup for ${from} failed: ${err.message}`);
      }
      if (role?.role === 'customer') {
        const quick = hasText && mediaRefs.length === 0 ? matchQuickReply(text) : null;
        if (quick && quick.kind === 'ack') {
          console.log(`[customer] ${label} — acknowledgment from customer ${from}, no reply`);
          return;
        }
        if (hasText) {
          console.log(`[customer] ${label} — ${from} is a customer (${role.reasons.join(', ')}): customer assistant`);
          await handleBuyerMessage({ from, text, primaryWamid, intent: 'question' });
          return;
        }
        if (customerIdentity.claimPhotoReply(from)) {
          await chakra.sendWhatsAppMessage(from, customerIdentity.CUSTOMER_PHOTO_REPLY, {
            replyToMessageId: primaryWamid || undefined,
          });
          console.log(`[customer] ${label} — photo from customer ${from} (${role.reasons.join(', ')}): asked for the link, no draft`);
        } else {
          console.log(`[customer] ${label} — photo from customer ${from}: asked recently, no draft, no reply`);
        }
        return;
      }
    }

    // QUICK REPLIES — greeting / help / thanks, answered from a template.
    //
    // Before the media download and before parseMessage, because the point is
    // to spend nothing: a bare "bonjour" was costing a full ~4,850-token
    // extraction call to produce a reply that never varies.
    // services/quickReplies.js is deliberately narrow — anything carrying real
    // content falls through to the model.
    //
    // Four guards, each protecting an existing behaviour:
    //   - `!pending`: a draft awaiting confirmation makes every message a
    //     correction, never small talk.
    //   - no media: a photo captioned "bonjour" is a listing.
    //   - not mid-onboarding: AWAITING_NAME owns the next reply.
    //   - no active buyer conversation: that thread has its own engine, and
    //     one under human handoff must stay completely silent.
    if (!pending && hasText && mediaRefs.length === 0 && pdfRefs.length === 0) {
      const quick = matchQuickReply(text);
      const midOnboarding = onboarding.getSession(from)?.state === 'AWAITING_NAME';
      if (quick && !midOnboarding && !getActiveConversation(from)) {
        // "D'accord", "ok merci", 👍 — nothing was asked, so nothing is said.
        if (!quick.reply) {
          console.log(`[quick] ${label} — acknowledgment from ${from}, no reply`);
          return;
        }
        await chakra.sendWhatsAppMessage(from, quick.reply, {
          replyToMessageId: primaryWamid || undefined,
        });
        console.log(`[quick] ${label} — ${quick.kind} answered without a model call`);
        return;
      }
    }

    const images = photoRefs.length ? await downloadImages(photoRefs, label) : [];
    const videoPaths = await downloadAndStoreVideos(videoRefs, label);

    // Videos only, no caption: the model has nothing to read. They belong to
    // the draft awaiting this sender's OK when there is one; otherwise the
    // agent is asked for the description.
    if (!hasText && images.length === 0 && videoPaths.length) {
      if (pending) {
        applyListingCorrection(pending.id, null, null, wamids, [], videoPaths);
        const updated = getListing(pending.id);
        console.log(`[db] listing #${pending.id} gained ${videoPaths.length} video(s)`);
        await sendIntakeReply(
          from,
          listingCard.isGroupedListing(updated)
            ? {
              text: '🎬 Vidéo ajoutée à votre annonce.',
              buttons: listingCard.groupedIntakeButtons(updated),
              fallbackText: '🎬 Vidéo ajoutée à votre annonce. Répondez *OK* pour la publier.',
            }
            : listingCard.composeIntakeMessage(updated, { intro: '🎬 Vidéo ajoutée à votre annonce.' }),
          { primaryWamid },
        );
      } else {
        await chakra.sendWhatsAppMessage(from, VIDEO_NEEDS_TEXT_REPLY, {
          replyToMessageId: primaryWamid || undefined,
        });
        console.log(`[chakra] ${label}: video with no text and no draft — asked for the description`);
      }
      return;
    }

    // Every download failed and there was no caption — nothing left to read.
    if (!hasText && images.length === 0 && videoRefs.length) {
      await chakra.sendWhatsAppMessage(from, VIDEO_DOWNLOAD_FAILED_REPLY, {
        replyToMessageId: primaryWamid || undefined,
      });
      console.warn(`[chakra] ${label}: video could not be downloaded and no caption — asked to resend`);
      return;
    }
    if (!hasText && images.length === 0) {
      console.warn(`[chakra] ${label}: no caption and no usable image — skipped`);
      return;
    }

    // Persist whatever survived the download so the listing keeps its photos —
    // services/openai.js only ever holds them in memory for the vision call.
    const photoPaths = images.length ? persistImages(images, label) : [];
    if (photoPaths.length) {
      console.log(`[chakra] ${label}: stored ${photoPaths.length} photo(s)`);
    }

    // Set below by the sender-recognition fork: either the confirmation that
    // a known agent's listing is linked to their account, or the registration
    // ask for a sender who has no account yet. Kept out here so the single
    // send at the end of this function stays the only place a reply leaves
    // the intake path. `suffixKind` exists only for the log line.
    let intakeSuffix = null;
    // The agent's first name when we know them, for the card's thank-you line.
    let agentFirstName = null;
    let suffixKind = null;

    // A listing already awaiting this sender's 'OK' is passed back to the model
    // as context, so a two-word follow-up ("non 1100$") is understood as an edit
    // of that draft rather than as an unreadable new submission. Nothing is
    // added when there is no pending listing — see draftContextFromListing.
    // A failed model call (rate limit, exhausted credit, timeout) used to
    // surface only as "[group] … failed" in the log: the agent, who may
    // already have been told "Message reçu, un instant…", heard nothing more
    // and the listing was never stored. Tell them to resend instead — except
    // in a conversation a human has taken over, which stays silent.
    // NEW LISTING, DECIDED BEFORE THE READ (2026-11-23). When the text alone
    // shows a different property — photos with a listing of its own, or a
    // different price AND commune / kind — the boundary below would override
    // the model's in-context reading and read the message AGAIN without the
    // context: two gpt-4o reads, the first thrown away (40 of 467 production
    // reads, 2026-11-14 → 23). Deciding it here reads once, without context —
    // the very reading that used to be stored. Cases that need the model's
    // intent still go through the read-then-check path below.
    const preBoundary = hasText && contextListing
      ? listingBoundary.newListingReason({
        text,
        photoCount: photoPaths.length + videoPaths.length,
        intent: null,
        context: contextListing,
      })
      : null;

    let parsed;
    try {
      parsed = await parseMessage(text, {
        senderPhone: from,
        images,
        ...(contextListing && !preBoundary ? draftContextFromListing(contextListing) : {}),
      });
    } catch (err) {
      console.error(`[openai] ${label} — extraction failed, ${from} told to resend: ${err.message}`);
      const conversation = getActiveConversation(from);
      if (!conversation || conversation.ai_active) {
        await chakra.sendWhatsAppMessage(from, EXTRACTION_FAILED_REPLY, {
          replyToMessageId: primaryWamid || undefined,
        });
      }
      return;
    }

    // NEW LISTING BOUNDARY (services/listingBoundary.js). With a listing in
    // context the model leans towards "correction", and for an agent posting
    // listing after listing that lean folded whole properties — photos and all
    // — into the previous one, or into their name at onboarding (2026-10-20).
    // A burst that stands alone as a listing is re-read WITHOUT the context,
    // because a correction-mode extraction is the merged draft, and stored as
    // its own row. Short edits never qualify, so the correction loop is intact.
    {
      const awaitingName = onboarding.getSession(from)?.state === 'AWAITING_NAME';
      const first = parsed.extracted_data;
      const boundary = preBoundary || (hasText && !first.is_listing && (contextListing || awaitingName)
        ? listingBoundary.newListingReason({
          text,
          photoCount: photoPaths.length + videoPaths.length,
          intent: first.intent,
          context: contextListing || null,
        })
        : null);
      if (boundary) {
        console.log(
          `[boundary] ${label} — a NEW listing, not ${contextListing ? `a correction of #${contextListing.id}` : 'a name reply'} ` +
            `(${boundary.reason}${boundary.differences.length ? `: ${boundary.differences.join(', ')} differ` : ''})`
            + (preBoundary ? ' — decided before the read, read once' : ''),
        );
        if (contextListing && !preBoundary) {
          try {
            parsed = await parseMessage(text, { senderPhone: from, images });
          } catch (err) {
            console.error(`[openai] ${label} — re-extraction failed, ${from} told to resend: ${err.message}`);
            await chakra.sendWhatsAppMessage(from, EXTRACTION_FAILED_REPLY, {
              replyToMessageId: primaryWamid || undefined,
            });
            return;
          }
        }
        Object.assign(parsed.extracted_data, {
          is_listing: true,
          intent: 'listing',
          is_correction: false,
          is_confirmed: false,
          listing_status_update: null,
        });
      }
    }
    const { extracted_data: extracted, whatsapp_reply: modelReply, _meta } = parsed;

    // What the agent is sent. The model's prose by default; for a listing or a
    // correction, its greeting plus a card rendered from the STORED row
    // (services/listingCard.js) — so the card the agent approves is exactly
    // what gets published, not the model's own retelling of it.
    let reply = modelReply;
    // The short card with its buttons (listingCard.composeIntakeMessage), when
    // the answer is a draft's card; sent by sendIntakeReply at the end.
    let intakeMessage = null;

    console.log(
      `[openai] ${label} — listing=${extracted.is_listing} intent=${extracted.intent} ` +
        `confidence=${extracted.confidence} images=${_meta.imageCount} ` +
        `messages=${messages.length} tokens=${_meta.usage?.total_tokens ?? '?'}`,
    );

    // Belt-and-braces on top of the prompt's own normalisation instructions:
    // collapse whatever spelling the model settled on onto the master list
    // (services/locations.js) so a near-miss ("gombé" surviving the prompt,
    // an accent GPT-4o left alone) doesn't reach storage un-normalised. A
    // name with no confident match — a genuinely new/informal one — is left
    // as the model wrote it rather than dropped.
    //
    // No commune but a quartier (or a reference) that belongs to ONE commune:
    // the commune is deduced and recorded as such (`commune_inferred_from`, in
    // parsed_json), and the card says so for the agent to confirm. A name that
    // exists in several communes is never guessed — the card asks which
    // (services/listingCard.js). services/locations.js inferListingLocation.
    {
      // The answer to the card's "dans quelle commune ?": a short reply that is
      // exactly a commune name fills the draft's commune, whatever the model
      // made of one bare word.
      // The city the listing is in (services/cities.js): the model's reading
      // of this message, else the draft's. null = Kinshasa, as before.
      const statedCity = extracted.city || pending?.city || null;
      if (pending && !pending.commune && !extracted.is_listing && hasText) {
        const named = communeNamedIn(text, { city: pending.city || null });
        if (named) {
          extracted.commune = named;
          extracted.is_correction = true;
        }
      }
      const statedCommune = extracted.commune;
      const located = inferListingLocation({
        commune: extracted.commune,
        quartier: extracted.quartier,
        reference: extracted.reference,
        city: statedCity,
      });
      extracted.city = located.city;
      if (located.commune) extracted.commune = located.commune;
      if (located.quartier) extracted.quartier = located.quartier;
      if (located.locationTidied) {
        // A landmark kept out of the quartier, or a quartier found in the
        // reference (services/locations.js tidyListingLocation). A quartier it
        // emptied must reach a correction too, which skips nulls otherwise.
        extracted.quartier = located.quartier;
        extracted.reference = located.reference;
        extracted.quartier_cleared = !located.quartier;
        console.log(`[location] ${label} — ${located.locationTidied}: quartier "${located.quartier || ''}", reference "${located.reference || ''}"`);
      }
      if (located.communeInferredFrom) {
        extracted.commune_inferred_from = located.communeInferredFrom;
        console.log(`[location] ${label} — commune ${located.commune} deduced from "${located.communeInferredFrom}"`);
      } else if (statedCommune && !(pending && pending.commune && placeKey(pending.commune) === placeKey(located.commune))) {
        // The agent named the commune (or changed it): nothing is deduced any more.
        // A correction that merely echoes the draft's deduced commune leaves the note.
        extracted.commune_inferred_from = null;
      }
      if (located.ambiguous) {
        console.log(`[location] ${label} — "${located.ambiguous.name}" is in ${located.ambiguous.communes.join(' / ')}; asking`);
      }
    }

    // AGENT ONBOARDING — the reply to "what is your name and your agency?".
    //
    // Checked before the buyer branch and before the listing branch, and
    // gated on `!extracted.is_listing` so a sender who answers by simply
    // sending another property is treated as submitting that property (which
    // is what they did) rather than having "Villa 3 chambres Gombe 1500$"
    // stored as their name.
    //
    // A failed capture (unparseable answer, Postgres down) deliberately falls
    // THROUGH to the normal reply below rather than returning: the sender
    // gets a sensible response either way, and the session stays open so the
    // question can be asked again on their next listing.
    if (!extracted.is_listing && hasText && onboarding.getSession(from)?.state === 'AWAITING_NAME') {
      const result = await onboarding.completeOnboarding(from, text, {
        pendingListingId: pending ? pending.id : null,
      });
      if (result.handled) {
        console.log(`[onboarding] ${from} registered from WhatsApp`);
        return;
      }
      // A question or a sentence is never a name (2026-11-10). One that reads
      // as a customer asking about a property, after a draft made of a bare
      // photo (their screenshot), ends the onboarding: the draft is set aside
      // (never moderated) and the customer assistant answers. Otherwise the
      // name is asked again.
      if (result.reason === 'sentence') {
        const screenshotDraft = pending && !String(pending.raw_text || '').trim();
        if (result.customerLike && (!pending || screenshotDraft)) {
          if (pending) setDraftAsideAsCustomerMessage(pending.id, 'name-reply-was-a-customer-question');
          clearOnboardingSession(from);
          console.log(
            `[onboarding] ${from} answered the name question as a customer — onboarding closed`
              + (pending ? `, draft #${pending.id} set aside` : '') + '; customer assistant',
          );
          await handleBuyerMessage({ from, text, primaryWamid, intent: 'question' });
          return;
        }
        await chakra.sendWhatsAppMessage(from, onboarding.NAME_REASK_REPLY, {
          replyToMessageId: primaryWamid || undefined,
        });
        console.log(`[onboarding] ${from} reply was a sentence, not a name — asked again, no account`);
        return;
      }
      console.log(`[onboarding] ${from} reply not usable as a name (${result.reason}) — falling through`);
    }

    // AVAILABILITY CHANGE — "c'est loué", "vendu", "c'est encore libre".
    //
    // Routed here rather than parsed as a new property: before this, "c'est
    // loué" was just a non-listing message and the listing stayed on the
    // storefront forever, which is how a portal fills with properties nobody
    // can rent.
    //
    // A concluded sale/let is written as 'under_offer', NOT 'closed'. web's
    // markListingSoldAction makes 'closed' reachable only WITH a real
    // sold_price, because the market export (asking vs achieved) is built on
    // that figure. So the listing is retired immediately — which needs no
    // figure — and the price is asked for; answering upgrades it to a properly
    // recorded 'closed' (see the sale-price branch above).
    // "C'est loué" about a draft never sent to moderation: there is nothing on
    // the site to retire. It used to answer "retiré des recherches", ask the
    // closing price, and leave the draft to be auto-submitted 3 h later.
    if (pending && contextListing === pending && extracted.listing_status_update
      && extracted.listing_status_update !== 'disponible') {
      // eslint-disable-next-line global-require
      require('../services/db').withdrawDraft(pending.id);
      console.log(`[status] draft #${pending.id} withdrawn — ${extracted.listing_status_update} before confirmation (from ${from})`);
      await chakra.sendWhatsAppMessage(from, DRAFT_WITHDRAWN_REPLY, { replyToMessageId: primaryWamid || undefined });
      return;
    }
    if (contextListing && extracted.listing_status_update) {
      const pg = require('../services/postgres');
      const update = extracted.listing_status_update;
      let statusReply;

      try {
        if (update === 'disponible') {
          await pg.markPropertyAvailable(contextListing.remote_property_id);
          setAwaitingSalePrice(contextListing.id, false);
          statusReply = STATUS_AVAILABLE_REPLY;
        } else {
          await pg.markPropertyUnderOffer(contextListing.remote_property_id);
          setAwaitingSalePrice(contextListing.id, true);
          statusReply = STATUS_ASK_PRICE_REPLY;
        }
        console.log(`[status] listing #${contextListing.id} -> ${update} (from ${from})`);
      } catch (err) {
        // Postgres down: say so rather than claiming it worked. The listing is
        // still live, and the agent needs to know that.
        console.error(`[status] listing #${contextListing.id} update failed: ${err.message}`);
        statusReply = STATUS_FAILED_REPLY;
      }

      await chakra.sendWhatsAppMessage(from, statusReply, {
        replyToMessageId: primaryWamid || undefined,
      });
      return;
    }

    // CORRECTION TO AN ALREADY-PUBLISHED LISTING.
    //
    // The pending-draft correction below only ever matched a listing awaiting
    // confirmation. This is the same edit loop for one already live: merge the
    // change locally, then push it to Postgres so the storefront actually
    // shows it — a correction that stopped at SQLite would leave the agent
    // believing they had fixed a price the public still sees wrong.
    if (!extracted.is_listing && !pending && recentlyPublished && extracted.is_correction) {
      applyListingCorrection(recentlyPublished.id, extracted, text, wamids, photoPaths, videoPaths);
      resyncListing(recentlyPublished.id, { agentEdit: true });
      const corrected = getListing(recentlyPublished.id);
      if (!listingCard.isGroupedListing(corrected)) {
        // No "déjà en ligne": `published` here may still be awaiting moderation.
        reply = listingCard.composeIntakeMessage(corrected, {
          mode: 'published',
          intro: listingCard.introFrom(modelReply, null),
        }).text;
      }
      console.log(`[db] published listing #${recentlyPublished.id} corrected by ${from}`);
      await chakra.sendWhatsAppMessage(from, reply, {
        replyToMessageId: primaryWamid || undefined,
      });
      console.log(`[chakra] reply sent to ${from}`);
      return;
    }

    // CONVERSATIONAL CONFIRMATION — the fallback behind the regex above.
    //
    // The regex short-circuit at the top of this function still handles a plain
    // 'OK' with no model call at all. This branch only catches what the regex
    // deliberately refuses to match: "c'est bon, publiez", "parfait merci".
    //
    // Three conditions, all required, so the model can never publish anything
    // it wasn't shown: a listing must already be pending for THIS sender, the
    // model must have judged the message a pure approval (is_confirmed — false
    // for "ok mais 4 chambres", which falls through to the correction merge
    // below), and the message must not stand alone as a new listing, so a fresh
    // property can never publish the previous draft as a side effect.
    //
    // Placed after the onboarding branch on purpose: for an unregistered sender
    // answering the name question IS the confirmation (see CLAUDE.md, "WhatsApp
    // Agent Onboarding"), and that path must keep priority.
    if (pending && extracted.is_confirmed && !extracted.is_listing) {
      // Photos from this burst are already downloaded and persisted
      // (photoPaths): attached first, then the same gate as the "OK" path —
      // the plan limit included, which this path used to skip.
      if (photoPaths.length || videoPaths.length) {
        applyListingCorrection(pending.id, null, null, wamids, photoPaths, videoPaths);
      }
      await confirmDraft(pending.id, { from, text, primaryWamid, via: 'conversational confirmation' });
      return;
    }

    // Customer search, not an agent submission — route to the buyer
    // conversation engine (services/buyerConversation.js) instead of the
    // agent-intake reply below. Scoped tightly: only fires when this sender
    // has no listing awaiting confirmation (`pending`), so an agent
    // mid-way through submitting their own listing is never redirected here
    // even if a correction reply happens to get classified as non-listing.
    // See CLAUDE.md's "WhatsApp Property-Search Assistant" section.
    if (!extracted.is_listing && !pending && extracted.intent === 'buyer_request') {
      await handleBuyerMessage({ from, text, primaryWamid, intent: extracted.intent });
      return;
    }

    if (extracted.is_listing) {
      // Stands on its own as a complete listing — always its own row, even if
      // this sender still has an earlier one awaiting confirmation (e.g. a
      // second, unrelated property posted before replying 'OK' to the first).
      if (extracted.is_multi_property && photoPaths.length) {
        // persistImages keeps the order of `images`, so index i of both is the same photo.
        extracted.photo_blocks = images.map((image) => image.block ?? 0);
      }
      if (extracted.is_multi_property && videoPaths.length) {
        extracted.video_blocks = videoPaths.blocks;
      }
      const { id, duplicate } = insertListing(extracted, from, {
        wamid: primaryWamid,
        groupWamids: wamids,
        agentName: profileName,
        rawText: text,
        photos: photoPaths,
        videos: videoPaths,
      });

      if (duplicate) {
        // Lost a race with a concurrent retry; the row is already on file.
        console.log(`[dedupe] ${primaryWamid} raced — stored as listing #${id}, no reply sent`);
        return;
      }

      console.log(
        `[db] listing #${id} saved from ${from}` +
          (wamids.length > 1 ? ` (${wamids.length} messages)` : ''),
      );

      // AUTO-ATTRIBUTION — who sent this?
      //
      // One lookup (services/agentOnboarding.js's identifySender), two
      // outcomes:
      //
      //   Recognised, phone-verified agent — the listing is stamped with
      //   their `agents.id` and the reply says so by name, so they can see
      //   it landed on their account instead of guessing. The stamp is a
      //   local record; services/postgres.js's syncListingToPostgres still
      //   resolves attribution live when the listing is published, which is
      //   what actually populates properties.agent_id and puts the property
      //   on their web dashboard.
      //
      //   Nobody we know — the reply carries a structured summary card and
      //   one question instead of ending at "répondez OK". Answering that
      //   question IS the confirmation for an unregistered sender (see
      //   services/agentOnboarding.js), so they are never asked to
      //   acknowledge the same listing twice.
      //
      // A sender matching an *unverified* account is neither: identifySender
      // reports them unregistered (so nothing is attributed to an account
      // nobody proved they own) while shouldOnboard still sees the existing
      // row and stays quiet rather than asking them to register twice.
      //
      // Wrapped: a recognition failure — Postgres down, most likely — must
      // never cost the agent the reply confirming we received their property.
      try {
        const identity = await onboarding.identifySender(from);

        // `{}` for the listing: the reply above already carries the full card
        // from the row, and the short card these used to append repeated it.
        if (identity.registered) {
          // Attributed silently: the "reconnu et lié à votre compte" paragraph
          // under every card was noise the agent scrolled past (2026-11-21).
          attributeListingToAgent(id, identity.agentId);
          console.log(`[recognition] listing #${id} from ${from} attributed to agent #${identity.agentId}`);
          suffixKind = 'recognition';
          agentFirstName = identity.firstName || null;
        } else if (await onboarding.shouldOnboard(from, { agent: identity.agent })) {
          const prompt = onboarding.startOnboarding(from, {}, 0);
          if (prompt) {
            intakeSuffix = prompt;
            suffixKind = 'registration';
          }
        } else if (onboarding.unverifiedAccountNote(identity.agent)) {
          // An account exists on this number but was never verified: say so
          // and how to fix it, instead of a reply that ignores the account.
          intakeSuffix = onboarding.unverifiedAccountNote(identity.agent);
          suffixKind = 'unverified';
        }
      } catch (err) {
        console.warn(`[intake] sender recognition failed for ${from}: ${err.message}`);
      }

      const stored = getListing(id);
      const onboardingMode = suffixKind === 'registration';
      if (!listingCard.isGroupedListing(stored)) {
        // A personal thank-you above the card (owner, 2026-11-21).
        intakeMessage = listingCard.composeIntakeMessage(stored, {
          mode: onboardingMode ? 'onboarding' : 'draft',
          intro: listingCard.thankYouIntro(agentFirstName),
        });
      } else if (!onboardingMode) {
        // The model's itemised recap stays; its own "Répondez OK" line gives
        // way to the buttons (kept in the text fallback).
        intakeMessage = {
          text: String(modelReply || '').split('\n').filter((line) => !/r[ée]pondez/i.test(line)).join('\n').trim() || modelReply,
          buttons: listingCard.groupedIntakeButtons(stored),
          fallbackText: modelReply,
        };
      }
    } else if (pending && supportHandoff.draftChanges(extracted, pending).length === 0
      // A "correction" that changes no fact is not one (2026-11-28): gpt-5.1
      // flagged "mon lien d'activation a expiré…" as a correction 2 runs in 3
      // while reading it as a question — the flag alone must not keep the
      // question from the service client.
      && supportHandoff.isSupportQuestion({ ...extracted, is_correction: false }, {
        hasText, hasMedia: Boolean(photoPaths.length || videoPaths.length),
      })) {
      // A question or a complaint while a draft waits (2026-11-26): it is not
      // a correction — the draft is left as it was, and the question goes to
      // the service client in one tap (services/supportHandoff.js). Only when
      // the reading changes no fact of the draft: a correction asked as a
      // question ("on peut mettre 1200$ ?") still goes to the branch below.
      reply = supportHandoff.supportReply({ question: text, pending: true, repeat: supportHandoff.wasRecentlyHandedOff(from) });
      supportHandoff.markHandedOff(from);
      console.log(`[intake] ${label} — question from ${from} with draft #${pending.id} open: handed to the service client, draft unchanged`);
      // The desk sees it too, tapped or not (fire-and-forget, never throws).
      supportHandoff.copyToDesk({ from, question: text, profileName, pendingId: pending.id });
    } else if (pending) {
      // Doesn't stand alone as a listing, but a prior one is still pending —
      // treat it as a correction/refinement of that listing rather than noise.
      // A reading that changes a fact shows the card even when the model did
      // not call it a correction (a correction asked as a question,
      // 2026-11-26): no change lands on a draft without the agent seeing it.
      const changedFacts = supportHandoff.draftChanges(extracted, pending);
      applyListingCorrection(pending.id, extracted, text, wamids, photoPaths, videoPaths);
      console.log(`[db] listing #${pending.id} updated (correction from ${from}${changedFacts.length ? `; changed ${changedFacts.join(', ')}` : '; no fact changed'}, intent ${extracted.intent})`);
      // A bare "non" changes nothing and the model asks which line is wrong —
      // that reply stands. A real correction gets the card from the row.
      const updated = getListing(pending.id);
      // Photos sent after the card ("Ajouter des photos"): always the card
      // again, now with Publier — and "ajoutées", not "c'est corrigé".
      const photosOnly = !hasText && Boolean(photoPaths.length || videoPaths.length);
      if ((extracted.is_correction || photosOnly || changedFacts.length) && !listingCard.isGroupedListing(updated)) {
        intakeMessage = listingCard.composeIntakeMessage(updated, {
          intro: photosOnly ? listingCard.MEDIA_ADDED_INTRO : listingCard.introFrom(modelReply, null),
        });
      }
    } else if (onboarding.getSession(from)?.state !== 'AWAITING_NAME') {
      // A known customer whose message reached this far (it read as an
      // offer, the model disagreed) is answered as a customer, not with the
      // agent how-to (2026-11-10).
      let role = null;
      try {
        role = await customerIdentity.senderRole(from);
      } catch (err) {
        console.error(`[customer] role lookup for ${from} failed: ${err.message}`);
      }
      if (role?.role === 'customer' && hasText) {
        await handleBuyerMessage({ from, text, primaryWamid, intent: extracted.intent || 'question' });
        return;
      }
      // A follow-up in a search the assistant is having with this person
      // (2026-11-26): "A la recherche de chambre + salon à Matete" went to the
      // assistant, the next message 25 s later — "Limete salongo vers saut de
      // mouton…" — read alone, was not a search on its own and got the agents'
      // how-to. While the assistant spoke with them in the last 2 h, it goes
      // back to the assistant, which has the conversation.
      if (role?.role !== 'agent' && hasText && recentBuyerConversation(from)) {
        console.log(`[intake] ${label} — follow-up in a recent search with ${from}: to the buyer assistant`);
        await handleBuyerMessage({ from, text, primaryWamid, intent: extracted.intent || 'question' });
        return;
      }
      // A question (not chit-chat) goes to the service client in one tap,
      // its words pre-typed (2026-11-26, services/supportHandoff.js).
      if (supportHandoff.isSupportQuestion(extracted, {
        hasText, hasMedia: Boolean(photoPaths.length || videoPaths.length), knownAgent: role?.role === 'agent',
      })) {
        reply = supportHandoff.supportReply({ question: text, repeat: supportHandoff.wasRecentlyHandedOff(from) });
        supportHandoff.markHandedOff(from);
        console.log(`[intake] ${label} — question from ${from}: handed to the service client`);
        supportHandoff.copyToDesk({ from, question: text, profileName });
      } else {
        // Not a listing and nothing pending: the model's own prose used to go
        // out here ("veuillez visiter notre site" with no link, launch
        // 2026-10-20). Send the fixed how-to instead, and only once per
        // FALLBACK_QUIET_MS — a sender who keeps chatting is not answered with
        // the same paragraph every time.
        const last = fallbackSentAt.get(from);
        if (last && Date.now() - last < FALLBACK_QUIET_MS) {
          console.log(`[intake] ${label} — not a listing, how-to already sent to ${from} recently; no reply`);
          return;
        }
        fallbackSentAt.set(from, Date.now());
        reply = FALLBACK_REPLY;
      }
    }

    if (intakeMessage) {
      const how = await sendIntakeReply(from, intakeMessage, { primaryWamid, suffix: intakeSuffix });
      console.log(`[chakra] card sent to ${from} as ${how}${suffixKind ? ` (${suffixKind})` : ''}`);
      return;
    }
    await chakra.sendWhatsAppMessage(from, intakeSuffix ? `${reply}

${intakeSuffix}` : reply, {
      replyToMessageId: primaryWamid || undefined,
    });
    console.log(`[chakra] reply sent to ${from}${suffixKind ? ` (with ${suffixKind})` : ''}`);
  } finally {
    wamids.forEach((wamid) => inFlight.delete(wamid));
  }
}

router.post('/', verifyWebhookSecret, (req, res) => {
  // Acknowledge first: providers retry deliveries they consider failed, and a
  // gpt-4o call takes longer than the ack window allows.
  res.sendStatus(200);

  // Any authenticated delivery — a message, a status callback, even a payload
  // this parser cannot read — proves the webhook is arriving. The ops alert
  // sweep's silence check reads it (services/opsAlerts.js); only listings and
  // assistant messages are otherwise stored.
  try {
    touchEngineMarker('whatsapp_webhook');
  } catch (err) {
    console.warn(`[webhook] could not record the delivery time: ${err.message}`);
  }

  const messages = extractInboundMessages(req.body);

  if (messages.length === 0) {
    // Distinguish the two very different reasons for finding nothing: a normal
    // status callback (sent/delivered/read) versus a payload shape this parser
    // does not understand. Only the second one is a problem, and diagnosing it
    // needs the actual body.
    // Statuses come in Chakra's own shape ({event: 'status', …}) since its
    // "Status events" box was ticked (2026-11-26); refusals are recorded for
    // the ops alert sweep (services/sendStatus.js). Sent/delivered/read are
    // not logged one by one: they arrive for every message we send.
    const statuses = statusEventsOf(req.body);

    if (statuses.length) {
      recordStatusEvents(statuses, req.body);
    } else {
      console.warn(
        '[chakra] UNRECOGNISED payload — no messages extracted. Body: ' +
          JSON.stringify(req.body).slice(0, 1500),
      );
    }
    return;
  }

  for (const message of messages) {
    console.log(
      `[chakra] inbound ${message.type} from ${message.from} — ${message.wamid || 'no id'}` +
        (message.media?.length ? ` (${message.media.length} media)` : '') +
        // What they wrote, short and on one line: agents' messages are stored
        // nowhere else, and "what did the agent actually say?" was unanswerable
        // when a visit reply went missing (2026-11-09, request #19).
        (message.text ? ` : "${String(message.text).replace(/\s+/g, ' ').trim().slice(0, 160)}"` : ''),
    );

    // Opens (or keeps open) this number's 24 h window for plain texts —
    // services/sessionWindow.js. Best-effort: never blocks the message.
    let previousInboundAt = null;
    try {
      previousInboundAt = lastInboundAt(message.from);
      recordInbound(message.from);
    } catch (err) {
      console.warn(`[webhook] could not record the inbound time for ${message.from}: ${err.message}`);
    }
    // Every inbound message, with its text, in whatsapp_message_log
    // (services/messageLog.js; a redelivered wamid is kept once). Never throws.
    messageLog.recordInbound(message);

    // The referral programme announcement, for a verified agent who has not
    // had it (services/referralAnnounce.js). A delayed side effect: the
    // message below is processed exactly as it would be without it.
    scheduleReferralAnnouncement({
      from: message.from,
      previousInboundAt,
      isExcluded: (waId) => opsDesk.isOpsSender(waId) || groupRelay.isRelaySender(waId),
    });

    // Skip a known redelivery before it joins a group, so it never restarts a
    // debounce window for a listing that is already on file.
    if (message.wamid && findByWamid(message.wamid)) {
      console.log(`[dedupe] ${message.wamid} already stored — skipped`);
      continue;
    }

    // A real message we recognise but don't parse (video, audio, a shared
    // location, …) — tell the agent directly rather than silently dropping
    // it. No AI call, no burst-grouping: this never becomes a listing.
    if (isUnsupportedType(message)) {
      chakra.sendWhatsAppMessage(message.from, UNSUPPORTED_MEDIA_REPLY, {
        replyToMessageId: message.wamid || undefined,
      })
        .then(() => console.log(`[chakra] ${message.type} from ${message.from} — sent unsupported-format reply`))
        .catch((err) => {
          console.error(`[chakra] failed to reply to unsupported ${message.type} from ${message.from}: ${err.message}`);
        });
      continue;
    }

    try {
      const maybePromise = enqueueMessage(message);
      if (maybePromise) {
        maybePromise.catch((err) => {
          console.error(`[chakra] ${message.wamid || message.from} failed: ${err.message}`);
        });
      }
    } catch (err) {
      console.error(`[chakra] ${message.wamid || message.from} failed: ${err.message}`);
    }
  }
});

module.exports = router;
module.exports.extractInboundMessages = extractInboundMessages;
module.exports.processGroup = processGroup;
module.exports.enqueueMessage = enqueueMessage;
module.exports.flushAll = flushAll;
module.exports.isAffirmative = isAffirmative;
module.exports.adaptiveIdleMs = adaptiveIdleMs;
module.exports.parseSalePrice = parseSalePrice;
module.exports.isDeclined = isDeclined;
module.exports.looksLikePdf = looksLikePdf;
module.exports.STATUS_ASK_PRICE_REPLY = STATUS_ASK_PRICE_REPLY;
module.exports.STATUS_CLOSED_REPLY = STATUS_CLOSED_REPLY;
module.exports.ACK_REPLY = ACK_REPLY;
module.exports.ALREADY_SENT_REPLY = ALREADY_SENT_REPLY;
module.exports.DRAFT_WITHDRAWN_REPLY = DRAFT_WITHDRAWN_REPLY;
module.exports.FIX_PROMPT_REPLY = FIX_PROMPT_REPLY;
module.exports.PHOTOS_PROMPT_REPLY = PHOTOS_PROMPT_REPLY;
module.exports.STATUS_AVAILABLE_REPLY = STATUS_AVAILABLE_REPLY;
module.exports.PDF_UNREADABLE_REPLY = PDF_UNREADABLE_REPLY;
module.exports.PUBLISHED_REPLY = PUBLISHED_REPLY;
module.exports.VOICE_UNREADABLE_REPLY = VOICE_UNREADABLE_REPLY;
module.exports.PHOTO_REQUIRED_REPLY = PHOTO_REQUIRED_REPLY;
module.exports.VIDEO_NEEDS_TEXT_REPLY = VIDEO_NEEDS_TEXT_REPLY;
module.exports.VIDEO_DOWNLOAD_FAILED_REPLY = VIDEO_DOWNLOAD_FAILED_REPLY;
module.exports.downloadAndStoreVideos = downloadAndStoreVideos;
module.exports.publishedReply = publishedReply;
module.exports.isUnsupportedType = isUnsupportedType;
module.exports.UNSUPPORTED_MEDIA_REPLY = UNSUPPORTED_MEDIA_REPLY;
