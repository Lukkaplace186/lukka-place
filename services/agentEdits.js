'use strict';

/**
 * properties.last_agent_updated_at — "Mise à jour le …" on the listing page
 * (migrations/20261211_listing_agent_updated_at.sql, docs/claude/listing-data.md,
 * "Agent updates").
 *
 * Stamped only when the listing's own agent changed something a customer
 * reads. A writer reads the fingerprint before the agent's save and calls
 * stampAgentEditIfChanged after it: the stamp's WHERE compares the
 * fingerprint again, so a save that changed nothing (the editor resubmits
 * every field, and rewrites every photo row) stamps nothing.
 *
 * TWIN: web/lib/agentEdits.js carries the same CONTENT_FINGERPRINT_SQL.
 * Change one, change the other (verify §150 compares them).
 *
 * Normalisation, so a no-op save hashes the same:
 *  - the authored price (price_original, else price), not `price`: a franc
 *    listing's USD `price` is re-converted at today's rate on every save;
 *  - text trimmed and '' read as NULL; an `area` of '0' is "not stated"
 *    (web/CLAUDE.md, hasArea), exactly like NULL.
 *
 * Never throws: a missing column (42703, before the migration) or any other
 * failure is logged and means "not stamped". The agent's save never depends
 * on it.
 */

const CONTENT_FINGERPRINT_SQL = `md5(jsonb_build_array(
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

const READ_FINGERPRINT_SQL = `SELECT ${CONTENT_FINGERPRINT_SQL} AS fingerprint FROM properties p WHERE p.id = $1`;

/** Where an edit came from: listing_agent_edits.source (CHECKed in the migration). */
const EDIT_SOURCES = ['editor', 'price_dashboard', 'price_whatsapp', 'whatsapp_correction'];

// The stamp and its listing_agent_edits row are ONE statement: a row exists
// exactly when the column moved (and neither before the migration).
const STAMP_IF_CHANGED_SQL = `WITH stamped AS (
    UPDATE properties p SET last_agent_updated_at = NOW()
     WHERE p.id = $1 AND ($3::bigint IS NULL OR p.agent_id = $3::bigint)
       AND ${CONTENT_FINGERPRINT_SQL} IS DISTINCT FROM $2::text
    RETURNING p.id, p.agent_id
  )
  INSERT INTO listing_agent_edits (property_id, agent_id, source)
  SELECT id, agent_id, $4::text FROM stamped`;

const STAMP_SQL = `WITH stamped AS (
    UPDATE properties SET last_agent_updated_at = NOW() WHERE id = $1 RETURNING id, agent_id
  )
  INSERT INTO listing_agent_edits (property_id, agent_id, source)
  SELECT id, agent_id, $2::text FROM stamped`;

function editSource(source) {
  if (!EDIT_SOURCES.includes(source)) throw new Error(`agentEdits: unknown source '${source}'`);
  return source;
}

function describe(err) {
  // 42703 naming last_agent_updated_at = migrations/20261211_listing_agent_updated_at.sql not run yet.
  return `${err?.message || String(err)}${err?.code ? ` (${err.code})` : ''}`;
}

/** The listing's content fingerprint, or null (no row, or the read failed). */
async function readContentFingerprint(db, propertyId) {
  const id = Number(propertyId);
  if (!db || !Number.isSafeInteger(id) || id <= 0) return null;
  try {
    const { rows } = await db.query(READ_FINGERPRINT_SQL, [id]);
    return rows[0]?.fingerprint ?? null;
  } catch (err) {
    console.warn(`[agent-edits] fingerprint of #${id} not read: ${describe(err)}`);
    return null;
  }
}

/**
 * Stamps last_agent_updated_at when the listing's content differs from
 * `before`. Without a `before` (the read failed) nothing is stamped: an edit
 * we cannot see is not claimed. `agentId` scopes the write to that agent's
 * listing when given.
 *
 * @returns {Promise<boolean>} true when stamped.
 */
async function stampAgentEditIfChanged(db, propertyId, before, { agentId = null, source = 'whatsapp_correction', label = '' } = {}) {
  const id = Number(propertyId);
  if (!db || !before || !Number.isSafeInteger(id) || id <= 0) return false;
  const owner = agentId == null ? null : Number(agentId);
  try {
    const { rowCount } = await db.query(STAMP_IF_CHANGED_SQL, [id, String(before), owner, editSource(source)]);
    if (rowCount > 0) console.log(`[agent-edits] #${id} updated by its agent (${source}${label ? `, ${label}` : ''})`);
    return rowCount > 0;
  } catch (err) {
    console.warn(`[agent-edits] #${id} not stamped: ${describe(err)}`);
    return false;
  }
}

/**
 * Stamps unconditionally (and logs the edit), inside the caller's open
 * transaction, behind a SAVEPOINT so a missing column or table cannot abort
 * the write it rides with.
 * For a writer that already knows a value changed (setListingPrice).
 */
async function stampAgentEditInTransaction(client, propertyId, source) {
  try {
    await client.query('SAVEPOINT agent_edit_stamp');
    await client.query(STAMP_SQL, [Number(propertyId), editSource(source)]);
    await client.query('RELEASE SAVEPOINT agent_edit_stamp');
    return true;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT agent_edit_stamp').catch(() => {});
    console.warn(`[agent-edits] #${propertyId} not stamped: ${describe(err)}`);
    return false;
  }
}

module.exports = {
  CONTENT_FINGERPRINT_SQL,
  EDIT_SOURCES,
  READ_FINGERPRINT_SQL,
  STAMP_IF_CHANGED_SQL,
  readContentFingerprint,
  stampAgentEditIfChanged,
  stampAgentEditInTransaction,
};
