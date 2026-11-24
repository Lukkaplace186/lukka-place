/**
 * Listings captured from WhatsApp GROUPS.
 *
 * The Cloud API never delivers group messages to this engine's webhook — not
 * even for the business number while it sits in the groups through the
 * WhatsApp Business app (measured 2026-10-21: 607 inbound messages, none from a
 * group). Most Kinshasa listings are posted in brokers' admin-only groups, so a
 * second number, a plain WhatsApp member of those groups, brings them in:
 *
 *  - via 'relay':  staff forward group posts from that number to the intake
 *    number. RELAY_NUMBERS lists it; routes/webhook.js hands its bursts here
 *    before any draft, onboarding or quick-reply logic.
 *  - via 'reader': group-reader/ (a linked device of that number) posts each
 *    group post to POST /internal/group-posts with the author's real number.
 *
 * One path for both. A group post is stored as its own listing row. Since
 * 2026-11-05 (owner) it is NOT published: it only feeds the price guide
 * (marketSources/whatsappGroup.js). GROUP_CAPTURE_PUBLISH_GROUPS (one group at a
 * time, with its admins' consent) or GROUP_CAPTURE_PUBLISH=on (every group)
 * restores the old behaviour, described next: sent to the approval queue at once — nobody is
 * asked for "OK", nobody is onboarded,
 * nothing is ever sent to the poster or into a group. The relay phone (our
 * staff) gets one receipt per burst. Duplicates — the same post forwarded from
 * three groups — are dropped by text and photo fingerprints. The moderator sees
 * where it came from in a console note (`console_admin_notes`).
 *
 * The listing's wa_id is the poster's number when known, so a broker who later
 * verifies that number is linked to their listings by the usual claim; until
 * then nothing is attributed (same phone_verified_at gate as every write path).
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const db = require('./db');
const { normaliseOpsNumber, opsNumber } = require('./opsDesk');
const { standsAloneAsListing } = require('./listingBoundary');

const SOURCE = 'whatsapp-group';

/** Groups (JIDs) whose posts are published: GROUP_CAPTURE_PUBLISH_GROUPS, read at call time. */
function publishingGroups() {
  return String(process.env.GROUP_CAPTURE_PUBLISH_GROUPS || '')
    .split(/[,;\s]+/)
    .map((jid) => jid.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Whether a capture is published into the approval queue. Since 2026-11-05
 * (owner) group posts are kept for the price guide only and never become
 * listings, except: GROUP_CAPTURE_PUBLISH=on publishes every group, and
 * GROUP_CAPTURE_PUBLISH_GROUPS names the groups whose admins agreed to have
 * their listings taken (owner, 2026-11-09: Prince immo tout kin; 2026-11-11:
 * JOKER AGENCY). The others get the price-only read (ingestPricesOnly). A relay
 * burst names no group, so it follows GROUP_CAPTURE_PUBLISH alone.
 */
function capturesPublish(groupJid) {
  if (String(process.env.GROUP_CAPTURE_PUBLISH || '').trim().toLowerCase() === 'on') return true;
  const jid = String(groupJid || '').trim().toLowerCase();
  return Boolean(jid) && publishingGroups().includes(jid);
}
const FINGERPRINT_DAYS = 30;
/** Below this many folded characters a text says too little to be called the same post. */
const MIN_TEXT_FINGERPRINT = 40;

db.db.exec(`
  CREATE TABLE IF NOT EXISTS listing_fingerprints (
    kind       TEXT NOT NULL,
    hash       TEXT NOT NULL,
    listing_id INTEGER NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (kind, hash)
  );
`);

// A video or photos a relay sends on their own, held while it picks which of
// several drafts they belong to (2026-11-24). Paths are already on disk.
db.db.exec(`
  CREATE TABLE IF NOT EXISTS relay_held_media (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    relay       TEXT NOT NULL,
    photos      TEXT NOT NULL DEFAULT '[]',
    videos      TEXT NOT NULL DEFAULT '[]',
    wamids      TEXT NOT NULL DEFAULT '[]',
    listing_id  INTEGER,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

function envMs(name, fallback) {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** How long a relay's forwarded text waits for its photos/video (RELAY_TEXT_WAIT_MS, call time). */
function relayTextWaitMs() {
  return envMs('RELAY_TEXT_WAIT_MS', 60000);
}

/** A relay burst's ceiling from its first message (RELAY_MAX_WAIT_MS, call time). */
function relayMaxWaitMs() {
  return envMs('RELAY_MAX_WAIT_MS', 90000);
}

/** How far back a lone video/photo looks for a draft it belongs to (RELAY_ATTACH_WINDOW_MIN). */
function relayAttachWindowMs() {
  return envMs('RELAY_ATTACH_WINDOW_MIN', 30) * 60 * 1000;
}

function relayNumbers() {
  return String(process.env.RELAY_NUMBERS || '')
    .split(/[,;\s]+/)
    .map(normaliseOpsNumber)
    .filter(Boolean);
}

function isRelaySender(from) {
  const n = normaliseOpsNumber(from);
  return Boolean(n) && relayNumbers().includes(n);
}

/**
 * A relay number that stands for a group (owner, 2026-11-19: the annonces
 * SIM was lost, so the owner forwards JOKER AGENCY's and Prince Immo Tout
 * Kin's posts from their own number until a new SIM is linked).
 * RELAY_SOURCES, read at call time: entries split by ";", fields by "|":
 * relay number | group JID | agent number | group name, e.g.
 *   447932673460|120363319857460518@g.us|243824276930|JOKER AGENCY
 * A relay may have several entries. A post is the group whose agent an
 * "Agent : …" line before it names; else the group whose name the post's own
 * text carries ("PRINCE IMMO TOUT KIN vous suggère…"); else the relay's FIRST
 * entry's group. It is published when that group
 * is in GROUP_CAPTURE_PUBLISH_GROUPS, the group is named in the moderator's
 * note, and it is filed under the "Agent : …" number, else the entry's agent.
 * Numbers written in the post's text do not decide who it is filed under
 * (they are often the agency's other, unverified phones), so a forward is
 * never left unattributed or filed under the relay's own account. The number
 * must also be in RELAY_NUMBERS: this only says what its bursts are.
 */
function relaySource(from, posterPhone = null, text = '') {
  const n = normaliseOpsNumber(from);
  if (!n) return null;
  const poster = normaliseOpsNumber(posterPhone);
  const own = ownNumbers();
  const entries = [];
  for (const entry of String(process.env.RELAY_SOURCES || '').split(';')) {
    const [relay, groupJid, agent, ...name] = entry.split('|').map((part) => part.trim());
    if (normaliseOpsNumber(relay) !== n) continue;
    const agentNumber = normaliseOpsNumber(agent);
    entries.push({
      groupJid: groupJid || null,
      groupName: name.join('|').trim() || null,
      agentNumber: agentNumber && !own.has(agentNumber) ? agentNumber : null,
    });
  }
  if (!entries.length) return null;
  const words = (value) => fold(value).replace(/[^a-z0-9]+/g, ' ').trim();
  const body = ` ${words(text)} `;
  return (poster && entries.find((e) => e.agentNumber === poster))
    || entries.find((e) => words(e.groupName).length >= 6 && body.includes(` ${words(e.groupName)} `))
    || entries[0];
}

/** Our own numbers, never taken for a poster's. */
function ownNumbers() {
  return new Set([
    ...relayNumbers(),
    opsNumber(),
    normaliseOpsNumber(process.env.BUSINESS_WHATSAPP_NUMBER || process.env.NEXT_PUBLIC_WHATSAPP_NUMBER),
    '243976321848',
    '243846962654',
  ].filter(Boolean));
}

function fold(text) {
  return String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/** A line staff type before a batch: "Agent : 0999 384 203". */
const AGENT_LINE = /^\s*(?:agent|contact|tel|tél|téléphone|telephone|numero|numéro|whatsapp)\s*[:\-–]?\s*(\+?[\d][\d\s.()-]{6,})\s*$/i;

/** DRC mobile numbers written in a post: +243 999 384 203, 0999384203, 243 81 234 5678. */
const PHONE_IN_TEXT = /(?:\+|00)?243[\s.-]?\(?0?\)?[\s.-]?[89]\d(?:[\s.-]?\d){7}|\b0[89]\d(?:[\s.-]?\d){7}\b/g;

function phonesIn(text) {
  const own = ownNumbers();
  const found = [];
  for (const match of String(text || '').matchAll(PHONE_IN_TEXT)) {
    const n = normaliseOpsNumber(match[0].replace(/\(0\)/, ''));
    if (n && /^243[89]\d{8}$/.test(n) && !own.has(n) && !found.includes(n)) found.push(n);
  }
  return found;
}

function textFingerprint(text) {
  const folded = fold(text).replace(/[^a-z0-9]+/g, '');
  if (folded.length < MIN_TEXT_FINGERPRINT) return null;
  return crypto.createHash('sha256').update(folded).digest('hex');
}

function photoFingerprint(image) {
  const bytes = image?.data ? Buffer.from(image.data, 'base64') : null;
  return bytes && bytes.length ? crypto.createHash('sha256').update(bytes).digest('hex') : null;
}

function findFingerprint(kind, hash) {
  if (!hash) return null;
  const row = db.db
    .prepare(`SELECT listing_id FROM listing_fingerprints
              WHERE kind = ? AND hash = ? AND datetime(created_at) >= datetime('now', ?)`)
    .get(kind, hash, `-${FINGERPRINT_DAYS} days`);
  return row ? row.listing_id : null;
}

function recordFingerprints(listingId, { textHash, photoHashes }) {
  const upsert = db.db.prepare(
    `INSERT INTO listing_fingerprints (kind, hash, listing_id, created_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(kind, hash) DO UPDATE SET listing_id = excluded.listing_id, created_at = excluded.created_at`,
  );
  db.db.transaction(() => {
    if (textHash) upsert.run('text', textHash, listingId);
    for (const hash of photoHashes) if (hash) upsert.run('photo', hash, listingId);
  })();
}

/**
 * Same post seen in the last 30 days. A post with real text is judged by its
 * text alone: a broker re-posting the same photos with a new price or a new
 * description is a new fact, not a copy. Only a post with no text to compare
 * (photos alone, or a caption too short to mean anything) falls back to its
 * photos — every one of them already seen.
 */
function duplicateOf({ textHash, photoHashes }) {
  if (textHash) return findFingerprint('text', textHash);
  const hashes = photoHashes.filter(Boolean);
  if (!hashes.length) return null;
  const owners = hashes.map((hash) => findFingerprint('photo', hash));
  return owners.every(Boolean) ? owners[0] : null;
}

/**
 * Cut a relayed burst into posts. Every message with text opens a post; a
 * photo belongs to the post it arrived in, and photos sent before any text
 * belong to the first post (a forwarded post with its photos first). A
 * message that is only "Agent : 0999…" opens nothing — it names the poster
 * of the posts that follow.
 *
 * @param {Array<{text?: string, media?: Array, wamid?: string}>} messages
 * @returns {{posts: Array<{text: string, refs: Array, wamids: string[], posterPhone: string|null}>}}
 */
function splitBurst(messages) {
  const posts = [];
  const leading = { refs: [], wamids: [] };
  let posterPhone = null;

  for (const m of messages || []) {
    const text = m.text ? String(m.text).trim() : '';
    const agentLine = text && text.split('\n').length === 1 ? text.match(AGENT_LINE) : null;
    if (agentLine) {
      posterPhone = normaliseOpsNumber(agentLine[1]) || posterPhone;
      continue;
    }
    if (text) {
      posts.push({ text, refs: [], wamids: [], posterPhone });
    }
    const target = posts.length ? posts[posts.length - 1] : leading;
    target.refs.push(...(m.media || []));
    if (m.wamid) target.wamids.push(m.wamid);
  }

  if (posts.length) {
    posts[0].refs.unshift(...leading.refs);
    posts[0].wamids.unshift(...leading.wamids);
  } else if (leading.refs.length) {
    posts.push({ text: '', refs: leading.refs, wamids: leading.wamids, posterPhone });
  }
  return { posts };
}

/**
 * The burst in the order the relay SENT it (WhatsApp's `timestamp`, seconds),
 * not the order the webhooks arrived: a forwarded video can reach us after the
 * next post's text, and splitBurst would give it to that post. Ties (same
 * second) and messages without a time keep their arrival order.
 */
function orderBySendTime(messages) {
  const list = [...(messages || [])];
  if (!list.length || !list.every((m) => Number.isFinite(m?.timestamp))) return list;
  return list.sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Does the burst's last post still wait for its media? True when the last
 * message with listing text (not an "Agent : …" line) has no photo or video,
 * and nothing after it brought one.
 */
function burstAwaitsMedia(messages) {
  const ordered = orderBySendTime(messages);
  let lastText = -1;
  ordered.forEach((m, i) => {
    const text = m?.text ? String(m.text).trim() : '';
    if (!text) return;
    if (text.split('\n').length === 1 && AGENT_LINE.test(text)) return;
    lastText = i;
  });
  if (lastText < 0) return false;
  return !ordered.slice(lastText).some((m) => (m.media || []).some(isVisualRef));
}

function isVisualRef(ref) {
  return !/pdf|audio|ogg|opus/i.test(ref?.mimeType || '');
}

function loadPhotos(photoPaths) {
  // eslint-disable-next-line global-require
  const { UPLOADS_ROOT } = require('./mediaStorage');
  const images = [];
  for (const webPath of photoPaths || []) {
    const rel = String(webPath).replace(/^\/uploads\//, '');
    const file = path.resolve(UPLOADS_ROOT, rel);
    if (!file.startsWith(path.resolve(UPLOADS_ROOT)) || !fs.existsSync(file)) continue;
    const ext = path.extname(file).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    images.push({ data: fs.readFileSync(file).toString('base64'), mimeType, path: webPath });
  }
  return images;
}

/**
 * Store one group post as a listing and send it to moderation.
 *
 * @returns {Promise<{outcome: 'stored'|'duplicate'|'not-a-listing'|'failed', listingId?: number,
 *   ids?: number[], published?: boolean, reason?: string}>}
 */
async function ingestPost(post, { via, relayFrom, groupName, groupJid, label, agentNumber = null }) {
  // eslint-disable-next-line global-require
  const { parseMessage } = require('./openai');
  // eslint-disable-next-line global-require
  const { inferListingLocation } = require('./locations');
  // eslint-disable-next-line global-require
  const { persistImages } = require('./mediaStorage');

  const text = String(post.text || '').trim();
  const images = post.images || [];
  const videos = post.videos || [];
  if (!text && !images.length && !videos.length) return { outcome: 'not-a-listing', reason: 'empty' };
  // Nothing for the model to read (it does not watch videos): not a listing.
  if (!text && !images.length) return { outcome: 'not-a-listing', reason: 'video-only' };

  const fingerprints = { textHash: textFingerprint(text), photoHashes: images.map(photoFingerprint) };
  const duplicate = duplicateOf(fingerprints);
  if (duplicate) {
    console.log(`[group-capture] ${label}: same post as listing #${duplicate} — not stored again`);
    return { outcome: 'duplicate', listingId: duplicate };
  }
  for (const wamid of post.wamids || []) {
    const already = db.findByWamid(wamid);
    if (already) return { outcome: 'duplicate', listingId: already.id };
  }

  // A relay that stands for a group (RELAY_SOURCES) files under its agent
  // unless an "Agent : …" line names the poster; the text's numbers are not read.
  const posterPhone = normaliseOpsNumber(post.posterPhone)
    || (agentNumber || phonesIn(text)[0])
    || null;
  const waId = posterPhone || normaliseOpsNumber(relayFrom) || 'group';

  if (!capturesPublish(groupJid)) {
    return ingestPricesOnly(post, {
      text, images, fingerprints, waId, posterPhone, via, relayFrom, groupName, groupJid, label,
    });
  }

  let parsed;
  try {
    parsed = await parseMessage(text || null, { senderPhone: posterPhone || undefined, images });
  } catch (err) {
    console.error(`[group-capture] ${label}: extraction failed: ${err.message}`);
    return { outcome: 'failed', reason: 'extraction' };
  }
  const extracted = parsed.extracted_data;

  // A group post is an offer by construction when it reads like one or comes
  // with its photos; only chatter ("Bonjour à tous") is let go.
  if (!extracted.is_listing && !standsAloneAsListing(text) && !((images.length || videos.length) && text)) {
    console.log(`[group-capture] ${label}: not a listing (intent ${extracted.intent}) — skipped`);
    return { outcome: 'not-a-listing', reason: extracted.intent || 'other' };
  }

  const located = inferListingLocation({
    commune: extracted.commune, quartier: extracted.quartier, reference: extracted.reference, city: extracted.city,
  });
  extracted.city = located.city;
  if (located.commune) extracted.commune = located.commune;
  if (located.quartier) extracted.quartier = located.quartier;
  if (located.locationTidied) {
    extracted.quartier = located.quartier;
    extracted.reference = located.reference;
  }
  if (located.communeInferredFrom) extracted.commune_inferred_from = located.communeInferredFrom;

  Object.assign(extracted, {
    is_listing: true,
    is_correction: false,
    is_confirmed: false,
    source: SOURCE,
    source_via: via,
    group_name: groupName || null,
    group_jid: groupJid || null,
    poster_phone: posterPhone,
    poster_name: post.posterName || null,
    relay_from: via === 'relay' ? normaliseOpsNumber(relayFrom) : null,
  });

  const primary = (post.wamids || [])[0] || `grp_${fingerprints.textHash || crypto.randomUUID()}`;
  let photos = images.filter((image) => image.path).map((image) => image.path);
  const fresh = images.filter((image) => !image.path);
  if (fresh.length) photos = photos.concat(persistImages(fresh, primary));

  const { id, duplicate: raced } = db.insertListing(extracted, waId, {
    wamid: primary,
    groupWamids: post.wamids || [],
    agentName: post.posterName || groupName || null,
    rawText: text,
    photos,
    videos,
  });
  if (raced) return { outcome: 'duplicate', listingId: id };
  recordFingerprints(id, fingerprints);

  if (!photos.length && !videos.length) {
    // The photo-or-video rule holds on every publish path: kept as a draft.
    console.log(`[group-capture] ${label}: listing #${id} stored without a photo or video — not sent to moderation`);
    return { outcome: 'stored', listingId: id, ids: [id], published: false };
  }
  const { ids } = db.expandAndPublishListing(id);
  console.log(`[group-capture] ${label}: listing #${id} sent to moderation (${via}${groupName ? `, ${groupName}` : ''})`);
  return { outcome: 'stored', listingId: id, ids, published: true };
}

/**
 * A post from a group we do not publish (owner, 2026-11-05 and 2026-11-11:
 * only GROUP_CAPTURE_PUBLISH_GROUPS become listings, the rest feed the price
 * guide). It used to get the full ~13k-token listing read (~2.6 ¢, 85% of the
 * OpenAI bill on 2026-11-11) for a row whose price was all anyone read. Now a
 * short price-only read (marketPaste.parseGroupPostPrices, no photos): one
 * draft row per priced advert in the post, with only the facts
 * marketSources/whatsappGroup reads. The rows stay drafts nobody confirms
 * (findLatestPendingListing and draftAutoSubmit skip group captures).
 */
async function ingestPricesOnly(post, {
  text, images, fingerprints, waId, posterPhone, via, relayFrom, groupName, groupJid, label,
}) {
  // eslint-disable-next-line global-require
  const { parseGroupPostPrices } = require('./marketPaste');
  if (!text) {
    console.log(`[group-capture] ${label}: photos without text — no price to read, not stored`);
    return { outcome: 'not-a-listing', reason: 'no-text' };
  }
  let adverts;
  try {
    ({ adverts } = await parseGroupPostPrices(text));
  } catch (err) {
    console.error(`[group-capture] ${label}: price read failed: ${err.message}`);
    return { outcome: 'failed', reason: 'extraction' };
  }
  const priced = adverts.filter((advert) => advert.price !== null);
  if (!priced.length) {
    console.log(`[group-capture] ${label}: no price in the post (${adverts.length} advert(s) read) — not stored`);
    return { outcome: 'not-a-listing', reason: adverts.length ? 'no-price' : 'other' };
  }

  const primary = (post.wamids || [])[0] || `grp_${fingerprints.textHash || crypto.randomUUID()}`;
  const ids = [];
  for (const [i, advert] of priced.entries()) {
    const row = priceOnlyListing(advert, {
      via, relayFrom, groupName, groupJid, posterPhone, posterName: post.posterName,
    });
    const { id, duplicate } = db.insertListing(row, waId, {
      wamid: i === 0 ? primary : `${primary}#${i + 1}`,
      groupWamids: i === 0 ? post.wamids || [] : [],
      agentName: post.posterName || groupName || null,
      rawText: text,
      // Photos the reader already wrote to disk stay on the first row; fresh
      // relay photos are not stored for a row nobody will publish.
      photos: i === 0 ? images.filter((image) => image.path).map((image) => image.path) : [],
      videos: [],
    });
    if (duplicate) {
      if (i === 0) return { outcome: 'duplicate', listingId: id };
      continue;
    }
    ids.push(id);
  }
  recordFingerprints(ids[0], fingerprints);
  console.log(`[group-capture] ${label}: ${ids.map((id) => `#${id}`).join(', ')} kept for market prices — price-only read, not published (group not in GROUP_CAPTURE_PUBLISH_GROUPS)`);
  return { outcome: 'stored', listingId: ids[0], ids, published: false, pricesOnly: true };
}

/** One price-only advert → the listing fields marketSources/whatsappGroup reads. Never a guess. */
function priceOnlyListing(advert, {
  via, relayFrom, groupName, groupJid, posterPhone, posterName,
}) {
  return {
    intent: 'listing',
    is_listing: true,
    is_correction: false,
    is_confirmed: false,
    price_only: true,
    transaction_type: advert.purpose === 'rent' ? 'location' : advert.purpose === 'sale' ? 'vente' : null,
    property_type: advert.property_kind,
    commune: advert.commune,
    quartier: advert.quartier,
    city: advert.commune ? 'Kinshasa' : null,
    price: advert.price,
    currency: advert.currency,
    price_period: advert.price_period,
    bedrooms: advert.beds,
    furnished: advert.furnished,
    source: SOURCE,
    source_via: via,
    group_name: groupName || null,
    group_jid: groupJid || null,
    poster_phone: posterPhone,
    poster_name: posterName || null,
    relay_from: via === 'relay' ? normaliseOpsNumber(relayFrom) : null,
  };
}

/**
 * The relay path: one burst forwarded by staff.
 *
 * @param {Object} input
 * @param {string} input.from            The relay number.
 * @param {Array}  input.messages        The burst's normalised messages.
 * @param {Function} input.download      (refs) => Promise<images> — the webhook's downloader.
 * @param {Function} [input.downloadVideos] (refs) => Promise<string[]> — stores videos, returns web paths.
 * @param {string} [input.replyToMessageId]
 * @param {Function} [input.send]        (to, text, opts) — defaults to chakra.
 */
async function handleRelayBurst({ from, messages, download, downloadVideos, replyToMessageId, send }) {
  // eslint-disable-next-line global-require
  const { isVideoMime } = require('./listingMedia');
  const ordered = orderBySendTime(messages);
  const { posts } = splitBurst(ordered);
  const label = `relay ${from}`;

  // Photos or a video with no text at all: they belong to a draft sent earlier
  // (2026-11-24 — they used to be dropped as "video-only" with no reply).
  if (posts.length === 1 && !posts[0].text && posts[0].refs.some(isVisualRef)) {
    return handleLoneMedia({
      from,
      post: posts[0],
      quoted: ordered.map((m) => m.contextWamid).filter(Boolean),
      download,
      downloadVideos,
      replyToMessageId,
      send,
      label,
    });
  }

  const results = [];
  for (const post of posts) {
    const imageRefs = post.refs.filter((ref) => isVisualRef(ref) && !isVideoMime(ref.mimeType));
    const videoRefs = post.refs.filter((ref) => isVideoMime(ref.mimeType));
    // eslint-disable-next-line no-await-in-loop
    const images = imageRefs.length ? await download(imageRefs) : [];
    // eslint-disable-next-line no-await-in-loop
    const videos = videoRefs.length && downloadVideos ? await downloadVideos(videoRefs) : [];
    const videoFailed = downloadVideos ? Math.max(0, videoRefs.length - videos.length) : 0;
    const source = relaySource(from, post.posterPhone, post.text);
    // eslint-disable-next-line no-await-in-loop
    const result = await ingestPost({ ...post, images, videos }, {
      via: 'relay',
      relayFrom: from,
      label: `${label}${source?.groupName ? ` (${source.groupName})` : ''}`,
      groupJid: source?.groupJid || null,
      groupName: source?.groupName || null,
      agentNumber: source?.agentNumber || null,
    });
    results.push(videoFailed ? { ...result, videoFailed } : result);
  }

  await sendRelayReply(from, relayReceipt(results), { replyToMessageId, send });
  return { handled: true, results };
}

async function sendRelayReply(to, text, { replyToMessageId, send, buttons } = {}) {
  if (!text) return;
  // eslint-disable-next-line global-require
  const chakra = require('./chakra');
  try {
    if (buttons?.length) await chakra.sendInteractiveButtons(to, text, buttons);
    else await (send || chakra.sendWhatsAppMessage)(to, text, { replyToMessageId });
  } catch (err) {
    console.error(`[group-capture] reply to relay ${to} failed: ${err.message}`);
  }
}

function jsonList(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * This relay's drafts still waiting for a photo or video: relayed group
 * captures (not price-only), never sent, with neither. `ids` narrows to those
 * listings (a quoted message) with no age limit; otherwise only the last
 * RELAY_ATTACH_WINDOW_MIN minutes count. Newest first.
 */
function openRelayDrafts(relay, { ids = null, now = Date.now() } = {}) {
  const n = normaliseOpsNumber(relay);
  if (!n) return [];
  const params = [n];
  let scope;
  if (ids) {
    const wanted = [...new Set(ids.map(Number).filter(Number.isInteger))];
    if (!wanted.length) return [];
    scope = `AND id IN (${wanted.map(() => '?').join(',')})`;
    params.push(...wanted);
  } else {
    scope = 'AND created_at >= ?';
    params.push(new Date(now - relayAttachWindowMs()).toISOString().replace('T', ' ').slice(0, 19));
  }
  return db.db.prepare(
    `SELECT id FROM listings
     WHERE status = 'pending_confirmation'
       AND json_valid(parsed_json)
       AND json_extract(parsed_json, '$.source') = '${SOURCE}'
       AND json_extract(parsed_json, '$.source_via') = 'relay'
       AND json_extract(parsed_json, '$.relay_from') = ?
       AND COALESCE(json_extract(parsed_json, '$.price_only'), 0) = 0
       AND json_array_length(COALESCE(NULLIF(photos, ''), '[]')) = 0
       AND json_array_length(COALESCE(NULLIF(videos, ''), '[]')) = 0
       ${scope}
     ORDER BY id DESC`,
  ).all(...params).map((row) => db.getListing(row.id)).filter(Boolean);
}

/**
 * Which listings a quoted message names: a listing's own text (its wamid), or
 * one of our replies to this relay (the "n° 1573" it carries).
 * Null when nothing was quoted or the quote is not ours to read.
 */
function quotedListingIds(relay, quoted) {
  const ids = new Set();
  for (const wamid of quoted || []) {
    const listing = db.findByWamid(wamid);
    if (listing) ids.add(listing.id);
    let sent = null;
    try {
      sent = db.db.prepare(
        "SELECT body FROM whatsapp_message_log WHERE wamid = ? AND direction = 'out' AND wa_id = ? ORDER BY id DESC LIMIT 1",
      ).get(String(wamid), normaliseOpsNumber(relay));
    } catch {
      sent = null;
    }
    for (const match of String(sent?.body || '').matchAll(/n° (\d+)/g)) ids.add(Number(match[1]));
  }
  return ids.size ? [...ids] : null;
}

function mediaWords(photos, videos) {
  const parts = [];
  if (videos.length) parts.push(videos.length > 1 ? `${videos.length} vidéos` : 'vidéo');
  if (photos.length) parts.push(photos.length > 1 ? `${photos.length} photos` : 'photo');
  return parts.join(' et ');
}

/**
 * Put held photos/videos on a draft and, when its group publishes, send it to
 * moderation. Re-checks the draft is still open (a tap can come late).
 * @returns {{attached: boolean, reply: string}}
 */
function attachToDraft(relay, listingId, { photos, videos, wamids }) {
  // eslint-disable-next-line global-require
  const listingCard = require('./listingCard');
  const [draft] = openRelayDrafts(relay, { ids: [listingId] });
  if (!draft) {
    return { attached: false, reply: `n° ${listingId} n'attend plus de photo ni de vidéo (déjà envoyée ou retirée) : rien n'a été ajouté.` };
  }
  db.applyListingCorrection(draft.id, null, null, wamids, photos, videos);
  const what = mediaWords(photos, videos);
  const line = `${listingCard.listingSummaryLine(draft)} (n° ${draft.id})`;
  if (!capturesPublish(draft.parsed_json?.group_jid)) {
    console.log(`[group-capture] relay ${relay}: ${what} added to listing #${draft.id} (group not published)`);
    return { attached: true, reply: `📎 ${capitalise(what)} ajoutée${photos.length + videos.length > 1 ? 's' : ''} à ${line}.` };
  }
  const { ids } = db.expandAndPublishListing(draft.id);
  console.log(`[group-capture] relay ${relay}: ${what} added to listing #${draft.id} — sent to moderation (${ids.map((id) => `#${id}`).join(', ')})`);
  return {
    attached: true,
    reply: `✅ ${capitalise(what)} ajoutée${photos.length + videos.length > 1 ? 's' : ''} à ${line} — envoyée en modération${draft.parsed_json?.group_name ? ` · ${draft.parsed_json.group_name}` : ''}.`,
  };
}

function capitalise(text) {
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : text;
}

const RELAY_BUTTON = /^relay_att:(\d+):(\d+)$/;

function buttonTitle(row) {
  const price = Number(row.price) > 0 ? ` · ${Math.round(Number(row.price))}${row.currency === 'CDF' ? ' FC' : '$'}` : '';
  const title = `n° ${row.id}${price}`;
  return [...title].length <= 20 ? title : `n° ${row.id}`;
}

/**
 * A relay's photos or video with no text (2026-11-24). Where they go:
 *  - the message they quote ("Répondre" on the listing's text or on our
 *    "brouillon n° …" reply), when that names an open draft;
 *  - else this relay's only draft from the last RELAY_ATTACH_WINDOW_MIN minutes;
 *  - several drafts: held, and the relay picks one with a button (never a guess);
 *  - none: the relay is told to send them with the text.
 */
async function handleLoneMedia({ from, post, quoted, download, downloadVideos, replyToMessageId, send, label }) {
  // eslint-disable-next-line global-require
  const listingCard = require('./listingCard');
  // eslint-disable-next-line global-require
  const { isVideoMime } = require('./listingMedia');
  // eslint-disable-next-line global-require
  const { persistImages } = require('./mediaStorage');
  const relay = normaliseOpsNumber(from);
  const wamids = post.wamids || [];

  for (const wamid of wamids) {
    if (db.findByWamid(wamid)) {
      console.log(`[group-capture] ${label}: ${wamid} already on a listing — skipped`);
      return { handled: true, results: [{ outcome: 'duplicate' }] };
    }
  }

  const quotedIds = quotedListingIds(relay, quoted);
  const candidates = quotedIds ? openRelayDrafts(relay, { ids: quotedIds }) : openRelayDrafts(relay);
  const videoRefs = post.refs.filter((ref) => isVideoMime(ref.mimeType));
  const imageRefs = post.refs.filter((ref) => isVisualRef(ref) && !isVideoMime(ref.mimeType));
  const noun = videoRefs.length ? (videoRefs.length > 1 ? 'Vidéos reçues' : 'Vidéo reçue')
    : (imageRefs.length > 1 ? 'Photos reçues' : 'Photo reçue');

  if (!candidates.length) {
    const why = quotedIds
      ? `${noun}, mais ${quotedIds.map((id) => `n° ${id}`).join(', ')} n'attend plus de photo ni de vidéo`
      : `${noun} sans texte, et aucune annonce n'attend de photo ni de vidéo`;
    console.log(`[group-capture] ${label}: lone media, no open draft${quotedIds ? ` among quoted ${quotedIds.join(',')}` : ''} — not stored`);
    await sendRelayReply(from, `${why} : transférez le texte de l'annonce avec.`, { replyToMessageId, send });
    return { handled: true, results: [{ outcome: 'not-a-listing', reason: 'no-open-draft' }] };
  }

  const images = imageRefs.length ? await download(imageRefs) : [];
  const videos = videoRefs.length && downloadVideos ? await downloadVideos(videoRefs) : [];
  const primary = wamids[0] || `relay_${crypto.randomUUID()}`;
  let photos = images.filter((image) => image.path).map((image) => image.path);
  const fresh = images.filter((image) => !image.path);
  if (fresh.length) photos = photos.concat(persistImages(fresh, primary));
  const videoPaths = [...videos];

  if (!photos.length && !videoPaths.length) {
    console.log(`[group-capture] ${label}: lone media could not be downloaded`);
    await sendRelayReply(from, videoRefs.length
      ? '⚠️ Vidéo non téléchargée (trop lourde ? 64 Mo maximum) : renvoyez-la plus courte, en réponse au texte de son annonce.'
      : '⚠️ Photo non téléchargée : renvoyez-la en réponse au texte de son annonce.', { replyToMessageId, send });
    return { handled: true, results: [{ outcome: 'failed', reason: 'download' }] };
  }
  const media = { photos, videos: videoPaths, wamids };

  if (candidates.length === 1) {
    const { reply } = attachToDraft(relay, candidates[0].id, media);
    await sendRelayReply(from, reply, { replyToMessageId, send });
    return { handled: true, results: [{ outcome: 'attached', listingId: candidates[0].id }] };
  }

  const { lastInsertRowid: holdId } = db.db.prepare(
    'INSERT INTO relay_held_media (relay, photos, videos, wamids) VALUES (?, ?, ?, ?)',
  ).run(relay, JSON.stringify(photos), JSON.stringify(videoPaths), JSON.stringify(wamids));
  const shown = candidates.slice(0, 3);
  const body = [
    `${noun} — pour quelle annonce ?`,
    ...shown.map((row) => `• n° ${row.id} — ${listingCard.listingSummaryLine(row)}`),
    candidates.length > shown.length
      ? 'Une autre annonce ? Renvoyez le média en réponse à son texte.'
      : null,
  ].filter(Boolean).join('\n');
  console.log(`[group-capture] ${label}: lone media held (#${holdId}) — ${candidates.length} open drafts, relay asked`);
  await sendRelayReply(from, body, {
    buttons: shown.map((row) => ({ id: `relay_att:${holdId}:${row.id}`, title: buttonTitle(row) })),
  });
  return { handled: true, results: [{ outcome: 'held', holdId: Number(holdId) }] };
}

/** The relay's pick among its drafts (`relay_att:<hold>:<listing>`). Other ids: not handled. */
async function handleRelayButton({ from, replyId, replyToMessageId, send }) {
  const match = RELAY_BUTTON.exec(String(replyId || ''));
  if (!match) return { handled: false };
  const relay = normaliseOpsNumber(from);
  const hold = db.db.prepare('SELECT * FROM relay_held_media WHERE id = ?').get(Number(match[1]));
  if (!hold || hold.relay !== relay) {
    console.warn(`[group-capture] ${from} tapped ${replyId}: not their held media — ignored`);
    return { handled: true };
  }
  if (hold.listing_id) {
    await sendRelayReply(from, `Déjà ajoutée à n° ${hold.listing_id}.`, { replyToMessageId, send });
    return { handled: true };
  }
  const listingId = Number(match[2]);
  const { attached, reply } = attachToDraft(relay, listingId, {
    photos: jsonList(hold.photos), videos: jsonList(hold.videos), wamids: jsonList(hold.wamids),
  });
  if (attached) db.db.prepare('UPDATE relay_held_media SET listing_id = ? WHERE id = ?').run(listingId, hold.id);
  await sendRelayReply(from, reply, { replyToMessageId, send });
  return { handled: true };
}

/** The reader path: one post read in a group by group-reader/. Sends nothing. */
async function handleReaderPost({ groupJid, groupName, posterPhone, posterName, text, photos, wamids }) {
  db.touchEngineMarker('group_reader_ingest');
  const images = loadPhotos(photos);
  const result = await ingestPost(
    { text, images, wamids: (wamids || []).map(String), posterPhone, posterName },
    { via: 'reader', groupName, groupJid, label: `reader ${groupName || groupJid || ''}`.trim() },
  );
  return result;
}

function relayReceipt(results) {
  // eslint-disable-next-line global-require
  const listingCard = require('./listingCard');
  const sent = [];
  const drafts = [];
  const kept = [];
  const duplicates = [];
  let failed = 0;
  const videoLost = [];
  for (const r of results) {
    if (r.videoFailed && r.listingId) videoLost.push(r.listingId);
    if (r.outcome === 'stored') {
      const rows = (r.ids || [r.listingId]).map((id) => db.getListing(id)).filter(Boolean);
      (r.pricesOnly ? kept : r.published ? sent : drafts).push(...rows);
    } else if (r.outcome === 'duplicate') {
      duplicates.push(r.listingId);
    } else if (r.outcome === 'failed') {
      failed += 1;
    }
  }
  if (!sent.length && !drafts.length && !kept.length && !duplicates.length && !failed && !videoLost.length) return null;
  const lines = [];
  if (kept.length) {
    const s = kept.length > 1 ? 's' : '';
    lines.push(`📊 *${kept.length} annonce${s} enregistrée${s} pour les prix du marché* (non publiée${s})`);
    kept.forEach((row, i) => lines.push(`${i + 1}. ${listingCard.listingSummaryLine(row)} (n° ${row.id})`));
  }
  if (sent.length) {
    lines.push(`✅ *${sent.length} annonce${sent.length > 1 ? 's' : ''} envoyée${sent.length > 1 ? 's' : ''} en modération*`);
    sent.forEach((row, i) => lines.push(`${i + 1}. ${listingCard.listingSummaryLine(row)} (n° ${row.id})${row.parsed_json?.group_name ? ` · ${row.parsed_json.group_name}` : ''}`));
  }
  if (drafts.length) {
    lines.push(`📷 Sans photo ni vidéo, gardée${drafts.length > 1 ? 's' : ''} en brouillon : ${drafts.map((row) => `n° ${row.id}`).join(', ')} — envoyez ses photos ou sa vidéo${drafts.length > 1 ? ' en réponse au texte de son annonce' : ''}.`);
  }
  if (videoLost.length) {
    lines.push(`⚠️ Vidéo non téléchargée (trop lourde ? 64 Mo maximum) : ${[...new Set(videoLost)].map((id) => `n° ${id}`).join(', ')} — renvoyez-la plus courte.`);
  }
  if (duplicates.length) {
    lines.push(`↩️ Déjà reçue${duplicates.length > 1 ? 's' : ''} : ${[...new Set(duplicates)].map((id) => `n° ${id}`).join(', ')}`);
  }
  if (failed) lines.push(`⚠️ ${failed} annonce${failed > 1 ? 's' : ''} non lue${failed > 1 ? 's' : ''} — renvoyez-la${failed > 1 ? 's' : ''} dans quelques minutes.`);
  return lines.join('\n');
}

function formatPhone(digits) {
  return digits ? `+${String(digits).replace(/^(\d{3})(\d{3})(\d{3})(\d+)$/, '$1 $2 $3 $4')}` : null;
}

/** The moderator's context, written once at the first Postgres sync (db.publishListing). */
function sourceNoteBody(row) {
  const p = row?.parsed_json || {};
  const lines = [
    p.group_name ? `Capturée dans le groupe WhatsApp « ${p.group_name} ».` : 'Capturée dans un groupe WhatsApp.',
    p.poster_phone
      ? `Publiée par ${p.poster_name ? `${p.poster_name}, ` : ''}${formatPhone(p.poster_phone)}.`
      : `Numéro de l'auteur inconnu${p.poster_name ? ` (${p.poster_name})` : ''} : transfert sans numéro.`,
    p.source_via === 'reader' ? 'Lue automatiquement par le lecteur de groupes.' : `Transmise par le relais ${formatPhone(p.relay_from) || ''}.`.trim(),
    "Avant de valider : si l'agent a un compte, l'attribuer depuis cette page. Son numéro n'est pas vérifié et n'apparaît pas sur l'annonce.",
  ];
  return lines.join('\n');
}

async function addSourceNote(row, remotePropertyId, { pool = null } = {}) {
  if (row?.parsed_json?.source !== SOURCE || !remotePropertyId) return false;
  // eslint-disable-next-line global-require
  const postgres = require('./postgres');
  if (!pool && !postgres.isConfigured()) return false;
  try {
    await (pool || postgres.getPool()).query(
      `INSERT INTO console_admin_notes (entity_type, entity_id, admin_user_id, actor_label, body)
       VALUES ('listing', $1, NULL, 'Capture groupe WhatsApp', $2)`,
      [String(remotePropertyId), sourceNoteBody(row)],
    );
    return true;
  } catch (err) {
    console.warn(`[group-capture] source note for property #${remotePropertyId} not written: ${err.message}`);
    return false;
  }
}

function isGroupCapture(row) {
  return row?.parsed_json?.source === SOURCE;
}

module.exports = {
  SOURCE,
  relayTextWaitMs,
  relayMaxWaitMs,
  orderBySendTime,
  burstAwaitsMedia,
  openRelayDrafts,
  handleRelayButton,
  capturesPublish,
  isRelaySender,
  relayNumbers,
  relaySource,
  ownNumbers,
  splitBurst,
  phonesIn,
  textFingerprint,
  handleRelayBurst,
  handleReaderPost,
  ingestPost,
  relayReceipt,
  sourceNoteBody,
  addSourceNote,
  isGroupCapture,
};
