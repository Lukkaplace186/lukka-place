/**
 * Everyone is on the free Pilot plan until PILOT_UNTIL (owner decision
 * 2026-11-27: "extend all memberships, even agents who have not joined yet, to
 * 28 February"). Paid plans start after that date.
 *
 * Two steps, in one transaction, idempotent:
 *  1. every ACTIVE Pilot membership ending before PILOT_UNTIL is moved to it
 *     (the 60-day trials the team assigns by hand would otherwise end in
 *     December/January);
 *  2. every verified, non-deleted, non-demo agent whose agency has NO active
 *     membership gets a Pilot membership until PILOT_UNTIL — an agent with no
 *     agency row yet gets one first, as web's assignPackageToAgent does.
 *     One membership per agency, never one per agent.
 *
 * Paid or other active plans are never touched. Nothing is sent to anyone.
 *
 * Scheduler job `pilot-extension`, hourly while today <= PILOT_UNTIL, so an
 * agent who joins tomorrow is covered within the hour. CLI:
 * `node scripts/extend-pilot.js [--write]` (dry run by default).
 *
 * Env, read at call time: PILOT_UNTIL (YYYY-MM-DD, default 2027-02-28),
 * PILOT_EXTENSION=off disables the job.
 */

'use strict';

const { getPool, isConfigured } = require('./postgres');

const JOB_NAME = 'pilot-extension';
const DEFAULT_UNTIL = '2027-02-28';
const MIN_GAP_MS = 60 * 60 * 1000;

function pilotUntil() {
  const raw = String(process.env.PILOT_UNTIL ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : DEFAULT_UNTIL;
}

function enabled() {
  return String(process.env.PILOT_EXTENSION ?? '').trim().toLowerCase() !== 'off';
}

/** The Pilot plan, found by what it is (like getDefaultFreePackage finds Free). */
const PILOT_PACKAGE_SQL = `
  SELECT id FROM packages
  WHERE deleted_at IS NULL AND status = 1 AND LOWER(TRIM(title)) = 'pilot'
  ORDER BY id LIMIT 1`;

// expire_date is a DATE; the quota reads `expire_date > NOW()`.
const EXTEND_SQL = `
  UPDATE memberships
     SET expire_date = $2::date, updated_at = NOW()
   WHERE package_id = $1 AND status = 1
     AND expire_date > NOW() AND expire_date < $2::date
  RETURNING id`;

// Verified, live, real agents (demo numbers 2430000… and is_test excluded)
// whose agency has no active membership of any kind.
const UNCOVERED_SQL = `
  SELECT a.id, a.vendor_id, a.username
  FROM agents a
  LEFT JOIN vendors v ON v.id = a.vendor_id
  WHERE a.deleted_at IS NULL
    AND a.phone_verified_at IS NOT NULL
    AND COALESCE(a.phone, '') NOT LIKE '2430000%'
    AND COALESCE((to_jsonb(a) ->> 'is_test')::boolean, false) = false
    AND (a.vendor_id IS NULL OR (v.id IS NOT NULL AND v.deleted_at IS NULL))
    AND NOT EXISTS (
      SELECT 1 FROM memberships m
      WHERE m.vendor_id = a.vendor_id AND m.status = 1 AND m.expire_date > NOW())
  ORDER BY a.id`;

/**
 * @returns {Promise<{until, pilotPackageId, extended, vendorsCreated, granted, dryRun}|{skipped: string}>}
 */
async function extendPilot({ dryRun = false, pool = null } = {}) {
  if (!pool && !isConfigured()) return { skipped: 'postgres not configured' };
  const until = pilotUntil();
  const client = await (pool || getPool()).connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('pilot-extension'))");
    // MAX(id) + 1 below: hold off other writers of these two tables for the
    // few milliseconds of this transaction.
    await client.query('LOCK TABLE vendors, memberships IN SHARE ROW EXCLUSIVE MODE');
    const { rows: pkg } = await client.query(PILOT_PACKAGE_SQL);
    if (!pkg[0]) {
      await client.query('ROLLBACK');
      return { skipped: 'no active package titled Pilot' };
    }
    const pilotId = pkg[0].id;

    const { rowCount: extended } = await client.query(EXTEND_SQL, [pilotId, until]);

    const { rows: uncovered } = await client.query(UNCOVERED_SQL);
    const grantedVendors = new Set();
    let vendorsCreated = 0;
    for (const agent of uncovered) {
      let vendorId = agent.vendor_id;
      if (!vendorId) {
        // vendors/memberships ids are MAX(id) + 1 app-side (web lib/subscriptions.js
        // nextId); their identity sequences lag behind, so the default collides.
        const { rows } = await client.query(
          `INSERT INTO vendors (id, username, status, created_at, updated_at)
           VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM vendors), $1, 1, NOW(), NOW()) RETURNING id`,
          [agent.username],
        );
        vendorId = rows[0].id;
        await client.query(
          'UPDATE agents SET vendor_id = $1, updated_at = NOW() WHERE id = $2 AND vendor_id IS NULL',
          [vendorId, agent.id],
        );
        vendorsCreated += 1;
      }
      if (grantedVendors.has(String(vendorId))) continue;
      grantedVendors.add(String(vendorId));
      await client.query(
        `INSERT INTO memberships
           (id, package_id, vendor_id, status, is_trial, trial_days, price, currency, currency_symbol,
            payment_method, start_date, expire_date, created_at, updated_at)
         VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM memberships), $1, $2, 1, 1,
                 GREATEST(0, $3::date - CURRENT_DATE), 0, 'USD', '$',
                 'Pilote jusqu''au ' || $3, CURRENT_DATE, $3::date, NOW(), NOW())`,
        [pilotId, vendorId, until],
      );
    }

    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return {
      until, pilotPackageId: Number(pilotId), extended, vendorsCreated, granted: grantedVendors.size, dryRun,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Today in Kinshasa (UTC+1), as YYYY-MM-DD. */
function kinshasaDay(now = new Date()) {
  return new Date(now.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

function pilotExtensionDue(now = new Date()) {
  if (!enabled() || !isConfigured()) return false;
  if (kinshasaDay(now) > pilotUntil()) return false;
  // Lazy: the CLI never needs the engine's SQLite.
  // eslint-disable-next-line global-require
  const last = require('./db').getLastJobRun(JOB_NAME);
  if (!last?.succeeded_at) return true;
  return now.getTime() - new Date(last.succeeded_at).getTime() >= MIN_GAP_MS;
}

const pilotExtensionJob = {
  name: JOB_NAME,
  shouldRun: pilotExtensionDue,
  run: async () => {
    const result = await extendPilot();
    if (result.extended || result.granted) {
      console.log(`[pilot] until ${result.until}: ${result.extended} extended, ${result.granted} granted (${result.vendorsCreated} new agency rows)`);
    }
    return result;
  },
};

module.exports = {
  extendPilot,
  pilotExtensionJob,
  pilotExtensionDue,
  pilotUntil,
  kinshasaDay,
  JOB_NAME,
  EXTEND_SQL,
  UNCOVERED_SQL,
  PILOT_PACKAGE_SQL,
};
