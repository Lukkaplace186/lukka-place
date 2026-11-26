/**
 * services/opsAlerts.js
 *
 * Pushed operational alerts: the engine watches its own health report and
 * tells the desk when something breaks — and again when it recovers.
 *
 * WHAT COUNTS AS AN ALERT
 * Only conditions the engine can observe for itself, from the same report the
 * console's /admin/health page reads (db.getEngineHealth):
 *   - a scheduled job whose last run failed and has not succeeded since;
 *   - Postgres unreachable from the engine (critical: publishing, matching and
 *     every listing read go through it);
 *   - no inbound WhatsApp traffic at all for OPS_ALERT_SILENCE_HOURS (24 by
 *     default) — how a dead webhook shows itself before a customer complains.
 *     A database that has never received a message is not "silent"; a fresh
 *     install does not page anybody;
 *   - OPS_ALERT_FAILED_PUSHES (3 by default) or more refused agency alerts in
 *     the last 24 hours;
 *   - WhatsApp refusing our messages (status events, services/sendStatus.js):
 *     any payment refusal (131042), or OPS_ALERT_REFUSED_SENDS (3) refusals of
 *     another account-level code in 30 min (2026-11-26);
 *   - Chakra no longer forwarding: OPS_ALERT_FORWARD_MIN_SENDS (5) messages
 *     sent and no webhook at all for OPS_ALERT_FORWARD_MINUTES (20).
 *
 * A payment refusal also blocks the desk alert itself (it is a WhatsApp
 * message): the incident then shows on /admin/health and the console badge.
 *
 * ONE MESSAGE PER INCIDENT, NOT PER MINUTE
 * Each condition is an incident row in `ops_alerts`, keyed by `alert_key`, with
 * a partial unique index allowing one OPEN row per key. The sweep opens a row
 * when a condition appears, leaves it alone while it persists, and resolves it
 * when the condition clears. The desk hears about the opening and the
 * resolution, never the thirty sweeps in between.
 *
 * WHEN NOBODY CAN BE TOLD
 * OPS_WHATSAPP_NUMBER is unset on production. The incident is still opened and
 * shows on /admin/health and the console's sidebar badge — that is where it
 * lands until a number exists. Nothing is marked "notified" that was not sent,
 * and an incident opened while the number was unset is sent once a number is
 * configured, if it is still open. A resolution is only announced for an
 * incident the desk was actually told about.
 *
 * Same 24-hour limit as every other session message (CLAUDE.md, "Outbound
 * WhatsApp"): a desk handset that has not messaged the business number in the
 * last day will not receive these.
 */

const db = require('./db');

const OPS_ALERT_JOB = 'ops-health-alerts';
const CHECK_INTERVAL_MS = 5 * 60 * 1000;
// A failed send is retried at most this often, not on every sweep.
const NOTIFY_RETRY_MS = 60 * 60 * 1000;
const POSTGRES_TIMEOUT_MS = 10 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// Meta errors about our account's payment: one is enough to alert.
const PAYMENT_CODES = new Set([131042]);
// Meta errors about one recipient (outside the 24 h window, not on WhatsApp,
// per-user marketing limits, opted out): normal traffic, never an incident.
const PER_RECIPIENT_CODES = new Set([131047, 131026, 131049, 131050]);

function opsNumber() {
  // Normalised in one place (services/opsDesk.js): a local "08…" becomes 243….
  return require('./opsDesk').opsNumber();
}

function positiveEnv(name, fallback) {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** SQLite's CURRENT_TIMESTAMP text is UTC with no zone marker. */
function toInstant(value) {
  if (!value) return null;
  const text = String(value);
  const date = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(text) || text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * The alerts a health report describes right now. Pure.
 *
 * @param {ReturnType<typeof db.getEngineHealth>} health
 * @param {{now?: number, postgres?: {configured: boolean, ok?: boolean, error?: string}|null}} [options]
 * @returns {{key: string, severity: 'critical'|'warning', message: string}[]}
 */
function evaluateHealth(health, { now = Date.now(), postgres = null } = {}) {
  const alerts = [];

  if (postgres?.configured && !postgres.ok) {
    alerts.push({
      key: 'postgres:unreachable',
      severity: 'critical',
      message: `Postgres est injoignable depuis le moteur : ${String(postgres.error || 'erreur inconnue').slice(0, 160)}`,
    });
  }

  for (const job of health?.jobs || []) {
    // This sweep does not alert on itself: if it is failing it cannot be
    // trusted to say so, and /admin/health already lists it.
    if (job.name === OPS_ALERT_JOB) continue;
    const failing = job.last_error && (!job.succeeded_at || job.last_run_at > job.succeeded_at);
    if (failing) {
      alerts.push({
        key: `job:${job.name}`,
        severity: 'warning',
        message: `La tâche planifiée « ${job.name} » échoue : ${String(job.last_error).slice(0, 160)}`,
      });
    }
  }

  const silenceHours = positiveEnv('OPS_ALERT_SILENCE_HOURS', 24);
  // Newest of: any webhook delivery at all, a stored listing, a stored
  // customer message. The marker only exists from the deploy that added it, so
  // the two stored signals still count for the time before it.
  const newest = [
    toInstant(health?.traffic?.lastWebhookAt),
    toInstant(health?.traffic?.lastInboundMessageAt),
    toInstant(health?.traffic?.lastListingAt),
  ]
    .filter(Boolean)
    .sort((a, b) => b - a)[0];
  if (newest && now - newest.getTime() > silenceHours * HOUR_MS) {
    const hours = Math.floor((now - newest.getTime()) / HOUR_MS);
    // Say only what was observed: before the first recorded delivery, nothing
    // is known about webhooks that arrived without producing a stored row.
    const message = health?.traffic?.lastWebhookAt
      ? `Aucun webhook WhatsApp reçu depuis ${hours} h. Vérifier que le webhook Chakra arrive toujours.`
      : `Aucune annonce ni message client enregistré depuis ${hours} h, et aucun webhook reçu depuis que le moteur les enregistre. Vérifier que le webhook Chakra arrive toujours.`;
    alerts.push({ key: 'traffic:silent', severity: 'warning', message });
  }

  // The group reader is a separate process on an unofficial WhatsApp client:
  // a ban, a logged-out session or a WhatsApp update stops it in silence.
  // Nothing reaching the engine for GROUP_READER_SILENCE_HOURS is the only
  // signal of that; it starts counting at the first post the reader sent.
  if (health?.groupReader?.enabled) {
    const lastIngest = toInstant(health.groupReader.lastIngestAt);
    const readerHours = positiveEnv('GROUP_READER_SILENCE_HOURS', 12);
    if (lastIngest && now - lastIngest.getTime() > readerHours * HOUR_MS) {
      const hours = Math.floor((now - lastIngest.getTime()) / HOUR_MS);
      alerts.push({
        key: 'group-reader:silent',
        severity: 'warning',
        message: `Le lecteur de groupes WhatsApp n'a rien transmis depuis ${hours} h. Vérifier « pm2 logs lukka-group-reader » : session déconnectée ou numéro bloqué.`,
      });
    }
  }

  // Messages WhatsApp refused after Chakra accepted them (services/sendStatus.js).
  // 2026-11-26: Meta's billing failed and every send was refused (131042) for
  // six hours while the engine logged "accepted". A payment refusal opens the
  // incident at once; any other code needs OPS_ALERT_REFUSED_SENDS in 30 min.
  // Refusals that concern one recipient, not us, never count.
  const refused = (health?.sends?.refusedByCode30m || []).filter((row) => !PER_RECIPIENT_CODES.has(Number(row.code)));
  const refusedTotal = refused.reduce((sum, row) => sum + (Number(row.n) || 0), 0);
  const payment = refused.find((row) => PAYMENT_CODES.has(Number(row.code)));
  if (payment || refusedTotal >= positiveEnv('OPS_ALERT_REFUSED_SENDS', 3)) {
    const top = payment || refused[0];
    alerts.push({
      key: 'sends:refused',
      severity: 'critical',
      message: payment
        ? `WhatsApp refuse nos messages : le paiement Meta a échoué (erreur ${payment.code}). ${refusedTotal} refus en 30 min — agents et clients ne reçoivent rien. Régler le solde dans Meta Business → Facturation et paiements (compte WhatsApp Business Lukka Place).`
        : `WhatsApp a refusé ${refusedTotal} messages en 30 min (erreur ${top?.code ?? 'sans code'}${top?.title ? ` : ${String(top.title).slice(0, 80)}` : ''}). Les destinataires ne les reçoivent pas. Détail dans Chakra → Chats.`,
    });
  }

  // Chakra stopped forwarding: the engine kept sending but nothing came back,
  // not even the delivery status every send produces within seconds.
  // 2026-11-26 10:55–11:28: after an engine restart Chakra forwarded nothing
  // until its webhook settings were saved again. Only checked once status
  // events are known to reach the engine (their marker is recent), so an
  // engine where they are off never raises it.
  const lastStatus = toInstant(health?.sends?.lastStatusEventAt);
  const lastDelivery = toInstant(health?.traffic?.lastWebhookAt);
  const quietMinutes = positiveEnv('OPS_ALERT_FORWARD_MINUTES', 20);
  const sentRecently = Number(health?.sends?.outbound20m) || 0;
  if (lastStatus && now - lastStatus.getTime() < 7 * 24 * HOUR_MS && lastDelivery
    && now - lastDelivery.getTime() > quietMinutes * 60 * 1000 && sentRecently >= positiveEnv('OPS_ALERT_FORWARD_MIN_SENDS', 5)) {
    const minutes = Math.floor((now - lastDelivery.getTime()) / 60000);
    alerts.push({
      key: 'webhook:not-forwarding',
      severity: 'critical',
      message: `Chakra ne transmet plus rien au moteur depuis ${minutes} min alors que ${sentRecently} messages sont partis : les annonces et messages des agents n'arrivent pas. Dans Chakra → Whatsapp Setup → More, enregistrer à nouveau le webhook (Save).`,
    });
  }

  const failedPushes = Number(health?.failures?.failedPushes24h) || 0;
  if (failedPushes >= positiveEnv('OPS_ALERT_FAILED_PUSHES', 3)) {
    alerts.push({
      key: 'sends:failed-pushes',
      severity: 'warning',
      message: `${failedPushes} alertes agences refusées par WhatsApp sur les dernières 24 h.`,
    });
  }

  return alerts;
}

async function checkPostgres() {
  // eslint-disable-next-line global-require
  const postgres = require('./postgres');
  if (!postgres.isConfigured()) return { configured: false };
  let timer;
  try {
    await Promise.race([
      postgres.getPool().query('SELECT 1'),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${POSTGRES_TIMEOUT_MS / 1000}s`)), POSTGRES_TIMEOUT_MS);
      }),
    ]);
    return { configured: true, ok: true };
  } catch (err) {
    return { configured: true, ok: false, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function sendToOps(to, text) {
  // eslint-disable-next-line global-require
  return require('./deskAlert').sendDeskAlert(to, text, { previewUrl: false, label: 'ops alert' });
}

/**
 * One sweep: open, keep, resolve, and tell the desk what changed.
 *
 * @param {{now?: number, send?: Function, postgresCheck?: Function}} [deps]
 */
async function runOpsAlertSweep({ now = Date.now(), send = sendToOps, postgresCheck = checkPostgres } = {}) {
  const health = db.getEngineHealth();
  const postgres = await postgresCheck();
  const active = evaluateHealth(health, { now, postgres });
  const activeKeys = new Set(active.map((alert) => alert.key));
  const open = new Map(db.listOpenOpsAlerts().map((row) => [row.alert_key, row]));
  const to = opsNumber();
  const nowIso = new Date(now).toISOString();
  const result = { active: active.length, opened: [], resolved: [], notified: 0, notifyFailed: 0, opsConfigured: Boolean(to) };

  async function notify(row, text) {
    if (!to) return;
    try {
      await send(to, text);
      if (row) db.markOpsAlertNotified(row.id, { at: nowIso, error: null });
      result.notified += 1;
    } catch (err) {
      if (row) db.markOpsAlertNotified(row.id, { at: null, attemptedAt: nowIso, error: err.message });
      result.notifyFailed += 1;
      console.error(`[ops-alerts] could not reach the desk about ${row?.alert_key || 'a resolution'}: ${err.message}`);
    }
  }

  for (const alert of active) {
    const existing = open.get(alert.key);
    if (existing) {
      db.touchOpsAlert(existing.id, { message: alert.message, severity: alert.severity, at: nowIso });
      const lastAttempt = toInstant(existing.notify_attempted_at);
      const due = !existing.notified_at && (!lastAttempt || now - lastAttempt.getTime() >= NOTIFY_RETRY_MS);
      if (due) await notify(existing, `⚠️ Lukka Place — alerte (toujours en cours)\n${alert.message}`);
      continue;
    }
    const row = db.openOpsAlert({ key: alert.key, severity: alert.severity, message: alert.message, at: nowIso });
    result.opened.push(alert.key);
    console.warn(`[ops-alerts] OPENED ${alert.key}: ${alert.message}${to ? '' : ' (OPS_WHATSAPP_NUMBER unset — console only)'}`);
    await notify(row, `${alert.severity === 'critical' ? '🚨' : '⚠️'} Lukka Place — alerte\n${alert.message}`);
  }

  for (const [key, row] of open) {
    if (activeKeys.has(key)) continue;
    db.resolveOpsAlert(row.id, nowIso);
    result.resolved.push(key);
    console.log(`[ops-alerts] resolved ${key}`);
    if (row.notified_at) await notify(null, `✅ Lukka Place — résolu\n${row.message}`);
  }

  return result;
}

let lastSweepAt = 0;

const opsAlertJob = {
  name: OPS_ALERT_JOB,
  shouldRun: (now = new Date()) => now.getTime() - lastSweepAt >= CHECK_INTERVAL_MS,
  run: async () => {
    lastSweepAt = Date.now();
    return runOpsAlertSweep();
  },
};

module.exports = {
  OPS_ALERT_JOB,
  CHECK_INTERVAL_MS,
  evaluateHealth,
  runOpsAlertSweep,
  opsAlertJob,
};
