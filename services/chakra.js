/**
 * services/chakra.js
 *
 * Outbound messages via Chakra Chat (ChakraHQ).
 *
 * Chakra is a thin pass-through over Meta's WhatsApp Cloud API: the URL is
 * Chakra's, the request body is Meta's standard messages payload. That means the
 * session-window rules still apply — a free-form text message only reaches the
 * agent inside the 24h customer-service window; outside it you need an approved
 * template (`sendTemplate` below).
 *
 * Endpoint shape (from Chakra's API docs):
 *   POST {CHAKRA_API_BASE}/v1/ext/plugin/whatsapp/{pluginId}/api/{apiVersion}/{phoneNumberId}/messages
 *   Authorization: Bearer <access token>
 */

const axios = require('axios');

/** services/demoAccounts.js, loaded lazily (it loads postgres.js). */
let demoModule = null;
function demo() {
  // eslint-disable-next-line global-require
  if (!demoModule) demoModule = require('./demoAccounts');
  return demoModule;
}

/** services/messageLog.js, loaded lazily (it loads db.js). Its calls never throw. */
let messageLogModule = null;
function messageLog() {
  // eslint-disable-next-line global-require
  if (!messageLogModule) messageLogModule = require('./messageLog');
  return messageLogModule;
}

const API_BASE = process.env.CHAKRA_API_BASE || 'https://api.chakrahq.com';
const API_VERSION = process.env.CHAKRA_WHATSAPP_API_VERSION || 'v21.0';

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is missing — set it in .env`);
  }
  return value;
}

/** Full messages URL for our plugin + phone number. */
function messagesUrl() {
  const pluginId = requireEnv('CHAKRA_PLUGIN_ID');
  const phoneNumberId = requireEnv('CHAKRA_PHONE_NUMBER_ID');
  return `${API_BASE}/v1/ext/plugin/whatsapp/${pluginId}/api/${API_VERSION}/${phoneNumberId}/messages`;
}

function authHeaders() {
  return {
    Authorization: `Bearer ${requireEnv('CHAKRA_ACCESS_TOKEN')}`,
    'Content-Type': 'application/json',
  };
}

/**
 * Where a TEMPLATE goes out from when it is not this engine's own number.
 *
 * Lukka Place has two WhatsApp business numbers (2026-10-12): the intake
 * number agents send listings to (CHAKRA_PHONE_NUMBER_ID — everything else in
 * this file), and a notifications number whose account holds the approved
 * viewing-request template. A template can only be sent by a number of the
 * account that owns it, so that one message needs its own sender.
 *
 *   { phoneNumberId, accessToken }  Meta's Cloud API directly
 *   { phoneNumberId, pluginId? }    the same number connected through Chakra
 *                                   (our token; our plugin unless one is given)
 *
 * Only sendTemplate takes it. Replies to a message sent this way arrive on
 * THAT number, not on this engine's webhook — which is why it is used for a
 * template whose only action is a link button.
 */
function senderTarget(sender) {
  const phoneNumberId = String(sender?.phoneNumberId || '').trim();
  if (!/^\d{6,24}$/.test(phoneNumberId)) throw new Error('sender.phoneNumberId must be the numeric phone number ID');
  if (sender.accessToken) {
    return {
      url: `https://graph.facebook.com/${API_VERSION}/${phoneNumberId}/messages`,
      headers: { Authorization: `Bearer ${sender.accessToken}`, 'Content-Type': 'application/json' },
    };
  }
  const pluginId = sender.pluginId || requireEnv('CHAKRA_PLUGIN_ID');
  return {
    url: `${API_BASE}/v1/ext/plugin/whatsapp/${pluginId}/api/${API_VERSION}/${phoneNumberId}/messages`,
    headers: authHeaders(),
  };
}

/**
 * A request made with `responseType: 'arraybuffer'` (the media downloads)
 * gets its error body back as raw bytes too, not parsed JSON — decode it back
 * to text/JSON so the error message is readable instead of a dumped byte array.
 */
function decodeErrorData(data) {
  if (!Buffer.isBuffer(data) && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
    return data;
  }
  try {
    const text = Buffer.from(data).toString('utf8');
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch {
    return data;
  }
}

/**
 * Chakra forwards Meta's error envelope, and axios's default message ("Request
 * failed with status code 400") hides it — surface the real reason instead.
 */
/**
 * Text Chakra can store. Chakra writes every message to its own Postgres,
 * which refuses a NUL character ("Unexpected error from database adapter:
 * unsupported Unicode escape sequence") — seen 2026-10-20 on a model-written
 * reply: the 400 left an agent with no answer at all. Control characters other
 * than tab/newline and unpaired surrogate halves go too; nothing visible does.
 */
/**
 * The picture for a template approved with an IMAGE header, when the caller
 * did not pass one. `TEMPLATES_WITH_IMAGE` (comma-separated names, read at
 * call time) lists them; Meta answers #132012 to a send without the header.
 * Every agent and desk template approved on 2026-11-03 carries one, and
 * listing them here covers every caller at once. The viewing templates keep
 * passing their own image (VIEWING_TEMPLATES_WITH_IMAGE).
 */
function defaultHeaderImage(templateName) {
  const names = String(process.env.TEMPLATES_WITH_IMAGE || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  if (!names.includes(templateName)) return undefined;
  return process.env.TEMPLATE_HEADER_IMAGE || process.env.VIEWING_REQUEST_TEMPLATE_IMAGE || undefined;
}

function safeText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

function rethrowChakraError(err, action) {
  const data = decodeErrorData(err.response?.data);
  const graphError = data?.error;
  const status = err.response?.status;

  if (graphError) {
    const detail = graphError.error_user_msg || graphError.message;
    throw new Error(`Chakra ${action} failed (${status} / code ${graphError.code}): ${detail}`);
  }
  if (data) {
    const detail = typeof data === 'string' ? data : JSON.stringify(data).slice(0, 300);
    throw new Error(`Chakra ${action} failed (${status}): ${detail}`);
  }
  throw new Error(`Chakra ${action} failed: ${err.message}`);
}

/**
 * Send a plain text WhatsApp message.
 *
 * @param {string} toPhone      Recipient in E.164 without '+' (e.g. 243810000000).
 * @param {string} messageText  Body text (WhatsApp caps at 4096 chars).
 * @param {Object} [options]
 * @param {boolean} [options.previewUrl=false]  Render a link preview.
 * @param {string}  [options.replyToMessageId]  Quote the agent's message.
 * @returns {Promise<Object>} Chakra/Meta response body.
 */
async function sendWhatsAppMessage(toPhone, messageText, { previewUrl = false, replyToMessageId, _demoForward = false } = {}) {
  if (!toPhone) {
    throw new Error('sendWhatsAppMessage requires toPhone');
  }
  if (!messageText || !String(messageText).trim()) {
    throw new Error('sendWhatsAppMessage requires non-empty messageText');
  }

  // Leading '+' is valid E.164 but not accepted here.
  const to = String(toPhone).replace(/^\+/, '');

  // Demo accounts (services/demoAccounts.js): a demo number never reaches
  // Meta, and nothing reaches a real number during a demo action.
  if (!_demoForward) {
    const stand = await demo().interceptSend(to, { kind: 'text', text: String(messageText) });
    if (stand) return stand;
  }

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'text',
    text: { preview_url: previewUrl, body: safeText(messageText) },
  };

  if (replyToMessageId) {
    payload.context = { message_id: replyToMessageId };
  }

  try {
    const { data } = await axios.post(messagesUrl(), payload, {
      headers: authHeaders(),
      timeout: 15000,
    });
    messageLog().recordOutboundText(to, messageText, data);
    return data;
  } catch (err) {
    return rethrowChakraError(err, `sendWhatsAppMessage to ${to}`);
  }
}

/**
 * Is a template name actually configured?
 *
 * The distinction this draws is worth the function. Until 2026-09 two template
 * names defaulted to strings Meta has never heard of ('agent_auth_otp',
 * 'agent_lead_match'), so every send paid a guaranteed-failing round trip and
 * then fell back — seven of them per lead dispatch. Worse, the failure was
 * indistinguishable in the logs from a template that IS approved but failed to
 * deliver, because #132001 only ever surfaces as a thrown Error string.
 *
 * Callers use this to skip straight to their fallback and stay quiet about it:
 * "no template configured" is an expected state during launch, not an error.
 *
 * @param {string|null|undefined} name
 * @returns {boolean}
 */
function templateConfigured(name) {
  return Boolean(name && String(name).trim());
}

/**
 * Send a pre-approved template — the only way to re-open a conversation after
 * the 24h session window has closed.
 *
 * @param {string} toPhone
 * @param {string} templateName  Name as approved in the WhatsApp Manager.
 * @param {Object} [options]
 * @param {string}   [options.languageCode='fr']
 * @param {string[]} [options.bodyParams=[]]  Ordered {{1}}, {{2}} values.
 * @param {string}   [options.otpCode]  AUTHENTICATION templates only — see below.
 * @param {string}   [options.headerImage]  https URL of the picture for a
 *        template whose HEADER is an image (see below).
 * @param {string|number} [options.urlButton]  The variable part of a DYNAMIC
 *        URL button (first button of the template) — see below.
 * @param {{phoneNumberId: string, accessToken?: string, pluginId?: string}} [options.sender]
 *        Send from another business number — see senderTarget.
 * @param {Array<{id: string}>} [options.buttons]  Quick-reply payloads, in the
 *        order the template declares its buttons. See the note below on why
 *        only the id travels.
 */
async function sendTemplate(
  toPhone,
  templateName,
  { languageCode = 'fr', bodyParams = [], otpCode, buttons, headerImage, sender, urlButton, _demoForward = false } = {},
) {
  const to = String(toPhone).replace(/^\+/, '');
  if (!_demoForward) {
    const stand = await demo().interceptSend(to, {
      kind: 'template',
      templateName,
      bodyParams,
      buttons,
      urlButton,
      options: { languageCode, bodyParams, otpCode, buttons, headerImage, sender, urlButton },
    });
    if (stand) return stand;
  }
  if (headerImage === undefined) headerImage = defaultHeaderImage(templateName);

  const template = { name: templateName, language: { code: languageCode } };
  if (bodyParams.length) {
    template.components = [
      {
        type: 'body',
        parameters: bodyParams.map((text) => ({ type: 'text', text: safeText(text) })),
      },
    ];
  }

  // IMAGE HEADER — the branded picture on top of the bubble (what a Yango or
  // bank notification shows). A template approved with an image header must
  // be SENT with one: the link is a per-send parameter, not part of the
  // approved text, and Meta rejects the send without it. Equally, sending a
  // header to a template that declares none is an error — so this is only
  // added when the caller says the template has one. https only: Meta fetches
  // the file itself.
  if (headerImage !== undefined && headerImage !== null) {
    if (!/^https:\/\/\S+$/i.test(String(headerImage))) {
      throw new Error('sendTemplate headerImage must be an https URL');
    }
    template.components = template.components || [];
    template.components.unshift({
      type: 'header',
      parameters: [{ type: 'image', image: { link: String(headerImage) } }],
    });
  }

  // Meta's AUTHENTICATION-category templates (the only category allowed to
  // carry a one-time code) are rejected without their copy-code button
  // component alongside the body — the code has to be supplied twice, once
  // for the message text and once for the button that copies it. Passing
  // `otpCode` adds that component. Omit it for a plain UTILITY/MARKETING
  // template, where sending a button component the template doesn't declare
  // is itself an error.
  if (otpCode) {
    template.components = template.components || [];
    template.components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: String(otpCode) }],
    });
  }

  // QUICK-REPLY BUTTONS ON A TEMPLATE
  //
  // sendInteractiveButtons below is a SESSION message type: Meta will not
  // deliver it outside the 24h window, so the agent feedback loop it powers
  // silently stops working for anyone who has not messaged us recently. A
  // template is the only way to put tappable buttons in front of a cold
  // contact — hence this path.
  //
  // Only the PAYLOAD travels. Button labels are fixed in the approved
  // template and cannot be overridden per-send, which is the opposite of the
  // interactive payload where we supply both. `index` must match the order
  // the template declares its buttons in; a mismatch is a 400, not a
  // silently mislabelled button.
  //
  // The payload comes back on the inbound webhook as
  // `interactive.button_reply.id` — the exact same field the interactive path
  // produces — so parseViewingButtonId and friends need no change.
  if (buttons !== undefined) {
    if (otpCode) {
      // An AUTHENTICATION template's copy-code button already claims index 0.
      throw new Error('sendTemplate cannot combine otpCode with quick-reply buttons');
    }
    if (!Array.isArray(buttons) || buttons.length === 0 || buttons.length > 3) {
      throw new Error('sendTemplate requires 1-3 quick-reply buttons when buttons is given');
    }
    template.components = template.components || [];
    // A template that also carries a link button declares it FIRST (Meta
    // keeps a template's buttons grouped by kind), so its quick replies
    // start at index 1 — agent_status_requests' "Mettre à jour" + "Rien n'a
    // changé" (services/agentStatusCheck.js).
    const offset = urlButton !== undefined && urlButton !== null ? 1 : 0;
    buttons.forEach((button, position) => {
      const index = position + offset;
      const payload = button?.id;
      if (!payload || !String(payload).trim()) {
        throw new Error('each quick-reply button needs an id (the payload)');
      }
      // Tighter than the 256 the interactive reply id allows: Meta caps a
      // template quick-reply payload at 128. Ours are ~20 chars
      // ("viewing_accept:47"), so this only ever catches a mistake.
      if (String(payload).length > 128) {
        throw new Error(`quick-reply payload '${payload}' is over WhatsApp's 128-character limit`);
      }
      template.components.push({
        type: 'button',
        sub_type: 'quick_reply',
        index: String(index),
        parameters: [{ type: 'payload', payload: String(payload) }],
      });
    });
  }

  // DYNAMIC URL BUTTON — a template whose link button was approved as
  // "https://…/visites/{{1}}" must be sent with that one value; a template
  // whose button is a fixed link (or that has none) must be sent WITHOUT this
  // component, or Meta refuses the send. So it is only added when the caller
  // says the template has one. Always the template's first button.
  if (urlButton !== undefined && urlButton !== null) {
    const value = String(urlButton).trim();
    if (otpCode) throw new Error('sendTemplate cannot combine otpCode with urlButton');
    if (!value || /\s/.test(value)) throw new Error('sendTemplate urlButton must be a non-empty value without spaces');
    template.components = template.components || [];
    template.components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: value }],
    });
  }

  const target = sender ? senderTarget(sender) : { url: messagesUrl(), headers: authHeaders() };
  try {
    const { data } = await axios.post(
      target.url,
      { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template },
      { headers: target.headers, timeout: 15000 },
    );
    messageLog().recordOutboundTemplate(to, templateName, { bodyParams, buttons, urlButton, sender }, data);
    return data;
  } catch (err) {
    return rethrowChakraError(err, `sendTemplate '${templateName}' to ${to}`);
  }
}

/**
 * Send a text message carrying up to three tappable reply buttons.
 *
 * Meta's `interactive` / `button` payload, passed straight through Chakra the
 * same way the plain text payload above is. The caller gets back whatever the
 * API returned; a failure throws, so a caller that has a text fallback can
 * catch and degrade (services/viewingNotifications.js does exactly that —
 * whether THIS account's Chakra plan forwards interactive payloads at all is
 * not something this repo can assert, so nothing depends on it working).
 *
 * Meta's own limits, enforced here rather than discovered as a 400:
 *   - at most 3 buttons
 *   - button title <= 20 characters (emoji count)
 *   - button id <= 256 characters
 *   - body <= 1024 characters
 * The id is what comes back on the inbound webhook as
 * `interactive.button_reply.id`, so it is the only part that carries meaning.
 *
 * @param {string} toPhone
 * @param {string} bodyText
 * @param {Array<{id: string, title: string}>} buttons
 */
async function sendInteractiveButtons(toPhone, bodyText, buttons = []) {
  if (!toPhone) {
    throw new Error('sendInteractiveButtons requires toPhone');
  }
  if (!bodyText || !String(bodyText).trim()) {
    throw new Error('sendInteractiveButtons requires non-empty bodyText');
  }
  if (!Array.isArray(buttons) || buttons.length === 0 || buttons.length > 3) {
    throw new Error('sendInteractiveButtons requires 1-3 buttons');
  }
  for (const button of buttons) {
    if (!button?.id || !button?.title) {
      throw new Error('each button needs an id and a title');
    }
    if ([...String(button.title)].length > 20) {
      throw new Error(`button title '${button.title}' is over WhatsApp's 20-character limit`);
    }
    if (String(button.id).length > 256) {
      throw new Error(`button id '${button.id}' is over WhatsApp's 256-character limit`);
    }
  }
  if (String(bodyText).length > 1024) {
    throw new Error("interactive body is over WhatsApp's 1024-character limit");
  }

  const to = String(toPhone).replace(/^\+/, '');
  const stand = await demo().interceptSend(to, { kind: 'interactive', text: String(bodyText), buttons });
  if (stand) return stand;

  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: safeText(bodyText) },
      action: {
        buttons: buttons.map((button) => ({
          type: 'reply',
          reply: { id: String(button.id), title: String(button.title) },
        })),
      },
    },
  };

  try {
    const { data } = await axios.post(messagesUrl(), payload, {
      headers: authHeaders(),
      timeout: 15000,
    });
    messageLog().recordOutboundInteractive(to, bodyText, buttons, data);
    return data;
  } catch (err) {
    return rethrowChakraError(err, `sendInteractiveButtons to ${to}`);
  }
}

/**
 * Show the blue read receipt so the agent sees the engine picked their message
 * up while extraction is still running.
 */
async function markAsRead(messageId) {
  try {
    const { data } = await axios.post(
      messagesUrl(),
      { messaging_product: 'whatsapp', status: 'read', message_id: messageId },
      { headers: authHeaders(), timeout: 15000 },
    );
    return data;
  } catch (err) {
    return rethrowChakraError(err, `markAsRead ${messageId}`);
  }
}

// ---------------------------------------------------------------------------
// Inbound media
// ---------------------------------------------------------------------------

/**
 * Media endpoints — Chakra's own "Media APIs" (apidocs.chakrahq.com), not Meta's
 * pass-through shape the messages endpoint uses. Both are single-hop: they
 * stream the bytes back directly rather than returning a signed URL to fetch in
 * a second request.
 *
 *   GET /v2/whatsapp/{apiVersion}/media/{mediaId}/show
 *     — download by the WhatsApp media id (`image.id` in the webhook payload).
 *
 *   GET /v2/whatsapp/{apiVersion}/media/whatsapp_business/attachments?mid={mid}
 *     — download by the `mid` query param embedded in the signed
 *       lookaside.fbsbx.com URL the webhook payload also carries (`image.url`).
 *       This is Chakra's own proxy for that Meta CDN link, authenticated with
 *       the *Chakra* token — hitting lookaside.fbsbx.com directly instead
 *       fails with 401, since it expects a Meta token we don't have.
 *
 * An override remains available (CHAKRA_MEDIA_URL_TEMPLATE, {mediaId} only) in
 * case a given Chakra account is on a different API shape.
 */
const MEDIA_API_BASE = `${API_BASE}/v2/whatsapp/${API_VERSION}/media`;

/** Refuse absurdly large downloads rather than buffering them into memory. */
const MAX_MEDIA_BYTES = Number.parseInt(process.env.CHAKRA_MAX_MEDIA_BYTES, 10) || 20 * 1024 * 1024;

function mediaUrl(mediaId) {
  const template = process.env.CHAKRA_MEDIA_URL_TEMPLATE;
  if (template) {
    return template
      .replace('{base}', API_BASE)
      .replace('{pluginId}', process.env.CHAKRA_PLUGIN_ID || '')
      .replace('{apiVersion}', API_VERSION)
      .replace('{phoneNumberId}', process.env.CHAKRA_PHONE_NUMBER_ID || '')
      .replace('{mediaId}', String(mediaId));
  }
  return `${MEDIA_API_BASE}/${encodeURIComponent(mediaId)}/show`;
}

function mediaAttachmentUrl(mid) {
  return `${MEDIA_API_BASE}/whatsapp_business/attachments?mid=${encodeURIComponent(mid)}`;
}

/** Pull the `mid` query param out of a lookaside.fbsbx.com attachment URL. */
function extractMid(url) {
  try {
    return new URL(String(url)).searchParams.get('mid');
  } catch {
    return null;
  }
}

/**
 * Identify an image from its magic bytes.
 *
 * Only used when the provider omits `mime_type`: labelling a PNG as JPEG in the
 * data URI is the kind of mismatch that makes the vision call fail for reasons
 * that look nothing like the actual cause.
 */
function sniffMimeType(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 8 && buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    return 'image/png';
  }
  if (buffer.length >= 6 && buffer.toString('ascii', 0, 6).match(/^GIF8[79]a$/)) {
    return 'image/gif';
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

/**
 * Turn downloaded bytes into the shape openai.parseMessage({ images }) wants.
 * Sniffing wins over the declared type: a mismatch between the two is exactly
 * what makes a vision call fail for reasons that look unrelated.
 */
function toImagePayload(rawBytes, mimeTypeHint, label) {
  const buffer = Buffer.from(rawBytes);

  if (buffer.length === 0) {
    throw new Error(`Media ${label} downloaded as 0 bytes`);
  }
  if (buffer.length > MAX_MEDIA_BYTES) {
    throw new Error(`Media ${label} is ${buffer.length} bytes, over the ${MAX_MEDIA_BYTES} limit`);
  }

  const sniffed = sniffMimeType(buffer);
  const hint = String(mimeTypeHint || '').split(';')[0].trim().toLowerCase();
  const mimeType = sniffed || (hint.startsWith('image/') ? hint : null);

  if (!mimeType) {
    // Typically an HTML error page served with status 200.
    throw new Error(`Media ${label}: response is not a recognised image`);
  }

  return { data: buffer.toString('base64'), mimeType, sizeBytes: buffer.length };
}

/**
 * Download an image via the URL embedded in the webhook payload.
 *
 * That URL is a signed lookaside.fbsbx.com link — Meta's own CDN, which needs a
 * Meta access token we don't have (our CHAKRA_ACCESS_TOKEN gets a 401 there).
 * Chakra proxies exactly this link through its own attachments endpoint,
 * keyed on the same `mid` the lookaside URL carries, authenticated with our
 * normal Chakra token — so that's the request actually made here.
 *
 * @param {string} url
 * @param {string} [mimeTypeHint] `mime_type` from the payload, if present.
 */
async function downloadMediaByUrl(url, mimeTypeHint) {
  if (!url) {
    throw new Error('downloadMediaByUrl requires a url');
  }

  const mid = extractMid(url);
  const token = process.env.CHAKRA_MEDIA_TOKEN || requireEnv('CHAKRA_ACCESS_TOKEN');

  // No `mid` to proxy through Chakra (an unrecognised URL shape) — best effort,
  // try the URL as given rather than failing outright.
  const target = mid ? mediaAttachmentUrl(mid) : String(url);

  let bytes;
  try {
    ({ data: bytes } = await axios.get(target, {
      headers: { Authorization: `Bearer ${token}` },
      responseType: 'arraybuffer',
      timeout: 30000,
      // Chakra's docs: don't forward the Authorization header if this redirects
      // to the actual CDN — it isn't meant for that host, and leaking a bearer
      // token to a third-party redirect target is the kind of thing worth
      // guarding against even when the header would otherwise just be ignored.
      beforeRedirect: (options) => {
        delete options.headers.Authorization;
      },
    }));
  } catch (err) {
    rethrowChakraError(err, `downloadMediaByUrl ${target.slice(0, 80)}`);
  }

  return toImagePayload(bytes, mimeTypeHint, String(url).slice(0, 60));
}

/**
 * Download an inbound image by media id.
 *
 * One hop: Chakra's "Show WhatsApp Media" endpoint streams the bytes directly
 * (unlike Meta's own API, there's no separate metadata call for a signed URL).
 *
 * @param {string} mediaId `image.id` from the inbound webhook.
 * @returns {Promise<{data: string, mimeType: string, sizeBytes: number}>}
 *          Shaped for `openai.parseMessage({ images })`.
 */
async function downloadMedia(mediaId) {
  if (!mediaId) {
    throw new Error('downloadMedia requires a mediaId');
  }

  const token = requireEnv('CHAKRA_ACCESS_TOKEN');

  let bytes;
  let contentType;
  try {
    const response = await axios.get(mediaUrl(mediaId), {
      headers: { Authorization: `Bearer ${token}` },
      responseType: 'arraybuffer',
      timeout: 30000,
      beforeRedirect: (options) => {
        delete options.headers.Authorization;
      },
    });
    bytes = response.data;
    contentType = response.headers?.['content-type'];
  } catch (err) {
    rethrowChakraError(err, `downloadMedia ${mediaId}`);
  }

  if (contentType && !String(contentType).split(';')[0].trim().toLowerCase().startsWith('image/')) {
    // Voice notes land here; the vision model cannot read them. PDFs have
    // their own route now — see downloadMediaRaw / services/documentText.js.
    throw new Error(`Media ${mediaId} is '${contentType}', not an image`);
  }

  return toImagePayload(bytes, contentType, mediaId);
}

/**
 * Download a media object WITHOUT the image-only gate above.
 *
 * downloadMedia refuses anything that is not an image, which is correct for
 * the vision path but makes a PDF flyer unreachable. This returns the raw
 * bytes and lets the caller decide — services/documentText.js reads PDFs.
 *
 * @returns {Promise<{buffer: Buffer, contentType: string|null}>}
 */
async function downloadMediaRaw(mediaId) {
  if (!mediaId) {
    throw new Error('downloadMediaRaw requires a mediaId');
  }

  const token = requireEnv('CHAKRA_ACCESS_TOKEN');

  try {
    const response = await axios.get(mediaUrl(mediaId), {
      headers: { Authorization: `Bearer ${token}` },
      responseType: 'arraybuffer',
      timeout: 30000,
      beforeRedirect: (options) => {
        delete options.headers.Authorization;
      },
    });
    return {
      buffer: Buffer.from(response.data),
      contentType: response.headers?.['content-type'] || null,
    };
  } catch (err) {
    return rethrowChakraError(err, `downloadMediaRaw ${mediaId}`);
  }
}

/**
 * Download an inbound video (services/listingMedia.js). Same two routes as a
 * photo — the webhook's URL through Chakra's attachment proxy, then the media
 * id — but raw bytes, a longer timeout (a 16 MB clip is not a 300 KB photo)
 * and a video check instead of the image one.
 *
 * @param {{id?: string, url?: string, mimeType?: string}} ref
 * @returns {Promise<{buffer: Buffer, mimeType: string, sizeBytes: number}>}
 */
async function downloadVideo(ref) {
  const { sniffVideoMime, MAX_VIDEO_BYTES } = require('./listingMedia');
  const token = requireEnv('CHAKRA_ACCESS_TOKEN');
  const targets = [];
  const mid = ref?.url ? extractMid(ref.url) : null;
  // The attachment proxy 404'd on every try of 2026-11-25 → 26 (services/mediaRetry.js):
  // used only with MEDIA_DIRECT_URL=on.
  const directUrl = String(process.env.MEDIA_DIRECT_URL || '').trim().toLowerCase() === 'on';
  if (mid && (directUrl || !ref?.id)) targets.push({ url: mediaAttachmentUrl(mid), auth: process.env.CHAKRA_MEDIA_TOKEN || token });
  if (ref?.id) targets.push({ url: mediaUrl(ref.id), auth: token });
  if (!targets.length) throw new Error('downloadVideo requires a media id or url');

  let lastError = null;
  for (const target of targets) {
    try {
      const response = await axios.get(target.url, {
        headers: { Authorization: `Bearer ${target.auth}` },
        responseType: 'arraybuffer',
        timeout: 120000,
        maxContentLength: MAX_VIDEO_BYTES,
        beforeRedirect: (options) => {
          delete options.headers.Authorization;
        },
      });
      const buffer = Buffer.from(response.data);
      const mimeType = sniffVideoMime(buffer);
      if (!mimeType) throw new Error('response is not a recognised video');
      return { buffer, mimeType, sizeBytes: buffer.length };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`downloadVideo ${ref.id || 'url'}: ${lastError?.message || 'failed'}`);
}

/**
 * The WhatsApp message id (wamid) of a send, or null. Chakra's plugin answers
 * `{ _data: { whatsappMessageId } }`; Meta's own Cloud API (a sender with its
 * own access token) answers `{ messages: [{ id }] }`. Until 2026-11-07 the
 * logs read only the second shape, so every send through Chakra printed
 * `messageId: null` and a delivered code looked exactly like a lost one.
 * The id is what Chakra support needs to trace a message that never arrived
 * (no delivery receipts reach our webhook).
 */
function sentMessageId(result) {
  return result?._data?.whatsappMessageId ?? result?.messages?.[0]?.id ?? null;
}

module.exports = {
  sentMessageId,
  sendWhatsAppMessage,
  downloadVideo,
  safeText,
  defaultHeaderImage,
  sendTemplate,
  sendInteractiveButtons,
  templateConfigured,
  markAsRead,
  downloadMedia,
  downloadMediaRaw,
  downloadMediaByUrl,
  messagesUrl,
  mediaUrl,
  mediaAttachmentUrl,
  extractMid,
  sniffMimeType,
  MAX_MEDIA_BYTES,
};
