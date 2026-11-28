import 'server-only';
import { applyPriceChange } from './enginePrice';
import { getPool } from './db';
import { listingAddress, resolveListingLocation } from './agentListings';
import { DETAIL_COLUMNS, normaliseListingDetails } from './listingDetails';
import { positiveAmount, validClosingDate } from './statusCheck';

/**
 * Admin-side listing reads and overrides.
 *
 * Deliberately separate from lib/agentListings.js, which enforces
 * `AND agent_id = $n` on every single statement. That ownership scoping is
 * the whole point of that module and must never be weakened; an admin needs
 * to reach any listing on the platform, including the ~23 that have no agent
 * attached at all. Two modules with two different, explicit authority models
 * beats one module with a "skip the ownership check" flag that someone will
 * eventually pass from the wrong place.
 *
 * Nothing here bypasses moderation semantics: `approve_status` still moves
 * only through app/admin/listings/actions.js, which additionally runs the
 * publishability guard. This module changes listing DATA.
 */

const CONTENT_LANGUAGE_ID = 20;
const CATEGORY_LANGUAGE_ID = 26;

/**
 * A Postgres `date` (sold_at) as 'YYYY-MM-DD', or null. node-pg builds a JS
 * Date at LOCAL midnight for that type, so the local components are the stored
 * day; toISOString() would move it a day back east of UTC, and String() gives
 * "Sat Nov 28".
 */
export function dateOnly(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

/**
 * One listing, with everything the admin editor writes back. NO approval
 * filter — that is the entire reason this exists rather than reusing
 * lib/listings.js's getListingById, which correctly refuses to return a
 * pending or rejected listing. A moderator has to be able to open exactly
 * those.
 */
export async function getListingForAdmin(propertyId) {
  const id = Number.parseInt(propertyId, 10);
  if (!Number.isFinite(id)) return null;

  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT p.id, p.price, p.price_original, p.currency, p.purpose, p.beds, p.bath, p.area,
            p.quartier, p.units_count, p.parcelle_subtype, p.reference, p.price_period,
            p.deposit_months, p.advance_months, p.commission_months, p.category_id, p.status, p.approve_status, p.listing_status,
            p.sold_price, p.sold_at, p.archived_at, p.featured_image, p.latitude, p.longitude,
            p.agent_id, p.vendor_id, p.created_at, p.updated_at,
            pc.title, pc.description, pc.address, pc.slug,
            a.username AS agent_username, a.phone AS agent_phone, a.agency_name,
            (
              SELECT ac.name FROM property_amenities pa
              JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = $1
              WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)
              LIMIT 1
            ) AS commune,
            (
              SELECT COALESCE(array_agg(psi.image ORDER BY psi.id), ARRAY[]::text[])
              FROM property_slider_images psi WHERE psi.property_id = p.id
            ) AS gallery
     FROM properties p
     LEFT JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = $1
     LEFT JOIN agents a ON a.id = p.agent_id
     WHERE p.id = $2`,
    [CONTENT_LANGUAGE_ID, id],
  );

  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    sold_at: dateOnly(row.sold_at),
    id: Number(row.id),
    category_id: row.category_id == null ? null : Number(row.category_id),
    agent_id: row.agent_id == null ? null : Number(row.agent_id),
  };
}

/** Real categories, for the editor's type select. Same shape agentListings uses. */
/** At most this many listings side by side on /admin/listings/compare. */
export const COMPARE_MAX = 6;

/** `?ids=801,796` → unique positive integers, in the order given, at most COMPARE_MAX. */
export function parseCompareIds(raw) {
  const text = Array.isArray(raw) ? raw.join(',') : String(raw || '');
  const ids = [];
  for (const part of text.split(',')) {
    const id = Number.parseInt(part.trim().replace(/^#/, ''), 10);
    if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    if (ids.length === COMPARE_MAX) break;
  }
  return ids;
}

/**
 * Several listings for the duplicate comparison, in the order asked, with
 * every moderation state (pending, approved, rejected, suspended, deleted):
 * a twin is usually one that is already live. Same authority as
 * getListingForAdmin — an admin read, no public filter.
 */
export async function getListingsForCompare(ids) {
  const clean = parseCompareIds(Array.isArray(ids) ? ids.join(',') : ids);
  if (clean.length === 0) return [];
  const { rows } = await getPool().query(
    `SELECT p.id, p.price, p.currency, p.purpose, p.price_period, p.beds, p.bath, p.area, p.quartier, p.reference,
            p.status, p.approve_status, p.listing_status, p.deleted_at, p.featured_image, p.created_at,
            p.agent_id, p.moderation_reason_code,
            pc.title, pc.description,
            a.phone AS agent_phone,
            COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ai.first_name, ai.last_name)), ''), NULLIF(TRIM(a.agency_name), '')) AS agent_name,
            (
              SELECT ac.name FROM property_amenities pa
              JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = $1
              WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)
              LIMIT 1
            ) AS commune,
            (
              SELECT COALESCE(array_agg(psi.image ORDER BY psi.id), ARRAY[]::text[])
              FROM property_slider_images psi WHERE psi.property_id = p.id
            ) AS gallery
     FROM properties p
     LEFT JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = $1
     LEFT JOIN agents a ON a.id = p.agent_id
     LEFT JOIN LATERAL (
       SELECT first_name, last_name FROM agent_infos WHERE agent_id = a.id
       ORDER BY (language_id = $1) DESC, language_id LIMIT 1
     ) ai ON true
     WHERE p.id = ANY($2::bigint[])`,
    [CONTENT_LANGUAGE_ID, clean],
  );
  const byId = new Map(rows.map((row) => [Number(row.id), { ...row, id: Number(row.id), agent_id: row.agent_id == null ? null : Number(row.agent_id) }]));
  return clean.map((id) => byId.get(id)).filter(Boolean);
}

/**
 * The facts review mode shows under "Ce que nous avons lu" — what the
 * extraction wrote, each one as stored (NULL stays "non indiqué"). Up to 100
 * ids; returns a Map by id.
 */
export async function getListingFactsForReview(ids) {
  const clean = [...new Set((ids || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 100);
  if (clean.length === 0) return new Map();
  const { rows } = await getPool().query(
    `SELECT p.id, p.bath, p.area, p.currency, p.category_id, p.price_original, p.listing_status,
            to_jsonb(p.deposit_months) #>> '{}' AS deposit_months,
            to_jsonb(p.advance_months) #>> '{}' AS advance_months,
            to_jsonb(p.commission_months) #>> '{}' AS commission_months,
            to_jsonb(p.parcelle_subtype) #>> '{}' AS parcelle_subtype,
            (SELECT cc.name FROM property_category_contents cc
              WHERE cc.category_id = p.category_id AND cc.language_id = 26 LIMIT 1) AS category_name,
            pc.description
     FROM properties p
     LEFT JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = $1
     WHERE p.id = ANY($2::bigint[])`,
    [CONTENT_LANGUAGE_ID, clean],
  );
  return new Map(rows.map((row) => [Number(row.id), {
    bath: row.bath == null ? null : Number(row.bath),
    area: row.area,
    currency: row.currency,
    // Raw values for review mode's inline correction (lib/reviewQuickEdit.js).
    categoryId: row.category_id == null ? null : Number(row.category_id),
    priceOriginal: row.price_original == null ? null : Number(row.price_original),
    listingStatus: row.listing_status || null,
    depositMonths: row.deposit_months == null ? null : Number(row.deposit_months),
    advanceMonths: row.advance_months == null ? null : Number(row.advance_months),
    commissionMonths: row.commission_months == null ? null : Number(row.commission_months),
    parcelleSubtype: row.parcelle_subtype || null,
    categoryName: row.category_name || null,
    description: row.description || null,
  }]));
}

/**
 * The moderation state a moderator needs to read off a compared listing.
 * Deleted wins, then rejected, pending, suspended (approved but hidden), live.
 */
export function compareState(listing) {
  if (listing.deleted_at) return 'deleted';
  if (Number(listing.approve_status) === 2) return 'rejected';
  if (Number(listing.approve_status) === 0) return 'pending';
  if (Number(listing.status) !== 1) return 'hidden';
  return 'live';
}

export async function getCategoriesForAdmin() {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT cat.id, catc.name, cat.type
     FROM property_categories cat
     JOIN property_category_contents catc ON catc.category_id = cat.id AND catc.language_id = $1
     WHERE cat.status = 1
     ORDER BY catc.name`,
    [CATEGORY_LANGUAGE_ID],
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

/**
 * Full metadata override on any listing.
 *
 * `slug` is deliberately never regenerated, exactly as in the agent editor:
 * it is the listing's public URL identity, and rewriting it on a title fix
 * breaks every already-shared link and every WhatsApp message carrying one.
 *
 * `undefined` means "the form did not submit this field" and leaves the
 * column alone; `null` means "clear it". The distinction matters because the
 * admin editor is used for one-field corrections far more often than for a
 * full rewrite, and a naive object spread would blank everything not typed.
 *
 * @returns {Promise<boolean>} false when there is no such listing.
 */
/**
 * The practical details of ANY listing (lib/listingDetails.js) — the admin
 * twin of agentListings' setListingDetails, with no agent scope. Gated on the
 * row's own category and purpose; all ten columns written at once.
 *
 * @returns {Promise<'saved'|'not_found'|'unavailable'>}
 */
export async function adminSetListingDetails(propertyId, raw) {
  const id = Number.parseInt(propertyId, 10);
  if (!Number.isFinite(id)) return 'not_found';
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT p.purpose, cat.type AS category_type,
            (SELECT LOWER(cc.name) FROM property_category_contents cc
              WHERE cc.category_id = p.category_id AND cc.language_id = 26 LIMIT 1) AS category_name
     FROM properties p LEFT JOIN property_categories cat ON cat.id = p.category_id
     WHERE p.id = $1`,
    [id],
  );
  if (!rows.length) return 'not_found';
  const details = normaliseListingDetails(raw, {
    categoryName: rows[0].category_name, categoryType: rows[0].category_type, purpose: rows[0].purpose,
  });
  try {
    const { rowCount } = await pool.query(
      `UPDATE properties SET ${DETAIL_COLUMNS.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = NOW()
       WHERE id = $${DETAIL_COLUMNS.length + 1}`,
      [...DETAIL_COLUMNS.map((c) => details[c]), id],
    );
    return rowCount > 0 ? 'saved' : 'not_found';
  } catch (err) {
    if (err?.code === '42703') return 'unavailable';
    throw err;
  }
}

export async function adminUpdateListing(propertyId, patch) {
  const id = Number.parseInt(propertyId, 10);
  if (!Number.isFinite(id)) return false;

  // A changed price goes through the engine first (lib/enginePrice.js), so
  // the engine's own copy of a WhatsApp listing cannot re-sync the old one.
  if (patch.price != null) {
    const priced = await applyPriceChange({
      propertyId: id,
      price: patch.price,
      priceOriginal: patch.priceOriginal ?? null,
      currency: patch.currency || 'USD',
      source: 'ADMIN_DASHBOARD',
    });
    if (!priced.owned) return false;
  }

  const pool = getPool();
  const client = await pool.connect();

  const COLUMNS = {
    price: 'price',
    priceOriginal: 'price_original',
    currency: 'currency',
    purpose: 'purpose',
    beds: 'beds',
    bath: 'bath',
    area: 'area',
    quartier: 'quartier',
    unitsCount: 'units_count',
    parcelleSubtype: 'parcelle_subtype',
    reference: 'reference',
    pricePeriod: 'price_period',
    depositMonths: 'deposit_months',
    advanceMonths: 'advance_months',
    commissionMonths: 'commission_months',
    categoryId: 'category_id',
    listingStatus: 'listing_status',
    soldPrice: 'sold_price',
    soldAt: 'sold_at',
    latitude: 'latitude',
    longitude: 'longitude',
    agentId: 'agent_id',
    status: 'status',
  };

  try {
    await client.query('BEGIN');

    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(COLUMNS)) {
      if (patch[key] === undefined) continue;
      values.push(patch[key]);
      sets.push(`${column} = $${values.length}`);
    }

    if (sets.length) {
      values.push(id);
      const { rowCount } = await client.query(
        `UPDATE properties SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${values.length}`,
        values,
      );
      if (rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
    }

    if (patch.title !== undefined || patch.description !== undefined || patch.commune !== undefined) {
      // property_contents may genuinely not exist for a listing (the
      // moderation queue LEFT JOINs it for exactly this reason), so this is
      // an UPDATE-then-INSERT rather than a bare UPDATE that would silently
      // save nothing.
      const address = listingAddress(patch.quartier ?? null, patch.commune ?? null);
      const { rowCount } = await client.query(
        `UPDATE property_contents
         SET title = COALESCE($1, title),
             description = COALESCE($2, description),
             address = $3,
             updated_at = NOW()
         WHERE property_id = $4 AND language_id = $5`,
        [patch.title ?? null, patch.description ?? null, address, id, CONTENT_LANGUAGE_ID],
      );
      if (rowCount === 0) {
        await client.query(
          `INSERT INTO property_contents (property_id, language_id, title, slug, address, description, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())`,
          [
            id,
            CONTENT_LANGUAGE_ID,
            patch.title || `Bien #${id}`,
            `bien-${id}`,
            address,
            patch.description || '',
            ],
        );
      }
    }

    // Commune is a property_amenities row in the 21-44 id range, not a
    // column (CLAUDE.md). DELETE-then-INSERT rather than UPDATE, because a
    // listing that never had a commune tag has no row for an UPDATE to hit —
    // the exact gap that left 6 approved listings untagged.
    if (patch.commune !== undefined) {
      await client.query(
        'DELETE FROM property_amenities WHERE property_id = $1 AND amenity_id IN (SELECT amenity_id FROM location_communes)',
        [id],
      );
      // The commune decides the city (lib/agentListings.js resolveListingLocation).
      const location = await resolveListingLocation(client, patch.commune || null);
      await client.query('UPDATE properties SET city_id = $1 WHERE id = $2', [location.cityId, id]);
      if (location.communeAmenityId) {
        await client.query(
          'INSERT INTO property_amenities (property_id, amenity_id, created_at, updated_at) VALUES ($1, $2, NOW(), NOW())',
          [id, location.communeAmenityId],
        );
      }
    }

    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Admin visibility override — the same `status` flag the agent's own
 * "Archiver" uses, reachable for any listing including ones with no agent.
 * Used for the "Suspendre" moderation action: content that is approved but
 * must come off the site right now, without rejecting it (which would tell
 * the agent it was refused) and without deleting anything.
 */
export async function adminSetListingVisible(propertyId, visible) {
  const pool = getPool();
  const { rowCount } = await pool.query(
    `UPDATE properties SET status = $1, archived_at = $2, updated_at = NOW() WHERE id = $3`,
    [visible ? 1 : 0, visible ? null : new Date(), propertyId],
  );
  return rowCount > 0;
}

/**
 * The team's answer to "is it still on the market?", for ANY approved
 * listing — the admin twin of the agent's "Faites le point" (lib/statusCheck.js
 * STATUS_WRITES `closed` / `withdrawn`) and of "Remettre en ligne"
 * (app/compte/agent/actions.js updateListingStatusAction). Same columns, same
 * effect, no agent scope: agents often never report a let or a sale, so the
 * team has to be able to say it for them.
 *
 *   closed          Loué (purpose 'rent') / Vendu (purpose 'sale'):
 *                   listing_status 'closed', sold_at (required), sold_price
 *                   ONLY when someone gave one (NULL otherwise — never
 *                   invented; benchmarks already skip a close without a
 *                   price), price_source 'ADMIN_DASHBOARD' with a price,
 *                   status 0 + archived_at — out of public search exactly
 *                   like an agent close. Whether it reads "Loué" or "Vendu"
 *                   is the listing's own `purpose`, the way every analytics
 *                   query tells them apart; no purpose, no close.
 *   unavailable     Plus disponible: the agent's "Retiré" — status 0 +
 *                   archived_at, listing_status untouched. NOT a transaction:
 *                   a 'closed' with no sale would be counted as a deal by
 *                   every let/sold analytic (agent performance, milestones,
 *                   commune reports) and that is exactly the invented fact
 *                   the rules forbid.
 *   back_on_market  undo either: a closed listing goes back to 'active' with
 *                   its sold figures cleared (they are in the audit row) and
 *                   status 1; a hidden one simply goes back to status 1.
 *
 * Moderation is untouched: only approve_status = 1 listings, and the WHERE of
 * every write restates the state the action applies to, so a stale screen
 * updates zero rows ('stale').
 */
export const ADMIN_MARKET_ACTIONS = ['closed', 'unavailable', 'back_on_market'];

const OPEN_MARKET = "COALESCE(p.listing_status, 'active') IN ('active', 'under_offer')";

/** $1 property; `close` also $2 sold_price (NULL = not given), $3 sold_at, $4 price_source, $5 purpose. */
export const ADMIN_MARKET_WRITES = {
  close: `UPDATE properties p
             SET listing_status = 'closed', sold_price = $2, sold_at = $3, price_source = $4,
                 status = 0, archived_at = NOW(), updated_at = NOW()
           WHERE p.id = $1 AND p.approve_status = 1 AND p.purpose = $5 AND ${OPEN_MARKET}
           RETURNING p.id`,
  unavailable: `UPDATE properties p SET status = 0, archived_at = NOW(), updated_at = NOW()
           WHERE p.id = $1 AND p.approve_status = 1 AND p.status = 1 AND ${OPEN_MARKET}
           RETURNING p.id`,
  reopen_closed: `UPDATE properties p
             SET listing_status = 'active', sold_price = NULL, sold_at = NULL, price_source = NULL,
                 status = 1, archived_at = NULL, updated_at = NOW()
           WHERE p.id = $1 AND p.approve_status = 1 AND p.listing_status = 'closed'
           RETURNING p.id`,
  reopen_hidden: `UPDATE properties p SET status = 1, archived_at = NULL, updated_at = NOW()
           WHERE p.id = $1 AND p.approve_status = 1 AND p.status = 0 AND ${OPEN_MARKET}
           RETURNING p.id`,
};

/** What a listing is on the market, for the admin badge and the allowed actions. */
export function adminMarketState(listing) {
  if (!listing) return null;
  if (listing.listing_status === 'closed') return listing.purpose === 'sale' ? 'sold' : listing.purpose === 'rent' ? 'let' : 'closed';
  if (Number(listing.status) !== 1) return 'off_market';
  return listing.listing_status === 'under_offer' ? 'under_offer' : 'on_market';
}

/**
 * Apply one market action to one listing.
 *
 * @param {number|string} propertyId
 * @param {{action: 'closed'|'unavailable'|'back_on_market', soldAt?: string, soldPrice?: unknown, now?: Date}} input
 * @returns {Promise<{ok: true, state: string, before: object} | {ok: false, reason: string}>}
 *   reasons: bad_action, not_found, not_approved, no_purpose, already_closed,
 *   already_off_market, already_on_market, bad_date, stale
 */
export async function adminSetMarketStatus(propertyId, { action, soldAt, soldPrice, now = new Date() } = {}) {
  if (!ADMIN_MARKET_ACTIONS.includes(action)) return { ok: false, reason: 'bad_action' };
  const id = Number.parseInt(propertyId, 10);
  if (!Number.isFinite(id)) return { ok: false, reason: 'not_found' };

  const pool = getPool();
  const { rows: current } = await pool.query(
    `SELECT p.purpose, p.approve_status, p.status, p.listing_status, p.sold_price, p.sold_at,
            p.archived_at, p.created_at
       FROM properties p WHERE p.id = $1`,
    [id],
  );
  if (!current.length) return { ok: false, reason: 'not_found' };
  const row = current[0];
  if (Number(row.approve_status) !== 1) return { ok: false, reason: 'not_approved' };
  const closed = row.listing_status === 'closed';
  const before = {
    listing_status: row.listing_status ?? null,
    status: row.status == null ? null : Number(row.status),
    sold_price: row.sold_price == null ? null : Number(row.sold_price),
    sold_at: dateOnly(row.sold_at),
  };

  let sql;
  let params = [id];
  let state;
  if (action === 'closed') {
    if (closed) return { ok: false, reason: 'already_closed' };
    if (row.purpose !== 'rent' && row.purpose !== 'sale') return { ok: false, reason: 'no_purpose' };
    const createdOn = row.created_at ? new Date(row.created_at).toISOString() : null;
    const date = validClosingDate(soldAt, createdOn, now);
    if (!date) return { ok: false, reason: 'bad_date' };
    const price = positiveAmount(soldPrice);
    sql = ADMIN_MARKET_WRITES.close;
    params = [id, price, date, price != null ? 'ADMIN_DASHBOARD' : null, row.purpose];
    state = row.purpose === 'sale' ? 'sold' : 'let';
  } else if (action === 'unavailable') {
    if (closed) return { ok: false, reason: 'already_closed' };
    if (Number(row.status) !== 1) return { ok: false, reason: 'already_off_market' };
    sql = ADMIN_MARKET_WRITES.unavailable;
    state = 'off_market';
  } else {
    if (closed) sql = ADMIN_MARKET_WRITES.reopen_closed;
    else if (Number(row.status) !== 1) sql = ADMIN_MARKET_WRITES.reopen_hidden;
    else return { ok: false, reason: 'already_on_market' };
    state = 'on_market';
  }

  const { rows } = await pool.query(sql, params);
  if (!rows.length) return { ok: false, reason: 'stale' };

  if (action === 'back_on_market' && !closed) {
    // A listing the (dormant) auto-pause hid carries auto_paused_at; statusCheck's
    // "Réactiver" clears it with the status. Best effort: the column may not exist.
    await pool.query('UPDATE properties SET auto_paused_at = NULL WHERE id = $1 AND auto_paused_at IS NOT NULL', [id])
      .catch((err) => {
        if (err?.code !== '42703') console.error(`[admin/listings] auto_paused_at clear for #${id}: ${err.message}`);
      });
  }
  return { ok: true, state, before };
}

/**
 * Listings an admin has suspended or that were archived by their agent —
 * approved content that is deliberately not on the site right now.
 *
 * A fourth moderation queue beside pending/approved/rejected, and a real
 * one: `status = 0 AND approve_status = 1` was previously invisible
 * everywhere in /admin, so a suspended listing simply disappeared from the
 * console with no way to find it again.
 */
export async function getSuspendedListings() {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT p.id, p.price, p.purpose, p.beds, p.featured_image, p.quartier, p.listing_status,
            p.archived_at, p.sold_price, p.sold_at, p.agent_id,
            pc.title, a.username AS agent_username
     FROM properties p
     LEFT JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = $1
     LEFT JOIN agents a ON a.id = p.agent_id
     WHERE p.status = 0 AND p.approve_status = 1
     ORDER BY COALESCE(p.archived_at, p.updated_at) DESC NULLS LAST`,
    [CONTENT_LANGUAGE_ID],
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
