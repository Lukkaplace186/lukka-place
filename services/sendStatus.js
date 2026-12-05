/**
 * services/sendStatus.js
 *
 * Delivery statuses WhatsApp reports for our outbound messages, as Chakra
 * forwards them ("Status events for outbound messages", ticked in Chakra on
 * 2026-11-26 — before that no receipt ever reached the engine).
 *
 * WHY (2026-11-26): Meta's billing for the WhatsApp Business account failed at
 * 05:45 UTC and WhatsApp refused every message we sent (error 131042) until
 * 12:05. Chakra answered every send "accepted", so the engine logged success
 * for six hours while agents and customers received nothing. A refused status
 * is the only place that failure is visible; services/opsAlerts.js raises an
 * incident from the rows recorded here.
 *
 * Two shapes reach the webhook:
 *   Chakra's own:  {event: 'status', payload: {deliveryStatus: 'DELIVERED', externalId: 'wamid…', recipientId, timestamp, errors?}}
 *   Meta's:        {entry: [{changes: [{value: {statuses: [{id, status, recipient_id, errors?}]}}]}]}
 * The failed form of Chakra's shape was not seen yet when this was written, so
 * the error is read from every plausible field and a failure without a code is
 * logged with its body (that is how the real shape will be learned).
 */

'use strict';

const db = require('./db');

const FAILED = /fail|reject|undeliver|error/i;

function errorOf(source) {
  if (!source || typeof source !== 'object') return { code: null, title: null };
  const first = (Array.isArray(source.errors) && source.errors[0]) || source.error || null;
  const rawCode = first?.code ?? source.errorCode ?? source.error_code ?? null;
  const code = Number.parseInt(rawCode, 10);
  const title = first?.title || first?.message || first?.error_data?.details || source.errorMessage || source.reason || null;
  return { code: Number.isFinite(code) ? code : null, title: title ? String(title).slice(0, 200) : null };
}

/** Every status event in one webhook body, in one shape: {status, wamid, recipient, code, title}. */
function statusEventsOf(body) {
  if (body?.event === 'status' && body.payload && typeof body.payload === 'object') {
    const p = body.payload;
    return [{
      status: String(p.deliveryStatus || p.status || '').toLowerCase(),
      wamid: p.externalId || null,
      recipient: p.recipientId ? String(p.recipientId) : null,
      ...errorOf(p),
    }];
  }
  const meta = (body?.entry || []).flatMap((entry) => (entry?.changes || []).flatMap((change) => change?.value?.statuses || []));
  return meta.map((s) => ({
    status: String(s?.status || '').toLowerCase(),
    wamid: s?.id || null,
    recipient: s?.recipient_id ? String(s.recipient_id) : null,
    ...errorOf(s),
  }));
}

function isFailed(event) {
  return FAILED.test(event?.status || '');
}

/**
 * Records a body's status events: the time any arrived (proof Chakra is
 * forwarding), and one row per refused message. Never throws.
 *
 * @returns {{events: number, failed: number}}
 */
function recordStatusEvents(events, body, { now = new Date() } = {}) {
  const result = { events: events.length, failed: 0 };
  if (!events.length) return result;
  try {
    db.touchEngineMarker('whatsapp_status', now.toISOString());
    for (const event of events.filter(isFailed)) {
      db.recordWhatsAppSendFailure({ ...event, at: now.toISOString() });
      result.failed += 1;
      const who = event.recipient ? `…${event.recipient.slice(-4)}` : 'unknown recipient';
      console.warn(`[chakra] send REFUSED by WhatsApp to ${who}: ${event.code ?? 'no code'}${event.title ? ` (${event.title})` : ''}`);
      if (event.code == null) console.warn(`[chakra] refused status without an error code — body: ${JSON.stringify(body).slice(0, 800)}`);
    }
  } catch (err) {
    console.error(`[chakra] could not record status events: ${err.message}`);
  }
  return result;
}

module.exports = { statusEventsOf, recordStatusEvents, isFailed, errorOf };
