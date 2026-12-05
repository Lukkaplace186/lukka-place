import 'server-only';
import { getPool } from './db';
import { AGENT_TERMS_VERSION } from './legal/agentTermsFr';

/**
 * Records that an agent accepted the Conditions Générales d'Adhésion des
 * Commissionnaires (lib/legal/agentTermsFr.js): the version and the moment,
 * on the database clock (the document: « horodatée par la Plateforme »).
 *
 * Columns from migrations/20261205_agent_terms_acceptance.sql (engine repo).
 * Before that migration runs the UPDATE fails with 42703; it is logged and
 * the sign-up goes on, so the code can deploy first. Never throws.
 *
 * NULL on an agent means "no recorded acceptance" — accounts created before
 * 2026-12-05, on WhatsApp or by the team. Nothing is backfilled: nobody
 * ticked a box for them.
 *
 * @returns {Promise<boolean>} true when the row was written
 */
export async function recordAgentTermsAcceptance(agentId, version = AGENT_TERMS_VERSION) {
  const id = Number(agentId);
  if (!Number.isInteger(id) || id <= 0) return false;
  try {
    const { rowCount } = await getPool().query(
      `UPDATE agents SET agent_terms_version = $2, agent_terms_accepted_at = now() WHERE id = $1`,
      [id, String(version)],
    );
    if (rowCount) console.log(`[agent-terms] agent #${id} accepted version ${version}`);
    return rowCount > 0;
  } catch (err) {
    const why = err.code === '42703' ? 'columns missing, run migrations/20261205_agent_terms_acceptance.sql' : err.message;
    console.error(`[agent-terms] could not record acceptance for agent #${id}: ${why}`);
    return false;
  }
}
