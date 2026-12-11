import 'server-only';
import { getPool } from './db';

/**
 * properties.last_agent_updated_at, the "Mise à jour le …" on the listing page
 * (engine migrations/20261211_listing_agent_updated_at.sql; web/CLAUDE.md,
 * "Mise à jour le … — the agent's own changes").
 *
 * An agent save reads the fingerprint of what the customer reads before it
 * writes (readOwnListingFingerprint), then calls stampOwnListingIfChanged
 * after it. The stamp's WHERE compares the fingerprint again, so a save that
 * changed nothing (the editor resubmits every field and rewrites every photo
 * row) stamps nothing.
 *
 * TWIN of the engine's services/agentEdits.js: CONTENT_FINGERPRINT_SQL must
 * be byte-for-byte the same (engine verify §150 compares them). The engine
 * stamps the price writes (setListingPrice) and WhatsApp corrections; this
 * module stamps the dashboard editor.
 *
 * Never throws: before the migration (42703) or on any failure the edit
 * stands and nothing is stamped.
 */

export const CONTENT_FINGERPRINT_SQL = `md5(jsonb_build_array(
    COALESCE(p.price_original, p.price), p.currency, p.price_period, p.purpose,
    p.category_id, NULLIF(TRIM(p.parcelle_subtype), ''),
    p.beds, p.bath, NULLIF(NULLIF(TRIM(p.area), ''), '0'),
    NULLIF(TRIM(p.quartier), ''), NULLIF(TRIM(p.reference), ''), p.units_count,
    p.deposit_months, p.advance_months, p.commission_months,
    p.featured_image, p.videos, p.utilities,
    p.furnished, p.households_count, p.landlord_on_site, p.electricity_meter,
    p.has_generator, p.has_pool, p.has_gym, p.has_solar,
    p.plot_dimensions, p.plot_area_m2, p.installments_available, p.installment_terms,
    p.office_count, p.floor_level, p.road_frontage, p.truck_access,
    (SELECT jsonb_build_array(NULLIF(TRIM(pc.title), ''), NULLIF(TRIM(pc.description), ''))
       FROM property_contents pc
      WHERE pc.property_id = p.id AND pc.language_id = 20
      ORDER BY pc.id LIMIT 1),
    (SELECT string_agg(psi.image, ' ' ORDER BY psi.id)
       FROM property_slider_images psi WHERE psi.property_id = p.id),
    (SELECT string_agg(pa.amenity_id::text, ' ' ORDER BY pa.amenity_id)
       FROM property_amenities pa WHERE pa.property_id = p.id)
  )::text)`;

export const READ_OWN_FINGERPRINT_SQL = `SELECT ${CONTENT_FINGERPRINT_SQL} AS fingerprint
  FROM properties p WHERE p.id = $1 AND p.agent_id = $2`;

// The stamp and its listing_agent_edits row are ONE statement: a row exists
// exactly when the column moved (and neither before the migration).
export const STAMP_OWN_IF_CHANGED_SQL = `WITH stamped AS (
    UPDATE properties p SET last_agent_updated_at = NOW()
     WHERE p.id = $1 AND p.agent_id = $3
       AND ${CONTENT_FINGERPRINT_SQL} IS DISTINCT FROM $2::text
    RETURNING p.id, p.agent_id
  )
  INSERT INTO listing_agent_edits (property_id, agent_id, source)
  SELECT id, agent_id, 'editor' FROM stamped`;

function describe(err) {
  // 42703 naming last_agent_updated_at = migrations/20261211_listing_agent_updated_at.sql not run yet.
  return `${err?.message || String(err)}${err?.code ? ` (${err.code})` : ''}`;
}

function ids(agentId, propertyId) {
  const agent = Number(agentId);
  const property = Number(propertyId);
  return Number.isSafeInteger(agent) && agent > 0 && Number.isSafeInteger(property) && property > 0
    ? { agent, property }
    : null;
}

/** The fingerprint of one of this agent's listings, or null. Never throws. */
export async function readOwnListingFingerprint(agentId, propertyId, { pool = null } = {}) {
  const key = ids(agentId, propertyId);
  if (!key) return null;
  try {
    const { rows } = await (pool || getPool()).query(READ_OWN_FINGERPRINT_SQL, [key.property, key.agent]);
    return rows[0]?.fingerprint ?? null;
  } catch (err) {
    console.warn(`[agent-edits] fingerprint of #${key.property} not read: ${describe(err)}`);
    return null;
  }
}

/**
 * Stamps last_agent_updated_at on this agent's listing when its content
 * differs from `before`. No `before` (the read failed) = nothing stamped.
 * @returns {Promise<boolean>} true when stamped. Never throws.
 */
export async function stampOwnListingIfChanged(agentId, propertyId, before, { pool = null } = {}) {
  const key = ids(agentId, propertyId);
  if (!key || !before) return false;
  try {
    const { rowCount } = await (pool || getPool()).query(STAMP_OWN_IF_CHANGED_SQL, [key.property, String(before), key.agent]);
    if (rowCount > 0) console.log(`[agent-edits] #${key.property} updated by its agent (dashboard)`);
    return rowCount > 0;
  } catch (err) {
    console.warn(`[agent-edits] #${key.property} not stamped: ${describe(err)}`);
    return false;
  }
}
