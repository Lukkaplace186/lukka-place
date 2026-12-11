/**
 * services/db.js
 *
 * Local SQLite persistence for parsed listings.
 *
 * better-sqlite3 is synchronous by design — calls block the event loop but
 * complete in microseconds, which is far cheaper than the async overhead at this
 * write volume. Inserts happen after the webhook has already been acknowledged,
 * so nothing latency-sensitive is waiting on them.
 */

const { normaliseUtilities } = require('./utilities');
const { normaliseCommercialSpecs, isCommercialType, COMMERCIAL_SPEC_FIELDS } = require('./commercial');
const { normaliseListingDetails, DETAIL_FIELDS, BOOLEAN_DETAIL_FIELDS } = require('./listingDetails');
const { MAX_LISTING_PHOTOS, MAX_LISTING_VIDEOS, mergeCapped } = require('./listingMedia');
const crypto = require('crypto');
const path = require('path');
const Database = require('better-sqlite3');

// DB_PATH lets tests point at a scratch file instead of the real database.
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'lukka_place.db');

const db = new Database(DB_PATH);

// WAL keeps readers from blocking on the writer — needed once an admin
// dashboard reads this file while the webhook is still inserting. It is a
// persistent property of the database file, so re-applying it is a no-op.
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * Columns present since the first version of the table. These carry
 * constraints (PRIMARY KEY, NOT NULL) that SQLite cannot retrofit with
 * ALTER TABLE, so they are only ever created, never migrated.
 */
const BASE_COLUMNS = [
  ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
  ['wa_id', 'TEXT NOT NULL'],
  ['agent_name', 'TEXT'],
  ['intent', 'TEXT'],
  ['transaction_type', 'TEXT'],
  ['property_type', 'TEXT'],
  ['commune', 'TEXT'],
  ['quartier', 'TEXT'],
  ['price', 'REAL'],
  ['currency', 'TEXT'],
  ['raw_text', 'TEXT'],
  ['created_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP'],
];

/**
 * Everything added after v1. Declared once and used for BOTH the CREATE TABLE
 * (fresh databases) and the ALTER TABLE migration (databases created before
 * these columns existed) — one list, so the two paths can never drift apart.
 *
 * Every entry must be nullable with no NOT NULL constraint: that is what makes
 * it safe to add to a table that already holds rows.
 */
const EXTENDED_COLUMNS = [
  // WhatsApp message id (wamid...). Uniqueness is enforced by a unique INDEX
  // rather than a column constraint: SQLite's ALTER TABLE ADD COLUMN refuses a
  // UNIQUE column outright, so declaring it inline would break the migration
  // path for databases that already exist. A unique index is equivalent here,
  // and it treats NULLs as distinct — so rows saved without a wamid (legacy
  // rows, manual inserts) never collide with each other.
  ['wamid', 'TEXT'],
  // Every wamid that fed this listing, as a JSON array. A photo burst arrives as
  // several messages but becomes one row, so `wamid` alone would leave the
  // non-primary ids undeduplicated and a redelivery of photo #3 would create a
  // second listing.
  ['group_wamids', 'TEXT'],
  ['bedrooms', 'INTEGER'],
  ['bathrooms', 'INTEGER'],
  ['surface_area_sqm', 'REAL'],
  // Sub-classification of a 'parcelle' property_type ('maison_type_locataire' /
  // 'villa' / 'terrain_nu') — see services/openai.js's PARCELLE_SUBTYPES.
  ['parcelle_subtype', 'TEXT'],
  // "X Portes" / "Type Locataire" — a multi-unit rental compound's door count.
  ['units_count', 'INTEGER'],
  // The listing's own "Réf:"/"Référence:" code from the raw text, distinct
  // from `quartier` (a place, not an identifier).
  ['reference', 'TEXT'],
  ['price_period', 'TEXT'],
  // The three entry costs a Kinshasa listing quotes as "Garantie : 3 + 1 + 1",
  // kept as separate columns because they are separate facts: only
  // deposit_months is the refundable security deposit, and summing them into
  // it (the bug this split fixes) told renters a 3-month garantie was 5.
  // A listing quoting a single "Garantie : 3 mois" leaves the other two NULL.
  ['deposit_months', 'INTEGER'],
  ['advance_months', 'INTEGER'],
  ['commission_months', 'INTEGER'],
  // SQLite has no BOOLEAN type — stored as 0 / 1 / NULL.
  ['furnished', 'INTEGER'],
  // JSON arrays, queryable in place via json_extract() / json_each().
  ['amenities', 'TEXT'],
  // The storefront's "Caractéristiques principales" bullets, as extracted
  // from the agent's own message (services/openai.js's `features`). Kept
  // separate from `amenities`: that one is a flat equipment vocabulary used
  // for matching, this one is reader-facing prose and can carry a fact no
  // equipment word covers ("eau et électricité 24h/24"). Synced to
  // `properties.features` (text[]) by services/postgres.js.
  ['features', 'TEXT'],
  // Kinshasa utility codes (services/utilities.js), JSON text — what the
  // agent's own message states about SNEL, water, security and access.
  ['utilities', 'TEXT'],
  // The city the listing is in (services/cities.js) — the commune's city, else
  // the city the agent named. NULL on every row predating other cities, and
  // still NULL for a listing nothing places: both read as Kinshasa.
  ['city', 'TEXT'],
  // Commercial-space specs (services/commercial.js) — NULL unless the
  // listing is an office / shop / warehouse / building AND the agent said
  // so. Booleans as 0 / 1 / NULL, like `furnished`.
  ['office_count', 'INTEGER'],
  ['floor_level', 'INTEGER'],
  ['road_frontage', 'INTEGER'],
  ['truck_access', 'INTEGER'],
  // Practical details (services/listingDetails.js) — NULL unless stated.
  // Booleans as 0 / 1 / NULL. plot_area_m2 is derived from plot_dimensions.
  ['households_count', 'INTEGER'],
  ['landlord_on_site', 'INTEGER'],
  // toilet_location / shower_location were added and dropped the same day
  // (2026-10-22); a database that has them keeps two unused columns.
  ['has_generator', 'INTEGER'],
  ['has_pool', 'INTEGER'],
  ['has_gym', 'INTEGER'],
  ['has_solar', 'INTEGER'],
  ['electricity_meter', 'TEXT'],
  ['plot_dimensions', 'TEXT'],
  ['plot_area_m2', 'REAL'],
  ['installments_available', 'INTEGER'],
  ['installment_terms', 'TEXT'],
  // The fiche pratique (services/practicalFacts.js): the agent's one-tap
  // answers on WhatsApp after "OK". NULL = not answered. visit_fee 0 / 1.
  ['power_supply', 'TEXT'],
  ['water_supply', 'TEXT'],
  ['rainy_access', 'TEXT'],
  ['visit_fee', 'INTEGER'],
  ['practical_answered_at', 'TEXT'],
  ['summary_fr', 'TEXT'],
  // The public description in estate-agent prose (services/listingDescription.js,
  // 2026-12-02), with the hash of the facts it was written from: a re-sync
  // with the same facts reuses it, a correction writes it again. NULL = not
  // written; the sync then publishes summary_fr.
  ['public_description', 'TEXT'],
  ['public_description_hash', 'TEXT'],
  ['public_description_at', 'TEXT'],
  ['missing_fields', 'TEXT'],
  // Complete aiParser output, so no future field is ever lost to the schema.
  ['parsed_json', 'TEXT'],
  // Web paths of downloaded photos (services/mediaStorage.js), as a JSON array —
  // same pattern as amenities/missing_fields. Populated once the images survive
  // the Chakra download; a caption-only listing simply has an empty array.
  ['photos', 'TEXT'],
  // Web paths of downloaded videos (services/listingMedia.js), JSON array like
  // `photos`. A listing needs one photo OR one video before it can publish.
  ['videos', 'TEXT'],
  // Multi-turn confirmation state: a freshly extracted listing starts here and
  // waits for the agent to reply 'OK'/'Oui' before it counts as published. See
  // findLatestPendingListing / publishListing / applyListingCorrection below.
  ['status', "TEXT DEFAULT 'pending_confirmation'"],
  // Unused: an earlier sync attempt (services/mysql.js) targeted the wrong
  // database entirely and was removed. Left in place rather than dropped —
  // this table only ever gains columns, never loses them. See
  // remote_property_id below for the column actually in use.
  ['mysql_property_id', 'INTEGER'],
  // Supabase Postgres `properties.id` once this listing has been synced
  // there (services/postgres.js) — lets a later re-sync UPDATE instead of
  // inserting a duplicate row on the website's side.
  ['remote_property_id', 'INTEGER'],
  // Supabase `agents.id` this listing was attributed to at intake, because the
  // sender's number matched a phone-verified agent account (see
  // services/agentOnboarding.js's identifySender). A local RECORD of that
  // recognition, not the source of truth: services/postgres.js's
  // syncListingToPostgres still resolves attribution live against `agents` at
  // publish time, so an account verified between intake and publication is
  // picked up rather than frozen at whatever was true when the message
  // arrived. NULL means "the sender was not a recognised agent" — never
  // "unknown", since the lookup runs on every inbound listing.
  ['agent_id', 'INTEGER'],
  // Multi-unit buildings. One WhatsApp paste can describe several distinct
  // apartment layouts in ONE building ("3 ch 1500$, 3 ch 900$, 2 ch 600$").
  // Each layout becomes its own listing row — so it is independently
  // searchable and priced — and every row from the same paste shares this id,
  // which is what lets the map draw ONE building pin instead of N markers
  // stacked on the same coordinate. NULL for the ordinary single-unit case,
  // which is almost every listing. TEXT because SQLite has no UUID type; the
  // value is a real crypto.randomUUID(), so it stays valid when it reaches
  // Postgres (properties.parent_building_id, uuid) unchanged.
  ['parent_building_id', 'TEXT'],
  // Set when an agent has told us a listing is loué/vendu and we have asked
  // what price it went for. A numeric reply while this is set upgrades the
  // property from 'under_offer' to 'closed' WITH a real sold_price — see
  // services/postgres.js markPropertySold and the invariant it protects.
  // ISO timestamp so a stale ask (nobody answered, days passed) can expire
  // instead of catching an unrelated number weeks later.
  ['awaiting_sale_price_at', 'TEXT'],
  // A publish whose Postgres sync has not finished yet (publishListing): set
  // when it starts, cleared once the row AND its photos are on the site. A
  // restart in between (2026-11-25: #1442–1445, engine restarted 5 s after
  // "Tout publier", every photo lost) leaves it set, and the
  // `listing-sync-retry` job runs the sync again. `sync_pending_first` = the
  // interrupted sync was the first one (the moderation alert is still owed);
  // `sync_attempts` stops a listing that always fails after a few tries.
  ['sync_pending_at', 'TEXT'],
  ['sync_pending_first', 'INTEGER'],
  ['sync_attempts', 'INTEGER DEFAULT 0'],
];

const ALL_COLUMNS = [...BASE_COLUMNS, ...EXTENDED_COLUMNS];

db.exec(`
  CREATE TABLE IF NOT EXISTS listings (
    ${ALL_COLUMNS.map(([name, type]) => `${name} ${type}`).join(',\n    ')}
  );
`);

/**
 * Bring a pre-existing table up to the current schema.
 *
 * SQLite's ALTER TABLE ADD COLUMN is cheap (metadata only — it does not rewrite
 * existing rows) and non-destructive: old rows simply read NULL for the new
 * column. Adding a column that already exists is an error rather than a no-op,
 * so check table_info first. Idempotent — a no-op on an up-to-date database.
 */
function migrate() {
  const existing = new Set(
    db.prepare('PRAGMA table_info(listings)').all().map((column) => column.name),
  );

  // One-off rename, pre-dating the commune/quartier taxonomy (kinshasa_locations.json):
  // this column held the exact same "finer landmark within a commune" data under
  // the English name. SQLite's RENAME COLUMN preserves every existing row.
  if (existing.has('neighborhood') && !existing.has('quartier')) {
    db.exec('ALTER TABLE listings RENAME COLUMN neighborhood TO quartier');
    existing.delete('neighborhood');
    existing.add('quartier');
    console.log('[db] schema migrated — renamed column neighborhood -> quartier');
  }

  const missing = EXTENDED_COLUMNS.filter(([name]) => !existing.has(name));
  if (missing.length === 0) {
    return [];
  }

  // All-or-nothing: a half-migrated table would break the prepared INSERT below.
  db.transaction(() => {
    for (const [name, type] of missing) {
      db.exec(`ALTER TABLE listings ADD COLUMN ${name} ${type}`);
    }
  })();

  const added = missing.map(([name]) => name);
  console.log(`[db] schema migrated — added column(s): ${added.join(', ')}`);
  return added;
}

migrate();

// Pre-dates the commune/quartier taxonomy — same column, new requested index
// name. DROP+CREATE rather than a second redundant index on the same column.
db.exec('DROP INDEX IF EXISTS idx_listings_commune');

db.exec(`
  CREATE UNIQUE INDEX IF NOT EXISTS idx_listings_wamid ON listings (wamid);

  CREATE INDEX IF NOT EXISTS idx_listings_wa_id      ON listings (wa_id);
  CREATE INDEX IF NOT EXISTS idx_listings_created_at ON listings (created_at);
  CREATE INDEX IF NOT EXISTS idx_commune             ON listings (commune);
  CREATE INDEX IF NOT EXISTS idx_quartier            ON listings (quartier);
  CREATE INDEX IF NOT EXISTS idx_listings_price      ON listings (price);
  CREATE INDEX IF NOT EXISTS idx_listings_bedrooms   ON listings (bedrooms);
  CREATE INDEX IF NOT EXISTS idx_listings_wa_status  ON listings (wa_id, status);
  CREATE INDEX IF NOT EXISTS idx_listings_remote_property_id ON listings (remote_property_id);
  CREATE INDEX IF NOT EXISTS idx_listings_parent_building_id ON listings (parent_building_id);
`);

// ---------------------------------------------------------------------------
// Kinshasa location master data — commune/quartier reference tables.
//
// Denormalised copies of the resolved names still live directly on `listings`
// (commune/quartier columns above) since that is this table's existing
// pattern throughout; these two tables exist as the queryable, canonical
// source the fuzzy resolver (services/locations.js) and any future admin UI
// validate against, not as a foreign-key constraint on `listings` — an agent's
// raw text is free-form and a name outside the list must still be storable.
// ---------------------------------------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS communes (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
  );

  CREATE TABLE IF NOT EXISTS quartiers (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    commune_id INTEGER NOT NULL REFERENCES communes (id),
    name       TEXT NOT NULL,
    UNIQUE (commune_id, name)
  );

  CREATE INDEX IF NOT EXISTS idx_quartiers_commune_id ON quartiers (commune_id);
`);

/**
 * Load kinshasa_locations.json into the `communes` / `quartiers` tables, once.
 * Idempotent: a populated `communes` table means this has already run, so a
 * restart never re-seeds or duplicates rows.
 */
function seedLocations() {
  // Additive (2026-10-20): a database seeded with Kinshasa alone gets the other
  // cities' communes (drc_locations.json) on its next start; a commune already
  // on file is never re-inserted or touched.
  const existing = new Set(db.prepare('SELECT name FROM communes').all().map((r) => r.name));

  const { LOCATIONS } = require('./locations');
  const insertCommune = db.prepare('INSERT INTO communes (name) VALUES (?)');
  const insertQuartier = db.prepare('INSERT INTO quartiers (commune_id, name) VALUES (?, ?)');

  const communeCount = db.transaction(() => {
    let communes = 0;
    for (const [commune, quartiers] of Object.entries(LOCATIONS)) {
      if (existing.has(commune)) continue;
      const { lastInsertRowid: communeId } = insertCommune.run(commune);
      communes += 1;
      for (const quartier of quartiers) {
        insertQuartier.run(communeId, quartier);
      }
    }
    return communes;
  })();

  if (communeCount) console.log(`[db] seeded ${communeCount} communes / quartiers (kinshasa_locations.json, drc_locations.json)`);
}

seedLocations();

// ---------------------------------------------------------------------------
// Value coercion
//
// better-sqlite3 only binds numbers, bigints, strings, buffers and null — it
// throws on undefined, booleans, arrays and objects, all of which the parser
// produces routinely. Everything below funnels values into a bindable type.
// ---------------------------------------------------------------------------

/** Absent or blank -> NULL. */
function toNullable(value) {
  return value === undefined || value === null || value === '' ? null : value;
}

/** Numeric, or NULL. Tolerates the model returning a numeric string. */
function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Whole number, or NULL — for bedrooms/bathrooms/deposit_months. */
function toInteger(value) {
  const number = toNumber(value);
  return number === null ? null : Math.round(number);
}

/** true/false -> 1/0, anything absent -> NULL (distinct from "not furnished"). */
function toSqliteBool(value) {
  if (value === undefined || value === null || value === '') return null;
  return value ? 1 : 0;
}

/**
 * Arrays -> JSON text. Strings pass through so a caller can hand over
 * pre-serialised JSON or a plain comma-separated list.
 */
function toJsonText(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value === '' ? null : value;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/**
 * The four commercial-space columns for an insert, already gated on the
 * listing's property_type (services/commercial.js): a residential listing
 * stores NULL in all four whatever the extraction returned.
 */
/**
 * The practical-detail columns for an insert (services/listingDetails.js),
 * gated on the listing's kind. `furnished` keeps its own column above.
 */
function detailColumns(listingData) {
  const details = normaliseListingDetails(listingData, {
    propertyType: listingData.property_type ?? null,
    parcelleSubtype: listingData.parcelle_subtype ?? null,
    transactionType: listingData.transaction_type ?? null,
  });
  const out = {};
  for (const field of DETAIL_FIELDS) {
    if (field === 'furnished') continue;
    out[field] = BOOLEAN_DETAIL_FIELDS.includes(field) ? toSqliteBool(details[field]) : details[field];
  }
  return out;
}

function commercialColumns(listingData) {
  const specs = normaliseCommercialSpecs(listingData, listingData.property_type ?? null);
  return {
    office_count: specs.office_count,
    floor_level: specs.floor_level,
    road_frontage: toSqliteBool(specs.road_frontage),
    truck_access: toSqliteBool(specs.truck_access),
  };
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Prepared once and reused — re-preparing per insert would re-parse the SQL on
 * every message.
 */
const INSERT_FIELDS = ALL_COLUMNS.map(([name]) => name).filter(
  (name) => name !== 'id' && name !== 'created_at',
);

const insertListingStmt = db.prepare(`
  INSERT INTO listings (${INSERT_FIELDS.join(', ')})
  VALUES (${INSERT_FIELDS.map((name) => `@${name}`).join(', ')})
`);

/**
 * Persist one parsed listing.
 *
 * Idempotent when a `wamid` is supplied: a redelivered message hits the unique
 * index and returns the row already on file instead of inserting a second copy.
 *
 * @param {Object} listingData  Result of `aiParser.parseListing()`.
 * @param {Object} senderInfo
 * @param {string} senderInfo.waId        Sender's WhatsApp id (E.164, no '+').
 * @param {string} [senderInfo.wamid]     Inbound message id, for deduplication.
 * @param {string[]} [senderInfo.groupWamids] Every wamid merged into this row.
 * @param {string} [senderInfo.agentName] WhatsApp profile name.
 * @param {string} [senderInfo.rawText]   Original message text / image caption.
 * @param {string} [senderInfo.status]    Defaults to 'pending_confirmation' — every
 *        new listing waits for the agent's 'OK' before it counts as published.
 * @param {string[]} [senderInfo.photos]  Web paths of downloaded photos (services/mediaStorage.js).
 * @param {string[]} [senderInfo.videos]  Web paths of downloaded videos (mediaStorage.persistVideos).
 * @param {number} [senderInfo.agentId]   Supabase `agents.id` when the sender is a
 *        recognised, phone-verified agent. Usually set after the fact by
 *        attributeListingToAgent() instead — the recognition lookup is a
 *        Postgres round trip that must never delay storing the listing.
 * @returns {{id: number, createdAt: string, duplicate: boolean}}
 *          `duplicate` is true when this wamid was already stored; `id` then
 *          points at the existing row.
 */
function saveListing(listingData, senderInfo = {}) {
  const {
    waId, wamid, groupWamids, agentName, rawText, status, photos, videos, agentId, parentBuildingId,
  } = senderInfo;
  const keptPhotos = mergeCapped([], Array.isArray(photos) ? photos : [], MAX_LISTING_PHOTOS);
  const keptVideos = mergeCapped([], Array.isArray(videos) ? videos : [], MAX_LISTING_VIDEOS);

  if (!waId) {
    throw new Error('saveListing requires senderInfo.waId');
  }
  if (!listingData) {
    throw new Error('saveListing requires listingData');
  }

  let info;
  try {
    info = insertListingStmt.run({
      wa_id: String(waId),
      wamid: toNullable(wamid),
      group_wamids: toJsonText(
        Array.isArray(groupWamids) && groupWamids.length ? groupWamids : undefined,
      ),
      agent_name: toNullable(agentName),
      intent: toNullable(listingData.intent),
      transaction_type: toNullable(listingData.transaction_type),
      property_type: toNullable(listingData.property_type),
      commune: toNullable(listingData.commune),
      quartier: toNullable(listingData.quartier),
      city: toNullable(listingData.city),
      price: toNumber(listingData.price),
      currency: toNullable(listingData.currency),
      raw_text: toNullable(rawText),

      bedrooms: toInteger(listingData.bedrooms),
      bathrooms: toInteger(listingData.bathrooms),
      surface_area_sqm: toNumber(listingData.surface_area_sqm),
      parcelle_subtype: toNullable(listingData.parcelle_subtype),
      units_count: toInteger(listingData.units_count),
      reference: toNullable(listingData.reference),
      price_period: toNullable(listingData.price_period),
      deposit_months: toInteger(listingData.deposit_months),
      advance_months: toInteger(listingData.advance_months),
      commission_months: toInteger(listingData.commission_months),
      furnished: toSqliteBool(listingData.furnished),
      amenities: toJsonText(listingData.amenities),
      features: toJsonText(listingData.features),
      utilities: toJsonText(normaliseUtilities(listingData.utilities)),
      ...commercialColumns(listingData),
      ...detailColumns(listingData),
      summary_fr: toNullable(listingData.summary_fr),
      public_description: null,
      public_description_hash: null,
      public_description_at: null,
      missing_fields: toJsonText(listingData.missing_fields),
      parsed_json: toJsonText(listingData),
      status: toNullable(status) || 'pending_confirmation',
      photos: toJsonText(keptPhotos.length ? keptPhotos : undefined),
      videos: toJsonText(keptVideos.length ? keptVideos : undefined),
      mysql_property_id: null,
      // Set once services/postgres.js commits the row — see publishListing.
      remote_property_id: null,
      agent_id: toInteger(agentId),
      // Set only for a unit belonging to a multi-unit building — see
      // expandAndPublishListing. NULL for every ordinary listing.
      parent_building_id: toNullable(parentBuildingId),
      awaiting_sale_price_at: null,
      // The fiche pratique is asked after "OK" (services/practicalFacts.js).
      power_supply: null,
      water_supply: null,
      rainy_access: null,
      visit_fee: null,
      practical_answered_at: null,
      // Set by publishListing, never at intake.
      sync_pending_at: null,
      sync_pending_first: null,
      sync_attempts: 0,
    });
  } catch (err) {
    // Match only the wamid collision. A blanket INSERT OR IGNORE would also
    // swallow genuine failures (a NULL wa_id, a corrupt file) as silent no-ops.
    const isDuplicateWamid =
      err.code === 'SQLITE_CONSTRAINT_UNIQUE' && String(err.message).includes('listings.wamid');

    if (!isDuplicateWamid) {
      throw err;
    }

    const existing = db
      .prepare('SELECT id, created_at FROM listings WHERE wamid = ?')
      .get(String(wamid));

    return { id: existing.id, createdAt: existing.created_at, duplicate: true };
  }

  const id = Number(info.lastInsertRowid);
  const { created_at: createdAt } = db
    .prepare('SELECT created_at FROM listings WHERE id = ?')
    .get(id);

  return { id, createdAt, duplicate: false };
}

/**
 * Save the `extracted_data` object returned by services/openai.js.
 *
 * A thin adapter over `saveListing` with the argument order the Chakra pipeline
 * uses. Field names already match the table, so nothing is remapped here —
 * `saveListing` does the null/boolean/JSON coercion.
 *
 * @param {Object} extractedData  `extracted_data` from openai.parseMessage().
 * @param {string} senderPhone    Agent's number (E.164, no '+').
 * @param {Object} [extra]
 * @param {string} [extra.wamid]        Inbound message id, for deduplication.
 * @param {string[]} [extra.groupWamids] Every wamid merged into this listing.
 * @param {string} [extra.agentName]    Sender's display name, if the provider sends one.
 * @param {string} [extra.rawText]      Original message text.
 * @param {string[]} [extra.photos]     Web paths of downloaded photos (services/mediaStorage.js).
 * @param {number} [extra.agentId]      Supabase `agents.id`, when already known.
 * @returns {{id: number, createdAt: string, duplicate: boolean}}
 */
function insertListing(extractedData, senderPhone, extra = {}) {
  if (!extractedData) {
    throw new Error('insertListing requires extractedData');
  }
  if (!senderPhone) {
    throw new Error('insertListing requires senderPhone');
  }

  return saveListing(extractedData, {
    waId: senderPhone,
    wamid: extra.wamid,
    groupWamids: extra.groupWamids,
    agentName: extra.agentName,
    rawText: extra.rawText,
    status: extra.status,
    photos: extra.photos,
    videos: extra.videos,
    agentId: extra.agentId,
  });
}

/**
 * Record that this listing arrived from a recognised, phone-verified agent.
 *
 * Called from routes/webhook.js just after the row is inserted rather than
 * being passed into insertListing, so the Postgres lookup behind the
 * recognition can never delay — or, when Postgres is unreachable, prevent —
 * storing the listing itself.
 *
 * Only ever fills a blank (`agent_id IS NULL`): an attribution already on the
 * row is left alone, so a correction or a redelivery can never silently move
 * a listing from one agent to another.
 *
 * @param {number} id
 * @param {number} agentId Supabase `agents.id`.
 * @returns {boolean} True when this call is what set the attribution.
 */
function attributeListingToAgent(id, agentId) {
  const numericAgentId = toInteger(agentId);
  if (id == null || numericAgentId == null) return false;

  const info = db
    .prepare('UPDATE listings SET agent_id = ? WHERE id = ? AND agent_id IS NULL')
    .run(numericAgentId, id);

  return info.changes > 0;
}

/**
 * The SQLite half of claiming a number's listings for its agent
 * (services/adminAgentAccounts.js): every row filed under this wa_id that no
 * agent holds yet. Same fill-a-blank rule as attributeListingToAgent, so a
 * listing already attributed never moves. Group captures are filed under the
 * poster's number, so they are claimed here too.
 *
 * @returns {number} rows stamped
 */
function attributeListingsForWaId(waId, agentId) {
  const numericAgentId = toInteger(agentId);
  if (!waId || numericAgentId == null) return 0;
  return db
    .prepare('UPDATE listings SET agent_id = ? WHERE wa_id = ? AND agent_id IS NULL')
    .run(numericAgentId, String(waId)).changes;
}

/**
 * Has this WhatsApp message already been stored as a listing?
 *
 * Checks the primary `wamid` and the `group_wamids` array, so any message from a
 * merged photo burst counts as already processed — not just the first one.
 *
 * Used as a cheap pre-flight check so a redelivery never reaches the model. The
 * unique index on `wamid` is the actual guarantee; this is the cost saver.
 *
 * @param {string} wamid
 * @returns {{id: number, created_at: string}|undefined} The existing row, if any.
 */
function findByWamid(wamid) {
  if (!wamid) return undefined;
  const id = String(wamid);

  const direct = db.prepare('SELECT id, created_at FROM listings WHERE wamid = ?').get(id);
  if (direct) return direct;

  // json_each errors on a non-JSON value, so screen out rows without a group.
  return db
    .prepare(
      `SELECT l.id, l.created_at
       FROM listings l, json_each(l.group_wamids)
       WHERE l.group_wamids IS NOT NULL AND json_each.value = ?
       LIMIT 1`,
    )
    .get(id);
}

// ---------------------------------------------------------------------------
// Multi-turn confirmation
//
// A listing is extracted and saved as 'pending_confirmation' immediately, then
// waits for the agent to reply. 'OK'/'Oui' publishes it as-is; anything else is
// treated as a correction and merged into the same row, so a back-and-forth
// never produces more than one row per listing.
// ---------------------------------------------------------------------------

/**
 * The most recent listing from this sender that is still awaiting 'OK'.
 *
 * @param {string} waId
 * @returns {Object|undefined}
 */
function findLatestPendingListing(waId) {
  if (!waId) return undefined;
  return parseRow(
    db
      .prepare(
        // A post captured in a WhatsApp group is filed under its poster's
        // number, but they never sent it to us: it is never "their draft",
        // or their next message would be read as a correction of it.
        `SELECT * FROM listings
         WHERE wa_id = ? AND status = 'pending_confirmation'
           AND COALESCE(CASE WHEN json_valid(parsed_json) THEN json_extract(parsed_json, '$.source') END, '') <> 'whatsapp-group'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(String(waId)),
  );
}

/**
 * Set a draft aside as a customer's message (2026-11-10): a screenshot a
 * customer sent, not a property they offer. Status 'customer_message' is
 * outside every query that reads drafts or publishes them (pending,
 * auto-submit, publish), so it never reaches moderation; the row and its
 * photos stay on file. Only a draft still pending moves.
 *
 * @returns {boolean} whether the draft was set aside
 */
function setDraftAsideAsCustomerMessage(id, reason = null) {
  const info = db
    .prepare(
      `UPDATE listings
          SET status = 'customer_message',
              parsed_json = json_set(CASE WHEN json_valid(parsed_json) THEN parsed_json ELSE '{}' END,
                                     '$.set_aside_reason', ?, '$.set_aside_at', datetime('now'))
        WHERE id = ? AND status = 'pending_confirmation'`,
    )
    .run(reason, Number(id));
  return info.changes > 0;
}

/** Forget an open onboarding question (the sender turned out to be a customer). */
function clearOnboardingSession(waId) {
  return db.prepare("DELETE FROM agent_onboarding WHERE wa_id = ? AND state = 'AWAITING_NAME'").run(String(waId)).changes > 0;
}

/**
 * Mark a listing published. Idempotent — publishing an already-published
 * listing just leaves it published.
 *
 * Also fires the Supabase Postgres sync (services/postgres.js) so the
 * listing reaches the website's admin approval queue. That sync is
 * fire-and-forget — awaited here only long enough to kick off, never
 * blocking the caller — so a Supabase outage can never delay the WhatsApp
 * confirmation the agent is waiting on. Required lazily so a test that never
 * publishes anything never even loads pg.
 *
 * @param {number} id
 * @returns {boolean} Whether a row was found and updated.
 */
function publishListing(id) {
  const info = db.prepare(`UPDATE listings SET status = 'published' WHERE id = ?`).run(id);
  const published = info.changes > 0;

  if (published) {
    const row = getListing(id);
    const firstSync = !row?.remote_property_id;
    db.prepare(`UPDATE listings SET sync_pending_at = datetime('now'), sync_pending_first = ?, sync_attempts = 0 WHERE id = ?`)
      .run(firstSync ? 1 : 0, id);
    runPublishSync(row, firstSync);
  }

  return published;
}

/** Interrupted syncs wait this long before a retry, and are tried this many times. */
const SYNC_RETRY_AFTER_MINUTES = 10;
const SYNC_MAX_ATTEMPTS = 3;

/**
 * The Postgres sync of a published listing, fire-and-forget. The property id
 * is stored the moment its row commits (`onCommitted`), and `sync_pending_at`
 * is cleared only once the photos are on the site too, so a sync a restart
 * cut short is found and finished by retryInterruptedSyncs.
 */
function runPublishSync(row, firstSync) {
  const id = row.id;
  const report = {};
  return require('./postgres')
    .syncListingToPostgres(row, {
      report,
      onCommitted: (remotePropertyId) => {
        db.prepare('UPDATE listings SET remote_property_id = ? WHERE id = ?').run(remotePropertyId, id);
      },
    })
    .then((remotePropertyId) => {
      if (!remotePropertyId) return;
      db.prepare('UPDATE listings SET remote_property_id = ? WHERE id = ?').run(remotePropertyId, id);
      // Photos sent but none stored (a Storage failure): left pending for a
      // retry. The first-sync alert goes out below either way, so a retry
      // never sends it again (sync_pending_first = 0).
      const photosMissing = report.photosExpected > 0 && !report.photosUploaded;
      if (photosMissing) {
        db.prepare('UPDATE listings SET sync_pending_first = 0 WHERE id = ?').run(id);
      } else {
        db.prepare('UPDATE listings SET sync_pending_at = NULL, sync_pending_first = NULL WHERE id = ?').run(id);
      }
      // A new row in the approval queue: tell the owners, with the link
      // (services/moderationAlerts.js). Never on a re-sync.
      if (firstSync) require('./moderationAlerts').alertForEngineRow(row, remotePropertyId);
      // A post captured in a WhatsApp group: where it came from and who
      // posted it, as a console note for the moderator (services/groupRelay.js).
      if (firstSync && row.parsed_json?.source === 'whatsapp-group') {
        require('./groupRelay').addSourceNote(row, remotePropertyId);
      }
    })
    .catch((err) => {
      console.error(`[postgres] sync failed for listing #${id}: ${err.message}`);
    });
}

/**
 * Finish the syncs a restart (or a failed photo upload) cut short: published
 * listings whose sync started more than SYNC_RETRY_AFTER_MINUTES ago and never
 * finished, at most SYNC_MAX_ATTEMPTS times each. The property row is UPDATEd
 * (its id was stored when it committed) and the photos uploaded again, which
 * is safe: the object names hash the photo, uploads are upserts. Scheduler job
 * `listing-sync-retry`.
 *
 * @returns {Promise<number>} how many listings were retried
 */
async function retryInterruptedSyncs() {
  const rows = db.prepare(
    `SELECT id, sync_pending_first FROM listings
      WHERE status = 'published' AND sync_pending_at IS NOT NULL
        AND sync_pending_at <= datetime('now', ?)
        AND COALESCE(sync_attempts, 0) < ?
      ORDER BY id LIMIT 20`,
  ).all(`-${SYNC_RETRY_AFTER_MINUTES} minutes`, SYNC_MAX_ATTEMPTS);
  for (const { id, sync_pending_first: first } of rows) {
    db.prepare(`UPDATE listings SET sync_attempts = COALESCE(sync_attempts, 0) + 1, sync_pending_at = datetime('now') WHERE id = ?`).run(id);
    const row = getListing(id);
    console.log(`[sync-retry] listing #${id}: sync did not finish, running it again (property #${row.remote_property_id || 'new'})`);
    // One at a time: each can upload up to 20 photos.
    await runPublishSync(row, first === 1);
  }
  return rows.length;
}

/** Listing fields a correction message may overwrite. Never `id`/`wa_id`/`status`. */
const CORRECTABLE_FIELDS = [
  // agent_name is correctable so "ce n'est pas mon compte, je m'appelle X" lands
  // on the draft. Only ever fills or replaces — the null/empty skip below means
  // a correction that says nothing about identity can never blank it.
  'agent_name',
  'intent', 'transaction_type', 'property_type', 'parcelle_subtype', 'city', 'commune', 'quartier',
  'price', 'currency', 'price_period', 'deposit_months', 'advance_months',
  'commission_months', 'bedrooms', 'bathrooms',
  'surface_area_sqm', 'units_count', 'furnished', 'amenities', 'features', 'utilities', 'reference',
  'office_count', 'floor_level', 'road_frontage', 'truck_access',
  'households_count', 'landlord_on_site', 'electricity_meter', 'has_generator', 'has_pool', 'has_gym', 'has_solar',
  'plot_dimensions', 'installments_available', 'installment_terms',
  'summary_fr', 'missing_fields',
];

const CORRECTABLE_COERCERS = {
  price: toNumber,
  bedrooms: toInteger,
  bathrooms: toInteger,
  surface_area_sqm: toNumber,
  units_count: toInteger,
  deposit_months: toInteger,
  advance_months: toInteger,
  commission_months: toInteger,
  furnished: toSqliteBool,
  amenities: toJsonText,
  features: toJsonText,
  utilities: (value) => toJsonText(normaliseUtilities(value)),
  office_count: (value) => normaliseCommercialSpecs({ office_count: value }).office_count,
  floor_level: (value) => normaliseCommercialSpecs({ floor_level: value }).floor_level,
  road_frontage: (value) => toSqliteBool(normaliseCommercialSpecs({ road_frontage: value }).road_frontage),
  truck_access: (value) => toSqliteBool(normaliseCommercialSpecs({ truck_access: value }).truck_access),
  households_count: (value) => normaliseListingDetails({ households_count: value }).households_count,
  landlord_on_site: (value) => toSqliteBool(normaliseListingDetails({ landlord_on_site: value }).landlord_on_site),
  has_generator: (value) => toSqliteBool(normaliseListingDetails({ has_generator: value }).has_generator),
  has_pool: (value) => toSqliteBool(normaliseListingDetails({ has_pool: value }).has_pool),
  has_gym: (value) => toSqliteBool(normaliseListingDetails({ has_gym: value }).has_gym),
  has_solar: (value) => toSqliteBool(normaliseListingDetails({ has_solar: value }).has_solar),
  electricity_meter: (value) => normaliseListingDetails({ electricity_meter: value }).electricity_meter,
  plot_dimensions: (value) => normaliseListingDetails({ plot_dimensions: value }).plot_dimensions,
  installments_available: (value) => toSqliteBool(normaliseListingDetails({ installments_available: value }).installments_available),
  installment_terms: (value) => normaliseListingDetails({ installment_terms: value }).installment_terms,
  missing_fields: toJsonText,
};

/**
 * Merge a follow-up message into an already-pending listing instead of
 * inserting a new row. Only fields the correction actually mentions are
 * overwritten — a message that only says "4 chambres" must not null out the
 * commune, price, etc. already on file.
 *
 * @param {number} id                Existing listing id (must be pending).
 * @param {Object} extractedData     `extracted_data` from a fresh parseMessage() call
 *                                    on the correction text.
 * @param {string} [rawText]         The correction message itself, appended to raw_text.
 * @param {string[]} [extraWamids]   Wamid(s) of the correction message, folded into
 *                                    group_wamids so a redelivery is recognised.
 * @param {string[]} [newPhotos]     Web paths of any newly downloaded photos —
 *                                    appended to the existing set, never replacing it.
 * @param {string[]} [newVideos]     Same for videos.
 * @returns {Object} The updated, parsed row.
 */
function applyListingCorrection(id, extractedData, rawText, extraWamids = [], newPhotos = [], newVideos = []) {
  const existing = getListing(id);
  if (!existing) {
    throw new Error(`applyListingCorrection: listing #${id} not found`);
  }

  const sets = [];
  const params = { id };

  for (const field of CORRECTABLE_FIELDS) {
    const value = extractedData?.[field];
    if (value === undefined || value === null || value === '') continue;
    const coerce = CORRECTABLE_COERCERS[field] || toNullable;
    const coerced = coerce(value);
    // An out-of-range commercial spec ("étage 400") is dropped, not written
    // over the value on file as NULL.
    if (coerced === null && (COMMERCIAL_SPEC_FIELDS.includes(field) || DETAIL_FIELDS.includes(field))) continue;
    sets.push(`${field} = @${field}`);
    params[field] = coerced;
  }
  // A landmark the location tidy moved out of the quartier into the reference
  // (routes/webhook.js, services/locations.js tidyListingLocation) leaves the
  // quartier empty — the one null a correction writes, and only when it says so.
  if (extractedData?.quartier_cleared === true && !extractedData.quartier && existing.quartier) {
    sets.push('quartier = @quartier');
    params.quartier = null;
  }
  // The plot's area follows its dimensions, never the model.
  if (params.plot_dimensions !== undefined) {
    sets.push('plot_area_m2 = @plot_area_m2');
    params.plot_area_m2 = normaliseListingDetails({ plot_dimensions: params.plot_dimensions }).plot_area_m2;
  }

  // A correction that turns a shop into an apartment leaves no shop specs
  // behind: the four columns only ever describe a commercial listing.
  const effectiveType = params.property_type !== undefined ? params.property_type : existing.property_type;
  if (!isCommercialType(effectiveType)) {
    for (const field of COMMERCIAL_SPEC_FIELDS) {
      if (existing[field] === null && params[field] === undefined) continue;
      if (!sets.includes(`${field} = @${field}`)) sets.push(`${field} = @${field}`);
      params[field] = null;
    }
  }

  if (rawText) {
    sets.push('raw_text = @raw_text');
    params.raw_text = [existing.raw_text, rawText].filter(Boolean).join('\n');
  }

  const mergedGroupWamids = Array.from(
    new Set([...(existing.group_wamids || []), ...extraWamids.filter(Boolean)]),
  );
  if (mergedGroupWamids.length) {
    sets.push('group_wamids = @group_wamids');
    params.group_wamids = toJsonText(mergedGroupWamids);
  }

  // Capped (services/listingMedia.js): photos past the 20th are not kept.
  const mergedPhotos = mergeCapped(existing.photos, newPhotos, MAX_LISTING_PHOTOS);
  if (mergedPhotos.length) {
    sets.push('photos = @photos');
    params.photos = toJsonText(mergedPhotos);
  }
  const mergedVideos = mergeCapped(existing.videos, newVideos, MAX_LISTING_VIDEOS);
  if (mergedVideos.length > (existing.videos || []).length) {
    sets.push('videos = @videos');
    params.videos = toJsonText(mergedVideos);
  }

  if (extractedData) {
    sets.push('parsed_json = @parsed_json');
    params.parsed_json = toJsonText({ ...(existing.parsed_json || {}), ...extractedData });
  }

  if (sets.length) {
    db.prepare(`UPDATE listings SET ${sets.join(', ')} WHERE id = @id`).run(params);
  }

  return getListing(id);
}

/**
 * How long after publication an agent can still correct a listing by replying
 * in the same WhatsApp thread. Seven days: long enough to cover "the price
 * changed" and "I gave you the wrong commune", short enough that a message
 * about a property from months ago is not silently applied to it.
 */
const CORRECTION_WINDOW_MS = Number.parseInt(process.env.CORRECTION_WINDOW_MS, 10)
  || 7 * 24 * 60 * 60 * 1000;

/**
 * The most recently PUBLISHED listing this sender can still talk about.
 *
 * findLatestPendingListing only ever matched `pending_confirmation`, so the
 * moment an agent replied OK there was no way back: "le prix a changé à 1100$"
 * became either a brand-new listing or noise. This is the other half — the
 * listing a follow-up message is most likely about once the draft is gone.
 *
 * Deliberately NOT merged into findLatestPendingListing: a pending listing and
 * a published one need different handling (one gets published, the other gets
 * re-synced), and collapsing them would make it easy to publish something
 * twice by accident.
 *
 * @param {string} waId
 * @param {number} [windowMs] Override the age limit (tests, and tuning).
 */
function findRecentPublishedListing(waId, windowMs = CORRECTION_WINDOW_MS) {
  if (!waId) return undefined;
  const cutoff = new Date(Date.now() - windowMs).toISOString().replace('T', ' ').slice(0, 19);
  return parseRow(
    db
      .prepare(
        `SELECT * FROM listings
         WHERE wa_id = ? AND status = 'published' AND created_at >= ?
           AND COALESCE(CASE WHEN json_valid(parsed_json) THEN json_extract(parsed_json, '$.source') END, '') <> 'whatsapp-group'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(String(waId), cutoff),
  );
}

/**
 * Push an already-published listing's current values back to Postgres.
 *
 * publishListing owns the pending -> published transition and syncs as part of
 * it; this is the same sync for a row that is already live, so a correction
 * made after publication actually reaches the storefront instead of stopping
 * at SQLite. Fire-and-forget for the same reason publishListing is: the
 * agent's confirmation must not wait on a network round trip, and a Postgres
 * outage must not make the local correction fail.
 */
function resyncListing(id, { agentEdit = false } = {}) {
  const row = getListing(id);
  if (!row) return false;
  if (!row.remote_property_id) {
    // Never synced in the first place (published while Postgres was down, or
    // sync failed). Nothing to update — a full sync would insert a duplicate.
    console.warn(`[db] listing #${id} has no remote_property_id — correction stays local`);
    return false;
  }
  // `agentEdit`: the agent's own correction on WhatsApp. "Mise à jour le …"
  // (services/agentEdits.js) is stamped only if what the customer reads
  // actually changed between before and after the sync, photos included.
  Promise.resolve()
    .then(async () => {
      const pg = require('./postgres');
      const edits = require('./agentEdits');
      const pool = agentEdit && pg.isConfigured() ? pg.getPool() : null;
      const before = pool ? await edits.readContentFingerprint(pool, row.remote_property_id) : null;
      await pg.syncListingToPostgres(row);
      if (pool) await edits.stampAgentEditIfChanged(pool, row.remote_property_id, before, { source: 'whatsapp_correction', label: `listing #${id}` });
    })
    .catch((err) => console.error(`[postgres] re-sync of listing #${id} failed: ${err.message}`));
  return true;
}

/** How long a "what price did it go for?" ask stays open. Beyond this an
 *  unrelated number must not be read as a sale price. */
const SALE_PRICE_ASK_TTL_MS = 24 * 60 * 60 * 1000;

/** The listing, if any, whose sale price this sender still owes us. */
function findListingAwaitingSalePrice(waId) {
  if (!waId) return undefined;
  const cutoff = new Date(Date.now() - SALE_PRICE_ASK_TTL_MS).toISOString();
  return parseRow(
    db
      .prepare(
        `SELECT * FROM listings
         WHERE wa_id = ? AND awaiting_sale_price_at IS NOT NULL
           AND awaiting_sale_price_at >= ?
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(String(waId), cutoff),
  );
}

/**
 * The agent said a draft's property is already let or sold before confirming
 * it ("c'est loué", 2026-11-21): it is never published. 'withdrawn' is outside
 * every pending query (findLatestPendingListing, draftAutoSubmit), so the
 * 3-hour auto-submit cannot send it either. Only a pending draft moves.
 *
 * @returns {boolean} whether the draft was withdrawn
 */
function withdrawDraft(id) {
  return db.prepare("UPDATE listings SET status = 'withdrawn' WHERE id = ? AND status = 'pending_confirmation'")
    .run(id).changes > 0;
}

/** Open or close the sale-price question for one listing. */
function setAwaitingSalePrice(id, waiting) {
  db.prepare('UPDATE listings SET awaiting_sale_price_at = ? WHERE id = ?')
    .run(waiting ? new Date().toISOString() : null, id);
}

/**
 * Fields a child unit inherits from the building. Location, transaction and
 * identity are properties of the ADDRESS, not of an individual apartment —
 * repeating them per unit in the extraction would just invite them to drift.
 */
const BUILDING_SHARED_FIELDS = [
  'transaction_type', 'property_type', 'parcelle_subtype', 'city', 'commune', 'quartier',
  'currency', 'deposit_months', 'advance_months', 'commission_months', 'reference',
  // A building's road and truck access are true of every unit in it; a
  // unit's floor and office count are its own and are not copied.
  'road_frontage', 'truck_access',
  // The compound and the sale terms belong to the address too.
  'landlord_on_site', 'electricity_meter', 'has_generator', 'has_pool', 'has_gym', 'has_solar', 'plot_dimensions', 'plot_area_m2',
  'installments_available', 'installment_terms',
];

/** Per-unit fields, read off one entry of `units`. */
const UNIT_FIELDS = [
  'bedrooms', 'bathrooms', 'price', 'price_period', 'surface_area_sqm', 'furnished',
  // Only ever present for is_multi_property (distinct properties). For a
  // building these stay null in the extraction and the shared value wins.
  'transaction_type', 'property_type', 'commune', 'quartier', 'reference',
];

/**
 * Publish a draft, expanding a multi-unit building into one row per layout.
 *
 * One WhatsApp paste can describe four different apartments in one building.
 * Collapsing that into a single listing (which is what happened before) loses
 * three of them and misprices the fourth. Instead every layout becomes its own
 * row — independently searchable, independently priced, its own detail page —
 * and all of them share a `parent_building_id`, which is what lets the map draw
 * one building pin rather than four markers on the same coordinate.
 *
 * The draft row is REUSED as the first unit rather than left behind as an
 * unpublished parent: it already carries the wamid the dedupe index is built
 * on, and an extra non-listing row would be a permanent oddity in the table.
 *
 * A single-unit draft takes the ordinary path untouched — this is a no-op for
 * almost every listing.
 *
 * @param {number} id  Pending listing id.
 * @returns {{ids: number[], parentBuildingId: string|null, unitCount: number}}
 */
function expandAndPublishListing(id) {
  const draft = getListing(id);
  if (!draft) throw new Error(`expandAndPublishListing: listing #${id} not found`);

  const parsed = draft.parsed_json || {};
  const units = Array.isArray(parsed.units) ? parsed.units.filter(Boolean) : [];

  // Two different shapes share this expansion:
  //   is_multi_unit     — several layouts in ONE building, grouped by a shared
  //                       parent_building_id so the map draws one pin.
  //   is_multi_property — several UNRELATED properties pasted together. Same
  //                       one-row-per-entry split, but deliberately NO shared
  //                       id: they are at different addresses, and grouping
  //                       them would put a villa in Gombe and a flat in Limete
  //                       under one building pin.
  const isSplittable = parsed.is_multi_unit || parsed.is_multi_property;

  // Nothing to expand, and no parent id worth inventing for a group of one.
  if (!isSplittable || units.length < 2) {
    publishListing(id);
    return { ids: [id], parentBuildingId: null, unitCount: 1 };
  }

  const parentBuildingId = parsed.is_multi_unit ? crypto.randomUUID() : null;
  const ids = [];
  // Unrelated properties get their own photos when the burst lined up (see
  // photosByProperty); otherwise, as for a building, every photo goes to every unit.
  const photoGroups = photosByProperty(parsed, draft.photos || [], units.length);
  // Videos follow the same rule with their own blocks (`video_blocks`).
  const videoGroups = photosByProperty(parsed, draft.videos || [], units.length, 'video_blocks', { requireEach: false });

  // Everything below is one transaction: a building that half-published would
  // leave orphan units on the storefront with no sibling to group them with.
  db.transaction(() => {
    // The draft becomes unit #1.
    applyListingCorrection(id, unitPatch(units[0], parsed), null, [], []);
    // Unrelated properties never share a reference: each keeps the one its
    // own text gives, or none (2026-11-25: four Limete properties pasted
    // together all got the first one's "entrée 12eme rue", while three named
    // their own). A building's reference is the building's, shared as before.
    if (parsed.is_multi_property) {
      db.prepare('UPDATE listings SET reference = ? WHERE id = ?').run(ownReference(units[0]), id);
    }
    if (photoGroups) {
      db.prepare('UPDATE listings SET photos = ? WHERE id = ?').run(JSON.stringify(photoGroups[0]), id);
    }
    if (videoGroups) {
      db.prepare('UPDATE listings SET videos = ? WHERE id = ?').run(JSON.stringify(videoGroups[0]), id);
    }
    if (parentBuildingId) {
      db.prepare('UPDATE listings SET parent_building_id = ? WHERE id = ?').run(parentBuildingId, id);
    }
    ids.push(id);

    for (const [offset, unit] of units.slice(1).entries()) {
      const listingData = {
        ...unitPatch(unit, parsed),
        intent: draft.intent || 'listing',
        amenities: Array.isArray(unit.amenities) && unit.amenities.length
          ? unit.amenities
          : draft.amenities || [],
        // The building's key features belong to every unit in it — there is
        // no per-unit `features` in the extraction (see services/openai.js's
        // `units` schema), and a unit inheriting "eau et électricité 24h/24"
        // from its own building is a true statement, not a copied guess.
        features: draft.features || [],
        // Same for the building's power, water, security and access.
        utilities: draft.utilities || [],
        units_count: null,
        missing_fields: [],
        confidence: parsed.confidence ?? null,
        is_multi_unit: Boolean(parsed.is_multi_unit),
        is_multi_property: Boolean(parsed.is_multi_property),
        building_name: parsed.building_name ?? null,
        floor: unit.floor ?? null,
        quantity: unit.quantity ?? null,
      };
      if (parsed.is_multi_property) listingData.reference = ownReference(unit);
      for (const field of BUILDING_SHARED_FIELDS) {
        if (listingData[field] === undefined) listingData[field] = draft[field];
      }

      const { id: childId } = saveListing(listingData, {
        waId: draft.wa_id,
        // No wamid: the inbound message id belongs to the draft row, and the
        // unique index would reject a second row claiming it.
        agentName: draft.agent_name,
        rawText: draft.raw_text,
        // Photos of the building are photos of every unit in it; separate
        // properties take their own block when one was found.
        photos: photoGroups ? photoGroups[offset + 1] : draft.photos || [],
        videos: videoGroups ? videoGroups[offset + 1] : draft.videos || [],
        agentId: draft.agent_id,
        parentBuildingId,
      });
      ids.push(childId);
    }
  })();

  // Publication (and its Postgres sync) runs OUTSIDE the transaction:
  // publishListing fires a fire-and-forget network call, which has no business
  // inside a write lock.
  for (const rowId of ids) publishListing(rowId);

  console.log(
    `[db] listing #${id} expanded into ${ids.length} `
      + (parentBuildingId ? `units (building ${parentBuildingId})` : 'separate listings'),
  );
  return { ids, parentBuildingId, unitCount: ids.length };
}

/**
 * Each property's own photos, for a paste of several UNRELATED properties
 * (is_multi_property). routes/webhook.js records, per photo, which text
 * message it came with (`photo_blocks`: a message with text opens a block).
 * Used only when it lines up exactly: as many blocks as properties, every
 * property with at least one photo, and the draft still holding exactly the
 * photos that were recorded (a photo added by a correction has no block).
 * Anything else → null, and every property keeps every photo, as before.
 * Videos use the same rule, read from `video_blocks`.
 */
function photosByProperty(parsed, photos, unitCount, blocksKey = 'photo_blocks', { requireEach = true } = {}) {
  const blocks = parsed?.[blocksKey];
  if (!parsed?.is_multi_property || !Array.isArray(blocks) || !Array.isArray(photos)) return null;
  if (blocks.length !== photos.length || unitCount < 2) return null;
  const groups = Array.from({ length: unitCount }, () => []);
  for (let i = 0; i < photos.length; i += 1) {
    const block = blocks[i];
    if (!Number.isInteger(block) || block < 0 || block >= unitCount) return null;
    groups[block].push(photos[i]);
  }
  // A property with no video of its own is normal; one with no photo means
  // the blocks did not line up.
  return !requireEach || groups.every((group) => group.length > 0) ? groups : null;
}

/** A pasted property's own reference, or null when its text gives none. */
function ownReference(unit) {
  const value = typeof unit?.reference === 'string' ? unit.reference.trim() : '';
  return value || null;
}

/** One unit's own values, falling back to the building-level extraction. */
function unitPatch(unit, parsed) {
  const patch = {};
  for (const field of UNIT_FIELDS) {
    const value = unit?.[field];
    if (value !== undefined && value !== null) patch[field] = value;
  }
  if (unit?.summary_fr) patch.summary_fr = unit.summary_fr;
  else if (parsed?.summary_fr) patch.summary_fr = parsed.summary_fr;
  return patch;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Best-effort JSON decode — returns the fallback rather than throwing. */
function fromJsonText(value, fallback) {
  if (value === null || value === undefined) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * Turn a raw row back into the shape the rest of the app uses: JSON columns
 * decoded, `furnished` back to a real boolean.
 */
function parseRow(row) {
  if (!row) return row;
  return {
    ...row,
    furnished: row.furnished === null ? null : Boolean(row.furnished),
    amenities: fromJsonText(row.amenities, []),
    features: fromJsonText(row.features, []),
    utilities: fromJsonText(row.utilities, []),
    road_frontage: row.road_frontage === null || row.road_frontage === undefined ? null : Boolean(row.road_frontage),
    truck_access: row.truck_access === null || row.truck_access === undefined ? null : Boolean(row.truck_access),
    landlord_on_site: row.landlord_on_site === null || row.landlord_on_site === undefined ? null : Boolean(row.landlord_on_site),
    installments_available: row.installments_available === null || row.installments_available === undefined ? null : Boolean(row.installments_available),
    ...Object.fromEntries(['has_generator', 'has_pool', 'has_gym', 'has_solar'].map((f) => [f, row[f] === null || row[f] === undefined ? null : Boolean(row[f])])),
    missing_fields: fromJsonText(row.missing_fields, []),
    photos: fromJsonText(row.photos, []),
    videos: fromJsonText(row.videos, []),
    group_wamids: fromJsonText(row.group_wamids, []),
    parsed_json: fromJsonText(row.parsed_json, null),
  };
}

/**
 * Most recent listings first — for quick inspection and the future admin view.
 *
 * @param {number} [limit=20]
 * @param {string} [waId] Restrict to one agent.
 */
function getRecentListings(limit = 20, waId) {
  const rows = waId
    ? db
        .prepare('SELECT * FROM listings WHERE wa_id = ? ORDER BY id DESC LIMIT ?')
        .all(String(waId), limit)
    : db.prepare('SELECT * FROM listings ORDER BY id DESC LIMIT ?').all(limit);

  return rows.map(parseRow);
}

/**
 * Every Supabase property id this sender has had published.
 *
 * This table is the only place that records which WhatsApp number submitted
 * which listing — `properties` in Postgres stores no submitter phone, only a
 * resolved `agent_id` — so linking an agent to work they sent before they had
 * an account has to start here. Backs POST /admin/agents/claim-listings.
 *
 * @param {string} waId
 * @returns {number[]} remote_property_id values, oldest first, no nulls.
 */
function getRemotePropertyIdsForWaId(waId) {
  if (!waId) return [];
  return db
    .prepare(
      `SELECT remote_property_id FROM listings
       WHERE wa_id = ? AND remote_property_id IS NOT NULL
       ORDER BY id ASC`,
    )
    .all(String(waId))
    .map((row) => row.remote_property_id);
}

function getListing(id) {
  return parseRow(db.prepare('SELECT * FROM listings WHERE id = ?').get(id));
}

/**
 * Reverse lookup for the admin moderation dashboard (web/): given a
 * Supabase `properties.id`, find the original submitter's wa_id. The link
 * only exists this direction — `listings.remote_property_id` is set once a
 * row syncs to Postgres (see services/postgres.js's syncListingToPostgres),
 * but `properties` itself carries no wa_id/phone column at all.
 */
function getListingByRemotePropertyId(remotePropertyId) {
  return parseRow(
    db.prepare('SELECT * FROM listings WHERE remote_property_id = ? ORDER BY id DESC LIMIT 1').get(remotePropertyId),
  );
}

const LISTINGS_LIMIT_DEFAULT = 50;
const LISTINGS_LIMIT_MAX = 100;

/** Repeated query params arrive as arrays — keep the last usable value. */
function firstScalar(value) {
  if (Array.isArray(value)) return firstScalar(value[value.length - 1]);
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

/**
 * Query listings with optional filters, newest first, with pagination.
 *
 * Filters are composed as parameterised fragments — never string-interpolated —
 * so a caller can hand user input straight through from a query string.
 *
 * A sloppy limit/offset falls back to the default rather than erroring, so the
 * endpoint stays usable with a hand-typed query string.
 *
 * @param {Object} [options]
 * @param {number} [options.limit=50]         Clamped to 1..100.
 * @param {number} [options.offset=0]         Clamped to >= 0.
 * @param {string} [options.commune]          Case-insensitive exact match.
 * @param {string} [options.transaction_type] 'location' | 'vente'.
 * @returns {{total: number, limit: number, offset: number, count: number, data: Object[]}}
 *          `total` counts every row matching the filters; `count`/`data` cover
 *          only the requested page.
 */
function getListings({ limit, offset, commune, transaction_type: transactionType } = {}) {
  const where = [];

  // Kept separate from limit/offset: better-sqlite3 rejects named parameters a
  // statement doesn't reference, and the COUNT query has no LIMIT clause.
  const filterParams = {};

  const communeFilter = firstScalar(commune);
  if (communeFilter !== undefined && String(communeFilter).trim() !== '') {
    // NOCASE so "gombe" matches the stored "Gombe". Note SQLite's NOCASE folds
    // ASCII only — it will not match "ndjili" against "Ndjili" if the stored
    // value carries accents.
    where.push('commune = @commune COLLATE NOCASE');
    filterParams.commune = String(communeFilter).trim();
  }

  const transactionFilter = firstScalar(transactionType);
  if (transactionFilter !== undefined && String(transactionFilter).trim() !== '') {
    where.push('transaction_type = @transaction_type COLLATE NOCASE');
    filterParams.transaction_type = String(transactionFilter).trim();
  }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const parsedLimit = Number.parseInt(firstScalar(limit), 10);
  const resolvedLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), LISTINGS_LIMIT_MAX)
    : LISTINGS_LIMIT_DEFAULT;

  const parsedOffset = Number.parseInt(firstScalar(offset), 10);
  const resolvedOffset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  // Total across the whole filtered set, independent of the page window — this
  // is what lets a client tell "50 results" from "50 of 300".
  const { total } = db
    .prepare(`SELECT COUNT(*) AS total FROM listings ${whereClause}`)
    .get(filterParams);

  // ORDER BY id DESC is a unique, stable sort, so pages cannot repeat or skip a
  // row the way an ordering on a non-unique column (created_at) would.
  const data = db
    .prepare(
      `SELECT * FROM listings
       ${whereClause}
       ORDER BY id DESC
       LIMIT @limit OFFSET @offset`,
    )
    .all({ ...filterParams, limit: resolvedLimit, offset: resolvedOffset })
    .map(parseRow);

  return {
    total,
    limit: resolvedLimit,
    offset: resolvedOffset,
    count: data.length,
    data,
  };
}

function countListings() {
  return db.prepare('SELECT COUNT(*) AS n FROM listings').get().n;
}

// ---------------------------------------------------------------------------
// Conversations / Messages / Leads / Viewing requests
//
// The customer-search side of the WhatsApp pipeline (product spec §6/§18),
// separate from the agent-listing-intake `listings` table above. Brand new
// tables, so — unlike `listings` — there is no ALTER TABLE migration path to
// maintain, just CREATE TABLE IF NOT EXISTS.
// ---------------------------------------------------------------------------

db.exec(`
  CREATE TABLE IF NOT EXISTS conversations (
    id                       INTEGER PRIMARY KEY AUTOINCREMENT,
    wa_id                    TEXT NOT NULL,
    state                    TEXT NOT NULL DEFAULT 'NEW',
    transaction_type         TEXT,
    property_type            TEXT,
    parcelle_subtype         TEXT,
    commune                  TEXT,
    quartier                 TEXT,
    price_min                REAL,
    price_max                REAL,
    bedrooms                 INTEGER,
    bathrooms                INTEGER,
    -- JSON array of Supabase properties.id shown in the most recent search —
    -- lets "combien coûte le premier ?" / "moins cher" resolve without the
    -- customer repeating a reference number.
    last_shown_property_ids  TEXT,
    selected_property_id     INTEGER,
    -- 1 = the AI replies automatically; 0 = a human agent has taken over
    -- (§17 human handoff) and the AI must stay silent until reactivated.
    ai_active                INTEGER NOT NULL DEFAULT 1,
    assigned_agent           TEXT,
    -- Internal admin notes (§19) — never sent to the customer, purely for
    -- the human agent's own record ("called, no answer", "wants a discount").
    notes                    TEXT,
    created_at               TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at               TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_conversations_wa_id ON conversations (wa_id);
  CREATE INDEX IF NOT EXISTS idx_conversations_state  ON conversations (state);
`);

/**
 * Idempotent migration for `conversations`, same reasoning as `listings`'
 * EXTENDED_COLUMNS/migrate() above: `CREATE TABLE IF NOT EXISTS` only
 * applies to a brand-new file — an already-existing database (a long-running
 * dev server, or any deployed instance predating a later column) needs its
 * new nullable columns added explicitly. Caught by real local QA: the
 * `notes` column above didn't exist yet in an already-running dev server's
 * `lukka_place.db`, which had created the table before that column was added
 * to the CREATE statement.
 */
const CONVERSATIONS_EXTENDED_COLUMNS = [
  ['notes', 'TEXT'],
];

function migrateConversations() {
  const existing = new Set(
    db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name),
  );
  const missing = CONVERSATIONS_EXTENDED_COLUMNS.filter(([name]) => !existing.has(name));
  if (missing.length === 0) return [];

  db.transaction(() => {
    for (const [name, type] of missing) {
      db.exec(`ALTER TABLE conversations ADD COLUMN ${name} ${type}`);
    }
  })();

  const added = missing.map(([name]) => name);
  console.log(`[db] conversations schema migrated — added column(s): ${added.join(', ')}`);
  return added;
}

migrateConversations();

db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id  INTEGER NOT NULL REFERENCES conversations (id),
    direction        TEXT NOT NULL, -- 'inbound' | 'outbound'
    wamid            TEXT,
    text             TEXT,
    created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages (conversation_id);

  CREATE TABLE IF NOT EXISTS leads (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id       INTEGER REFERENCES conversations (id),
    wa_id                 TEXT NOT NULL,
    name                  TEXT,
    source                TEXT NOT NULL DEFAULT 'whatsapp',
    property_id           INTEGER, -- Supabase properties.id, nullable (a lead can predate a specific property)
    transaction_type      TEXT,
    commune               TEXT,
    quartier              TEXT,
    price_min             REAL,
    price_max             REAL,
    bedrooms              INTEGER,
    requirements_summary  TEXT,
    status                TEXT NOT NULL DEFAULT 'NEW',
    assigned_agent        TEXT,
    created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_interaction_at   TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_leads_wa_id  ON leads (wa_id);
  CREATE INDEX IF NOT EXISTS idx_leads_status ON leads (status);

  CREATE TABLE IF NOT EXISTS viewing_requests (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id         INTEGER NOT NULL REFERENCES leads (id),
    property_id     INTEGER,
    -- Free text, not a strict timestamp: "demain matin", "ce week-end" are
    -- real customer answers that shouldn't be forced into a structured slot
    -- the conversation never actually collected.
    requested_time  TEXT,
    status          TEXT NOT NULL DEFAULT 'PENDING',
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_viewing_requests_lead_id ON viewing_requests (lead_id);

  -- What an agent is waiting to answer, keyed by their wa_id.
  --
  -- The decline survey and the reschedule proposal are both multi-turn: we
  -- ask a question on WhatsApp and the NEXT message from that number is the
  -- answer. Without this, that answer falls into the listing-intake pipeline
  -- and a bare "1" gets sent to gpt-4o as a property advert.
  --
  -- One row per wa_id (PRIMARY KEY), so a second question replaces the first
  -- rather than leaving two claims on the same next message. TTL is applied
  -- on read, not by deleting rows, mirroring listings.awaiting_sale_price_at:
  -- an answer that arrives three days late is not an answer, but the record
  -- that we asked is still worth keeping.
  CREATE TABLE IF NOT EXISTS pending_agent_actions (
    wa_id              TEXT PRIMARY KEY,
    -- 'VIEWING_RESPONSE'  waiting for 1 / 2 / 3 against the three-way alert
    -- 'DECLINE_REASON'    waiting for 1 / 2 / 3
    -- 'RESCHEDULE_TIME'   waiting for a free-text slot to forward to the client
    -- 'CLOSING_PRICE'     waiting for the figure a retired listing closed at
    -- 'SCHEDULE_TIME'     waiting for the concrete date+time of a confirmed visit
    kind               TEXT NOT NULL,
    viewing_request_id INTEGER NOT NULL REFERENCES viewing_requests (id),
    created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- The customer-side twin of pending_agent_actions, for the post-visit
  -- check-in's typed fallback ("1" instead of tapping 👍).
  --
  -- A SEPARATE TABLE, not a "role" column on the one above, because the two
  -- carry genuinely different authorisation rules: an agent's pending action
  -- is answered by someone we re-verify against the listing's real agent in
  -- Postgres, while a customer's is answered by the lead's own wa_id and
  -- nothing else. Same reasoning that keeps lead_matches and lead_proposals
  -- apart — one table with a discriminator invites a handler that checks the
  -- wrong rule for the row it happens to load.
  CREATE TABLE IF NOT EXISTS pending_customer_actions (
    wa_id              TEXT PRIMARY KEY,
    -- 'VISIT_FEEDBACK'    waiting for 1 / 2 / 3 against the post-visit check-in
    kind               TEXT NOT NULL,
    viewing_request_id INTEGER NOT NULL REFERENCES viewing_requests (id),
    created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- "Un client vous contacte" (services/contactTapAlert.js): one row per alert
  -- sent to an agent because a customer tapped their WhatsApp / Appeler button
  -- on a listing. property_id and agent_id are Postgres ids. answer is the
  -- agent's own word on whether they spoke (REPLIED | NOTHING), NULL until
  -- they say — never inferred. created_at is ISO (written by the module).
  CREATE TABLE IF NOT EXISTS contact_tap_alerts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    property_id INTEGER NOT NULL,
    agent_id    INTEGER,
    agent_wa    TEXT NOT NULL,
    kind        TEXT NOT NULL,
    visitor_key TEXT,
    created_at  TEXT NOT NULL,
    sent_via    TEXT,
    answer      TEXT,
    answered_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_contact_tap_alerts_property ON contact_tap_alerts (property_id, created_at);

  -- Every WhatsApp message our numbers send or receive (services/messageLog.js,
  -- 2026-11-09). Before this, an agent's free text existed only in pm2's log
  -- and an agent's message sent "via Lukka Place" was stored nowhere.
  -- direction 'in' | 'out'; kind text | interactive | template | button |
  -- media | other. body is what was written (a template's own wording lives
  -- at Meta, so its row holds the template name and its parameters). wa_id is
  -- the OTHER party's digits; the role (agent / customer / desk) is resolved
  -- when read, never guessed at write time. Never a delivery receipt: an
  -- 'out' row means Chakra accepted the send.
  CREATE TABLE IF NOT EXISTS whatsapp_message_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    direction     TEXT NOT NULL,
    wa_id         TEXT NOT NULL,
    kind          TEXT NOT NULL,
    body          TEXT,
    template_name TEXT,
    reply_id      TEXT,
    media_count   INTEGER,
    wamid         TEXT,
    sender_number TEXT,
    created_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_whatsapp_message_log_wa ON whatsapp_message_log (wa_id, created_at);
  -- A webhook redelivery repeats an inbound wamid: kept once. Outbound rows
  -- are never deduplicated (one send = one row, whatever id Chakra echoes).
  CREATE UNIQUE INDEX IF NOT EXISTS uq_whatsapp_message_log_in_wamid
    ON whatsapp_message_log (wamid) WHERE wamid IS NOT NULL AND direction = 'in';

  -- An agent opened WhatsApp or a call to a customer from their dashboard
  -- (lead card, quick replies, alternatives, visit card, agenda), or declared
  -- "J'ai déjà contacté le client" on a lead ('declared'). agent_id is the
  -- Postgres agents.id; exactly one of lead_id / viewing_request_id is set.
  CREATE TABLE IF NOT EXISTS agent_contact_attempts (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id           INTEGER NOT NULL,
    lead_id            INTEGER,
    viewing_request_id INTEGER,
    channel            TEXT NOT NULL,
    source             TEXT NOT NULL,
    created_at         TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_contact_attempts_lead ON agent_contact_attempts (lead_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_contact_attempts_visit ON agent_contact_attempts (viewing_request_id, created_at);

  -- The availability check's own questions (services/availabilityCheck.js):
  -- "toujours disponible ?", then "loué/vendu ou retiré ?", "à quel prix ?",
  -- "le client venait-il de Lukka Place ?". Keyed by a Postgres property id,
  -- not a viewing request — which is why it cannot live in
  -- pending_agent_actions, whose viewing_request_id is NOT NULL.
  --
  -- ONE OPEN QUESTION PER NUMBER, across both agent tables: setting a row here
  -- deletes the sender's pending_agent_actions row and vice versa, so a typed
  -- "1" can never be read as the answer to two different questions.
  --
  -- STALE ROWS ARE DELETED, NOT JUST IGNORED (24h, PENDING_ACTION_TTL_MS). An
  -- agent who answers "700" three days later is not answering a price question
  -- we asked three days ago — and a stale row kept around could be picked up by
  -- the next ask's typed answer. getPendingListingAction deletes on read and
  -- the scheduler sweeps the rest. A tapped BUTTON still works after that: it
  -- names its listing, and the handler re-checks the listing's state.
  CREATE TABLE IF NOT EXISTS pending_listing_actions (
    wa_id        TEXT PRIMARY KEY,
    -- 'AVAILABILITY_RESPONSE'  waiting for 1 / 2 / 3 against the check itself
    -- 'AVAILABILITY_GONE'      waiting for 1 (loué/vendu) / 2 (retiré)
    -- 'CLOSING_PRICE'          waiting for the figure it let / sold at
    -- 'CLOSING_PRICE_CONFIRM'  a figure read back, waiting for OUI
    -- 'NEW_PRICE'              waiting for the new asking price
    -- 'NEW_PRICE_CONFIRM'      a new price read back, waiting for OUI
    -- 'VIA_PLATFORM'           waiting for 1 (oui) / 2 (non)
    kind         TEXT    NOT NULL,
    property_id  INTEGER NOT NULL,
    amount       REAL,
    created_at   TEXT    NOT NULL
  );

  -- Agent Demand Feed's multi-proposal pitching — up to 7 agents can each
  -- pitch one of their own listings against the same open "Trouver pour
  -- moi" request. property_id is a loose, unenforced integer pointing at
  -- Postgres properties.id, same convention leads.property_id and
  -- viewing_requests.property_id already use (no FK possible across
  -- separate databases). UNIQUE(lead_id, agent_id) is what actually enforces
  -- "one pitch per agent per lead" — see db.createLeadProposal.
  CREATE TABLE IF NOT EXISTS lead_proposals (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id     INTEGER NOT NULL REFERENCES leads (id),
    agent_id    INTEGER NOT NULL,
    property_id INTEGER NOT NULL,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (lead_id, agent_id)
  );

  CREATE INDEX IF NOT EXISTS idx_lead_proposals_lead_id ON lead_proposals (lead_id);

  -- Automated agent matching — one row per (request, agent) the dispatcher
  -- actually pushed to. Written by services/leadDispatch.js the instant a
  -- request is created, before any agent has done anything.
  --
  -- Deliberately NOT folded into lead_proposals, which is a different fact:
  --
  --   lead_matches    "we decided this agency should see this request, and
  --                    we notified them" — our action, no agent involvement,
  --                    no property attached (there isn't one yet).
  --   lead_proposals  "this agency answered, with THIS specific property" —
  --                    the agent's action, property_id NOT NULL, and the
  --                    thing their monthly quota is actually counted from.
  --
  -- Merging them would either force a fake property_id onto a notification,
  -- or silently make every push consume the agent's paid response quota.
  -- Keeping them apart is also what makes response *rate* measurable at all:
  -- matches without a matching proposal row are exactly the requests an
  -- agency was given and did not work.
  --
  -- "rank" is the agent's position in the ranking that produced this push
  -- (1 = best match), kept so the ranking can be evaluated after the fact
  -- rather than only reasoned about.
  CREATE TABLE IF NOT EXISTS lead_matches (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    lead_id      INTEGER NOT NULL REFERENCES leads (id),
    agent_id     INTEGER NOT NULL,
    agent_phone  TEXT,
    rank         INTEGER,
    score        REAL,
    channel      TEXT NOT NULL DEFAULT 'whatsapp',
    -- 'NOTIFIED' once the WhatsApp push succeeded, 'FAILED' when it did not
    -- (the row is still written either way — a failed notification is a real
    -- fact worth seeing in /admin, not something to hide by not recording).
    status       TEXT NOT NULL DEFAULT 'NOTIFIED',
    error        TEXT,
    created_at   TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (lead_id, agent_id)
  );

  CREATE INDEX IF NOT EXISTS idx_lead_matches_lead_id  ON lead_matches (lead_id);
  CREATE INDEX IF NOT EXISTS idx_lead_matches_agent_id ON lead_matches (agent_id, created_at);

  -- WhatsApp agent onboarding (services/agentOnboarding.js) — the short-lived
  -- conversational state between "we asked an unregistered sender for their
  -- name" and "their agents row exists in Postgres".
  --
  -- Local and deliberately so: it is conversation state, exactly like
  -- "conversations" above, and it is worthless the moment the real account
  -- exists. The account itself, the phone verification and the activation
  -- token all live in Postgres where the rest of the agent identity does —
  -- nothing here is a second source of truth for any of that.
  CREATE TABLE IF NOT EXISTS agent_onboarding (
    wa_id       TEXT PRIMARY KEY,
    -- 'AWAITING_NAME'  we have asked for their name/agency and are waiting
    -- 'COMPLETED'      the agents row exists; nothing more is asked here
    state       TEXT NOT NULL DEFAULT 'AWAITING_NAME',
    full_name   TEXT,
    agency_name TEXT,
    agent_id    INTEGER,
    -- How many times we have asked. Capped by the caller so a sender who
    -- never answers is not re-asked on every listing they ever send.
    asked_count INTEGER NOT NULL DEFAULT 1,
    created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- A sales rep's referral code seen from a WhatsApp sender before their agent
  -- account exists (services/salesReferral.js). One row per sender: the first
  -- VALID code wins, and services/agentOnboarding.js turns it into the
  -- permanent Postgres attribution when it creates the account. Conversation
  -- state like agent_onboarding above — worthless once the account exists.
  CREATE TABLE IF NOT EXISTS sales_referral_captures (
    wa_id          TEXT PRIMARY KEY,
    referral_code  TEXT NOT NULL,
    captured_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  -- Scheduled-job bookkeeping (services/scheduler.js). One row per job name,
  -- not one per run: the only question ever asked of it is "when did this
  -- last SUCCEED?", which is what makes the weekly customer-alert sweep
  -- idempotent across restarts. A deploy landing inside the firing window
  -- must not send every customer a second round of WhatsApp alerts.
  --
  -- last_error and last_run_at are recorded separately from succeeded_at on
  -- purpose: a failed attempt must be visible without advancing the "already
  -- ran this week" clock, so the next tick retries instead of skipping the
  -- whole week.
  CREATE TABLE IF NOT EXISTS job_runs (
    name         TEXT PRIMARY KEY,
    last_run_at  TIMESTAMP,
    succeeded_at TIMESTAMP,
    last_error   TEXT,
    detail       TEXT,
    run_count    INTEGER NOT NULL DEFAULT 0
  );
`);

/** @returns {{name, last_run_at, succeeded_at, last_error, detail, run_count}|null} */
function getLastJobRun(name) {
  return db.prepare('SELECT * FROM job_runs WHERE name = ?').get(String(name)) || null;
}

/**
 * Records an attempt. `succeeded_at` only moves on success — see the table
 * comment for why a failure must stay visible without advancing the clock
 * that decides whether the job already ran this period.
 */
function recordJobRun(name, { ok, detail = null } = {}) {
  db.prepare(
    `INSERT INTO job_runs (name, last_run_at, succeeded_at, last_error, detail, run_count)
     VALUES (@name, CURRENT_TIMESTAMP, CASE WHEN @ok = 1 THEN CURRENT_TIMESTAMP END,
             CASE WHEN @ok = 1 THEN NULL ELSE @detail END, @detail, 1)
     ON CONFLICT (name) DO UPDATE SET
       last_run_at  = CURRENT_TIMESTAMP,
       succeeded_at = CASE WHEN @ok = 1 THEN CURRENT_TIMESTAMP ELSE job_runs.succeeded_at END,
       last_error   = CASE WHEN @ok = 1 THEN NULL ELSE @detail END,
       detail       = @detail,
       run_count    = job_runs.run_count + 1`,
  ).run({ name: String(name), ok: ok ? 1 : 0, detail });
  return getLastJobRun(name);
}

/** @returns {{wa_id, referral_code, captured_at}|null} the referral code remembered for this sender. */
function getReferralCapture(waId) {
  return db.prepare('SELECT * FROM sales_referral_captures WHERE wa_id = ?').get(String(waId)) || null;
}

/** Remembers a sender's referral code. First one wins: a later code never replaces it. */
function recordReferralCapture(waId, code) {
  db.prepare('INSERT OR IGNORE INTO sales_referral_captures (wa_id, referral_code) VALUES (?, ?)').run(String(waId), String(code));
  return getReferralCapture(waId);
}

/** @returns {Object|null} the onboarding session for this sender, if any. */
function getOnboardingSession(waId) {
  return db.prepare('SELECT * FROM agent_onboarding WHERE wa_id = ?').get(String(waId)) || null;
}

/**
 * Opens the session, or bumps `asked_count` on an existing one. The bump is
 * what makes the "stop asking after N listings" cap real rather than a
 * counter the caller has to maintain.
 */
function openOnboardingSession(waId) {
  db.prepare(
    `INSERT INTO agent_onboarding (wa_id, state) VALUES (?, 'AWAITING_NAME')
     ON CONFLICT (wa_id) DO UPDATE SET
       asked_count = agent_onboarding.asked_count + 1,
       updated_at  = CURRENT_TIMESTAMP`,
  ).run(String(waId));
  return getOnboardingSession(waId);
}

/** Terminal state — the real Postgres agents row now exists. */
function completeOnboardingSession(waId, { fullName, agencyName, agentId } = {}) {
  db.prepare(
    `UPDATE agent_onboarding
     SET state = 'COMPLETED', full_name = ?, agency_name = ?, agent_id = ?, updated_at = CURRENT_TIMESTAMP
     WHERE wa_id = ?`,
  ).run(fullName || null, agencyName || null, agentId ?? null, String(waId));
  return getOnboardingSession(waId);
}

/**
 * `agent_id` — the admin dashboard's Request Assignment Routing needs a real
 * id to assign a lead to, not just `assigned_agent`'s display-name string
 * (which silently stops matching if an agent ever renames themselves, or
 * two agents share a name). Added via the same idempotent
 * ADD-COLUMN-if-missing pattern CONVERSATIONS_EXTENDED_COLUMNS already uses,
 * rather than a checked-in migration framework this repo doesn't have.
 * `assigned_agent` is still written alongside it (see db.assignLead) so
 * every existing display-name-based lookup keeps working unchanged.
 */
const LEADS_EXTENDED_COLUMNS = [
  ['agent_id', 'INTEGER'],
  // Agent Demand Feed's multi-proposal cap (see lead_proposals below) —
  // capped at 7 pitches per open request so a request doesn't silently
  // collect unlimited agent noise.
  ['pitches_count', 'INTEGER NOT NULL DEFAULT 0'],
  // Every commune a request names, as a JSON array, primary first
  // (services/leadCommunes.js). `commune` stays the first entry so every
  // existing single-commune reader keeps working; NULL on rows that only
  // ever named one.
  ['communes', 'TEXT'],
  // The /projets project a 'project-enquiry' lead is about
  // (services/projectEnquiry.js). Postgres developments.id; no FK across
  // databases. NULL on every other kind of lead.
  ['development_id', 'INTEGER'],
  // A 'team-introduction' lead (services/teamIntroduction.js): how the desk
  // put the customer in touch with the agent (phone | whatsapp | in_person |
  // other) and which console user recorded it. NULL on every other lead.
  ['contact_channel', 'TEXT'],
  ['recorded_by', 'TEXT'],
  // "Mon déménagement" (2026-11-07): the customer's own story in French
  // ("Projet : nouveau travail · 5–6 personnes · …"), built by web's
  // lib/moveProjectRules.js moveStoryFr from what they answered. Shown to
  // agencies in the lead alert (services/leadDispatch.js). NULL on every
  // lead that did not come from a move project.
  ['move_story', 'TEXT'],
  // services/moveFollowup.js: when a move request with no agency answer
  // after 24 h was put in front of the ops desk (stamped after the attempt,
  // whoever was reached). NULL = not followed up.
  ['followup_alerted_at', 'TEXT'],
  // Matching in waves (2026-11-10, services/leadDispatch.js): the last wave
  // sent (1..3, NULL = never dispatched in waves) and when, when the request
  // stopped taking agencies (3 claims or every wave spent), and the one desk
  // alert it earned ('no-commune' | 'no-coverage' | 'unclaimed').
  ['dispatch_wave', 'INTEGER'],
  ['dispatch_wave_at', 'TEXT'],
  ['dispatch_closed_at', 'TEXT'],
  ['dispatch_desk_alerted_at', 'TEXT'],
  ['dispatch_desk_reason', 'TEXT'],
  // The 24 h "Un agent vous a-t-il contacté ?" follow-up (services/requestFollowup.js,
  // 2026-11-10): when it was asked and how (push | template | text | none),
  // the answer (YES | NOT_YET | NO_LONGER), when, and from where.
  ['contact_followup_sent_at', 'TEXT'],
  ['contact_followup_channel', 'TEXT'],
  ['contact_followup_answer', 'TEXT'],
  ['contact_followup_answered_at', 'TEXT'],
  ['contact_followup_answer_via', 'TEXT'],
  // City-wide requests (2026-11-16, services/leadDispatch.js cityWideOf): the
  // city the customer picked when they ticked no commune ("Mon projet"),
  // canonical (services/cities.js). NULL = not said; never deduced.
  ['city', 'TEXT'],
];

function migrateLeads() {
  const existing = new Set(db.prepare('PRAGMA table_info(leads)').all().map((c) => c.name));
  const missing = LEADS_EXTENDED_COLUMNS.filter(([name]) => !existing.has(name));
  if (missing.length === 0) return [];

  db.transaction(() => {
    for (const [name, type] of missing) {
      db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${type}`);
    }
  })();

  const added = missing.map(([name]) => name);
  console.log(`[db] leads schema migrated — added column(s): ${added.join(', ')}`);
  return added;
}

migrateLeads();

/**
 * Matching in waves (2026-11-10). `wave` 1..3; `matched_commune` the commune
 * that earned the match and `neighbour_of` the requested commune when it was
 * a neighbouring-commune fallback (services/communeNeighbours.js); `level`
 * the agency's priority level at send time (services/agentPriority.js);
 * `claimed_at` / `declined_at` the agency's answer ("Je m'en occupe" /
 * "Pas dispo") and `answer_channel` where it came from ('whatsapp' |
 * 'dashboard' | 'proposal'). NULL on every row written before waves.
 */
const LEAD_MATCHES_EXTENDED_COLUMNS = [
  ['wave', 'INTEGER'],
  ['matched_commune', 'TEXT'],
  ['neighbour_of', 'TEXT'],
  ['level', 'TEXT'],
  ['claimed_at', 'TEXT'],
  ['declined_at', 'TEXT'],
  ['answer_channel', 'TEXT'],
  // When the agency was told, once, how to answer a request alert it replied
  // to in words (services/agentMinBudget.js, 2026-11-25).
  ['text_hint_at', 'TEXT'],
];

function migrateLeadMatches() {
  const existing = new Set(db.prepare('PRAGMA table_info(lead_matches)').all().map((c) => c.name));
  const missing = LEAD_MATCHES_EXTENDED_COLUMNS.filter(([name]) => !existing.has(name));
  if (missing.length === 0) return [];
  db.transaction(() => {
    for (const [name, type] of missing) db.exec(`ALTER TABLE lead_matches ADD COLUMN ${name} ${type}`);
  })();
  const added = missing.map(([name]) => name);
  console.log(`[db] lead_matches schema migrated — added column(s): ${added.join(', ')}`);
  return added;
}

migrateLeadMatches();

/**
 * Who wrote a message, and what it was about — the metadata the admin
 * transcript renders beside each bubble.
 *
 * `direction` alone cannot tell an assistant reply from a team member's
 * manual reply from a deterministic auto-reply: all three are 'outbound'. So
 * the writer states it at the moment it records the message, because that is
 * the only moment it is known. Rows written before these columns existed keep
 * NULL — "sender not recorded" — rather than being guessed into a bucket.
 *
 *   sender      'customer' | 'ai' | 'agent' | 'system'
 *   intent      the classification that ROUTED this message, when one did:
 *               parseMessage's own `intent` enum, or 'listing_enquiry' for the
 *               storefront CTA branch. Never inferred after the fact.
 *   tool_calls  JSON array of the assistant tool names invoked to produce an
 *               outbound reply (search_properties, request_viewing, …).
 */
const MESSAGE_SENDERS = ['customer', 'ai', 'agent', 'system'];

const MESSAGES_EXTENDED_COLUMNS = [
  ['sender', 'TEXT'],
  ['intent', 'TEXT'],
  ['tool_calls', 'TEXT'],
];

function migrateMessages() {
  const existing = new Set(db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
  const missing = MESSAGES_EXTENDED_COLUMNS.filter(([name]) => !existing.has(name));
  if (missing.length === 0) return [];
  db.transaction(() => {
    for (const [name, type] of missing) db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
  })();
  const added = missing.map(([name]) => name);
  console.log(`[db] messages schema migrated — added column(s): ${added.join(', ')}`);
  return added;
}

migrateMessages();

/** Fields a requirements patch may set — mirrors CORRECTABLE_FIELDS's "only overwrite what's mentioned" rule. */
const CONVERSATION_REQUIREMENT_FIELDS = [
  'transaction_type', 'property_type', 'parcelle_subtype', 'commune', 'quartier',
  'price_min', 'price_max', 'bedrooms', 'bathrooms',
];

function parseConversationRow(row) {
  if (!row) return row;
  return {
    ...row,
    ai_active: Boolean(row.ai_active),
    last_shown_property_ids: fromJsonText(row.last_shown_property_ids, []),
  };
}

/**
 * Start a new conversation for a WhatsApp sender. Always creates a fresh
 * row — callers looking for an existing in-progress conversation should use
 * `getActiveConversation` first (see routes/webhook.js's future customer
 * message path).
 *
 * @param {string} waId
 * @returns {Object} The new conversation row.
 */
function createConversation(waId) {
  if (!waId) throw new Error('createConversation requires waId');
  const info = db
    .prepare(`INSERT INTO conversations (wa_id, state) VALUES (?, 'NEW')`)
    .run(String(waId));
  return getConversation(Number(info.lastInsertRowid));
}

function getConversation(id) {
  return parseConversationRow(db.prepare('SELECT * FROM conversations WHERE id = ?').get(id));
}

/**
 * The most recent conversation for this sender that isn't CLOSED — the one
 * an inbound customer message should continue, rather than starting a new
 * thread with no memory of what was already established (product spec §45).
 *
 * @param {string} waId
 * @returns {Object|undefined}
 */
function getActiveConversation(waId) {
  if (!waId) return undefined;
  return parseConversationRow(
    db
      .prepare(
        `SELECT * FROM conversations
         WHERE wa_id = ? AND state != 'CLOSED'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(String(waId)),
  );
}

/**
 * Move a conversation to a new state. Validated against
 * services/conversationState.js's transition table — an invalid transition
 * throws rather than silently corrupting the state machine.
 *
 * @param {number} id
 * @param {string} newState
 * @returns {Object} The updated conversation row.
 */
function updateConversationState(id, newState) {
  const { assertTransition } = require('./conversationState');
  const current = getConversation(id);
  if (!current) throw new Error(`updateConversationState: conversation #${id} not found`);

  assertTransition(current.state, newState);

  db.prepare(`UPDATE conversations SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(newState, id);
  return getConversation(id);
}

/**
 * Merge newly-extracted requirement fields into a conversation — only
 * fields actually present in `patch` are overwritten, so "2 chambres"
 * alone never nulls out a commune already on file (same rule as
 * applyListingCorrection above, product spec §9 "do not repeatedly ask for
 * information already provided").
 *
 * @param {number} id
 * @param {Object} patch Any of CONVERSATION_REQUIREMENT_FIELDS.
 * @returns {Object} The updated conversation row.
 */
function updateConversationRequirements(id, patch = {}) {
  const sets = [];
  const params = { id };

  for (const field of CONVERSATION_REQUIREMENT_FIELDS) {
    const value = patch[field];
    if (value === undefined || value === null || value === '') continue;
    sets.push(`${field} = @${field}`);
    params[field] = value;
  }

  if (sets.length === 0) return getConversation(id);

  sets.push('updated_at = CURRENT_TIMESTAMP');
  db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getConversation(id);
}

/** Record which properties (Supabase ids) were last shown, so a follow-up like "le premier" resolves. */
function setLastShownProperties(id, propertyIds) {
  db.prepare(`UPDATE conversations SET last_shown_property_ids = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(toJsonText(propertyIds || []), id);
  return getConversation(id);
}

function setSelectedProperty(id, propertyId) {
  db.prepare(`UPDATE conversations SET selected_property_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(toNullable(propertyId), id);
  return getConversation(id);
}

/** Toggle AI auto-reply for a conversation — false while a human agent has taken over (§17). */
function setConversationAiActive(id, aiActive) {
  db.prepare(`UPDATE conversations SET ai_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(aiActive ? 1 : 0, id);
  return getConversation(id);
}

function assignConversationAgent(id, agentName) {
  db.prepare(`UPDATE conversations SET assigned_agent = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(toNullable(agentName), id);
  return getConversation(id);
}

/** Internal admin notes (§19) — never sent to the customer. */
function updateConversationNotes(id, notes) {
  db.prepare(`UPDATE conversations SET notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .run(toNullable(notes), id);
  return getConversation(id);
}

const CONVERSATIONS_LIST_LIMIT_DEFAULT = 50;
const CONVERSATIONS_LIST_LIMIT_MAX = 100;

/** `%` and `_` typed into an admin search box are text, not wildcards. */
function likeTerm(value) {
  const term = String(value ?? '').trim();
  if (!term) return null;
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function resolvePage(limit, offset, { max, fallback }) {
  const parsedLimit = Number.parseInt(limit, 10);
  const parsedOffset = Number.parseInt(offset, 10);
  return {
    limit: Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), max) : fallback,
    offset: Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0,
  };
}

/**
 * Paginated conversation list for the admin dashboard, most recently
 * updated first, each row including a preview of its latest message so the
 * list view doesn't need a separate query per row.
 *
 * `id DESC` breaks `updated_at` ties so a page boundary can never repeat or
 * skip a row. The latest message is ONE join on MAX(id) (indexed by
 * conversation_id) rather than a correlated sub-select per column.
 *
 * `summary` is unfiltered, so a filtered page never makes the other state
 * chips read as zero — the same rule listAllViewingRequests follows.
 *
 * @param {Object} [options]
 * @param {string} [options.state] Filter to one conversationState.js state.
 * @param {string} [options.q] Matches the customer's wa_id, the assigned agent or the notes.
 * @param {boolean|string} [options.aiActive] true/'1' = AI replying, false/'0' = a human has taken over.
 * @param {number} [options.limit]
 * @param {number} [options.offset]
 * @returns {{total: number, limit: number, offset: number, count: number, data: Object[], summary: Object}}
 */
function listConversations({ state, q, aiActive, limit, offset } = {}) {
  const where = [];
  const params = {};

  if (state) {
    where.push('c.state = @state');
    params.state = state;
  }
  const term = likeTerm(q);
  if (term) {
    where.push(`(c.wa_id LIKE @q ESCAPE '\\' OR COALESCE(c.assigned_agent, '') LIKE @q ESCAPE '\\'
                 OR COALESCE(c.notes, '') LIKE @q ESCAPE '\\')`);
    params.q = term;
  }
  if (aiActive !== undefined && aiActive !== null && aiActive !== '') {
    where.push('c.ai_active = @aiActive');
    params.aiActive = aiActive === true || aiActive === '1' || aiActive === 'true' ? 1 : 0;
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = resolvePage(limit, offset, {
    max: CONVERSATIONS_LIST_LIMIT_MAX, fallback: CONVERSATIONS_LIST_LIMIT_DEFAULT,
  });

  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM conversations c ${whereClause}`).get(params);

  const rows = db
    .prepare(
      `SELECT c.*,
              lm.text       AS last_message,
              lm.direction  AS last_message_direction,
              lm.sender     AS last_message_sender,
              lm.created_at AS last_message_at,
              (SELECT COUNT(*) FROM messages mc WHERE mc.conversation_id = c.id) AS message_count
       FROM conversations c
       LEFT JOIN messages lm
         ON lm.id = (SELECT MAX(m.id) FROM messages m WHERE m.conversation_id = c.id)
       ${whereClause}
       ORDER BY c.updated_at DESC, c.id DESC
       LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, ...page });

  const byState = Object.fromEntries(
    db.prepare('SELECT state AS k, COUNT(*) AS n FROM conversations GROUP BY state').all().map((r) => [r.k, r.n]),
  );
  const { humanHandled } = db
    .prepare('SELECT COUNT(*) AS humanHandled FROM conversations WHERE ai_active = 0 AND state != \'CLOSED\'')
    .get();

  return {
    total,
    limit: page.limit,
    offset: page.offset,
    count: rows.length,
    data: rows.map(parseConversationRow),
    summary: { byState, humanHandled },
  };
}

/**
 * @param {number} conversationId
 * @param {'inbound'|'outbound'} direction
 * @param {Object} [options]
 * @param {string} [options.wamid]
 * @param {string} [options.text]
 * @param {'customer'|'ai'|'agent'|'system'} [options.sender] Defaults to 'customer' for an
 *   inbound message (an inbound message on a conversation IS the customer, by
 *   construction); an outbound one with no sender stays NULL rather than guessed.
 * @param {string} [options.intent] The classification that routed this message, if any.
 * @param {Array<string|{name: string}>} [options.toolCalls] Assistant tools behind an outbound reply.
 * @returns {Object} The stored message row.
 */
function recordMessage(conversationId, direction, { wamid, text, sender, intent, toolCalls } = {}) {
  if (!conversationId) throw new Error('recordMessage requires conversationId');
  if (direction !== 'inbound' && direction !== 'outbound') {
    throw new Error(`recordMessage: direction must be 'inbound' or 'outbound', got '${direction}'`);
  }
  const resolvedSender = sender ?? (direction === 'inbound' ? 'customer' : null);
  if (resolvedSender !== null && !MESSAGE_SENDERS.includes(resolvedSender)) {
    throw new Error(`recordMessage: sender must be one of ${MESSAGE_SENDERS.join(', ')}, got '${resolvedSender}'`);
  }
  const resolvedIntent = typeof intent === 'string' && /^[a-z_]{1,40}$/.test(intent) ? intent : null;
  const toolNames = Array.isArray(toolCalls)
    ? [...new Set(toolCalls.map((c) => (typeof c === 'string' ? c : c?.name)).filter(Boolean))]
    : [];
  const info = db
    .prepare(
      `INSERT INTO messages (conversation_id, direction, wamid, text, sender, intent, tool_calls)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      conversationId, direction, toNullable(wamid), toNullable(text), resolvedSender, resolvedIntent,
      toolNames.length ? JSON.stringify(toolNames) : null,
    );
  return parseMessageRow(db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(info.lastInsertRowid)));
}

function parseMessageRow(row) {
  if (!row) return row;
  return { ...row, tool_calls: fromJsonText(row.tool_calls, []) };
}

/**
 * The most recent `limit` messages in chronological order, plus the thread's
 * real size — what the admin transcript shows. A long thread shows its END
 * (where the conversation is now), and says how many earlier messages exist.
 */
function getLatestMessagesForAdmin(conversationId, limit = 200) {
  const rows = db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?')
    .all(conversationId, limit)
    .reverse()
    .map(parseMessageRow);
  const { total } = db.prepare('SELECT COUNT(*) AS total FROM messages WHERE conversation_id = ?').get(conversationId);
  return { messages: rows, total };
}

/** Full transcript for a conversation, oldest first — for admin dashboard / agent handoff context (§48). */
function getMessages(conversationId, limit = 200) {
  return db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id ASC LIMIT ?')
    .all(conversationId, limit);
}

/**
 * The most recent `limit` messages, still returned oldest-first (chronological)
 * so they drop straight into a chat-completions `messages` array — unlike
 * `getMessages` above (which is "oldest N", right for a short admin
 * transcript view but wrong for a bounded recent-context window on a long
 * conversation). Used by services/buyerConversation.js.
 */
function getRecentMessages(conversationId, limit = 10) {
  const rows = db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?')
    .all(conversationId, limit);
  return rows.reverse();
}

const LEAD_FIELDS = [
  'conversation_id', 'wa_id', 'name', 'source', 'property_id', 'transaction_type',
  'commune', 'quartier', 'price_min', 'price_max', 'bedrooms', 'requirements_summary',
  'status', 'assigned_agent', 'communes', 'development_id', 'contact_channel', 'recorded_by',
  'move_story', 'city',
];

/**
 * Create a lead — every serious enquiry becomes one (product spec §18).
 *
 * @param {Object} data Subset of LEAD_FIELDS; `wa_id` is required.
 * @returns {Object} The new lead row.
 */
function createLead(data = {}) {
  if (!data.wa_id) throw new Error('createLead requires wa_id');

  const fields = LEAD_FIELDS.filter((f) => data[f] !== undefined);
  const info = db
    .prepare(
      `INSERT INTO leads (${fields.join(', ')}, status, last_interaction_at)
       VALUES (${fields.map((f) => `@${f}`).join(', ')}, @status, CURRENT_TIMESTAMP)`,
    )
    .run({ ...Object.fromEntries(fields.map((f) => [f, data[f]])), status: data.status || 'NEW' });

  return getLead(Number(info.lastInsertRowid));
}

/**
 * A desk "mise en relation" (services/teamIntroduction.js): the lead and its
 * agent assignment in one transaction, so it is never in nobody's inbox.
 */
function recordTeamIntroductionLead({ agentId, assignedAgent, ...data }) {
  return db.transaction(() => {
    const lead = createLead(data);
    return assignLead(lead.id, { agentId, assignedAgent });
  })();
}

/**
 * Lead sources that are one customer reaching one agent (or the desk putting
 * them in touch). Not the "Trouver pour moi" / buyer-assistant requests,
 * which are pushed to several agencies (lead_matches), not addressed to one,
 * and not 'listing-visit-request', which is counted through its
 * viewing_requests row instead.
 */
const INTERACTION_LEAD_SOURCES = [
  'listing-whatsapp-enquiry', 'agent-profile-inquiry', 'project-enquiry', 'team-introduction',
  // WhatsApp from an agent's profile / the directory, through our number
  // (services/contactRelay.js, 2026-11-09).
  'agent-profile-whatsapp',
];

/**
 * The engine half of /admin/contacts (2026-11-15): the same interactions as
 * getInteractionCounts, one row each instead of counted — enquiries and desk
 * introductions (with the customer's number), visit requests, and the
 * "Un client vous contacte" alerts web pairs with its taps. Newest first,
 * `limit` per kind; `created_at` is returned as stored (leads/viewings are
 * SQLite datetime text in UTC, alerts are ISO).
 */
function listContactLog({ since, limit = 3000 } = {}) {
  const cap = Math.min(Math.max(Number(limit) || 3000, 1), 5000);
  const p = { since, cap };
  const leads = db
    .prepare(
      `SELECT id, source, wa_id, name, agent_id, property_id, development_id, status, created_at,
              contact_followup_answer, contact_channel
         FROM leads
        WHERE created_at >= datetime(@since)
          AND source IN (${INTERACTION_LEAD_SOURCES.map((s) => `'${s}'`).join(', ')})
        ORDER BY created_at DESC, id DESC
        LIMIT @cap`,
    )
    .all(p);
  const viewings = db
    .prepare(
      // vr.* rather than a column list: visit_mode (video visits) is not on
      // every database yet. The COALESCEd agent/listing come after it and win.
      `SELECT vr.*, COALESCE(vr.agent_id, l.agent_id) AS agent_id,
              COALESCE(vr.property_id, l.property_id) AS property_id,
              l.wa_id, l.name, l.source AS lead_source
         FROM viewing_requests vr
         LEFT JOIN leads l ON l.id = vr.lead_id
        WHERE vr.created_at >= datetime(@since)
        ORDER BY vr.created_at DESC, vr.id DESC
        LIMIT @cap`,
    )
    .all(p);
  const tapAlerts = db
    .prepare(
      `SELECT id, property_id, agent_id, kind, intent, visitor_key, created_at, sent_via, answer, answered_at,
              customer_name, customer_phone, lead_id, viewing_request_id, outcome, outcome_at
         FROM contact_tap_alerts
        WHERE datetime(created_at) >= datetime(@since, '-1 day')
        ORDER BY created_at DESC, id DESC
        LIMIT @cap`,
    )
    .all(p);
  return { since, leads, viewings, tapAlerts };
}

/**
 * The engine half of /admin/interactions: every customer → agent interaction
 * this database holds since `since`, grouped by what the web side needs to
 * attribute it (an agent id when the row names one, else the listing, whose
 * agent web reads from Postgres). `contacted` counts the rows the agent (or
 * the desk) moved past NEW.
 */
function getInteractionCounts({ since }) {
  const p = { since };
  const leads = db
    .prepare(
      `SELECT source, agent_id, property_id, COUNT(*) AS n,
              SUM(CASE WHEN status <> 'NEW' THEN 1 ELSE 0 END) AS contacted
         FROM leads
        WHERE created_at >= datetime(@since)
          AND source IN (${INTERACTION_LEAD_SOURCES.map((s) => `'${s}'`).join(', ')})
        GROUP BY source, agent_id, property_id`,
    )
    .all(p);
  const viewings = db
    .prepare(
      `SELECT COALESCE(vr.agent_id, l.agent_id) AS agent_id,
              COALESCE(vr.property_id, l.property_id) AS property_id,
              COUNT(*) AS n,
              SUM(CASE WHEN vr.first_response_at IS NOT NULL OR vr.direct_contact_at IS NOT NULL THEN 1 ELSE 0 END) AS contacted
         FROM viewing_requests vr
         LEFT JOIN leads l ON l.id = vr.lead_id
        WHERE vr.created_at >= datetime(@since)
        GROUP BY COALESCE(vr.agent_id, l.agent_id), COALESCE(vr.property_id, l.property_id)`,
    )
    .all(p);
  // created_at is ISO here ('2026-11-08T…'); datetime() normalises both sides.
  const contactTaps = db
    .prepare(
      `SELECT agent_id, property_id, kind, COUNT(*) AS n,
              SUM(CASE WHEN answer IN ('REPLIED', 'VISIT_SET') THEN 1 ELSE 0 END) AS replied,
              SUM(CASE WHEN answer = 'VISIT_SET' THEN 1 ELSE 0 END) AS visit_set,
              SUM(CASE WHEN answer = 'NOTHING' THEN 1 ELSE 0 END) AS nothing_received
         FROM contact_tap_alerts
        WHERE sent_via IS NOT NULL AND datetime(created_at) >= datetime(@since)
        GROUP BY agent_id, property_id, kind`,
    )
    .all(p);
  const num = (v) => (v == null ? null : Number(v));
  return {
    since,
    leads: leads.map((r) => ({
      source: r.source, agentId: num(r.agent_id), propertyId: num(r.property_id), count: r.n, contacted: r.contacted || 0,
    })),
    viewings: viewings.map((r) => ({
      agentId: num(r.agent_id), propertyId: num(r.property_id), count: r.n, contacted: r.contacted || 0,
    })),
    // "Un client vous contacte" alerts and what the agents answered. Not added
    // to any total: the tap itself is already counted by web.
    contactTaps: contactTaps.map((r) => ({
      agentId: num(r.agent_id), propertyId: num(r.property_id), kind: r.kind,
      alerted: r.n, replied: r.replied || 0, nothing: r.nothing_received || 0, visitSet: r.visit_set || 0,
    })),
  };
}

function getLead(id) {
  return db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
}

/** Most recent lead tied to a conversation, or undefined — lets a tool executor
 *  (services/openai.js's buyer assistant) reuse an existing lead instead of
 *  creating a duplicate one per tool call within the same conversation. */
function getLeadByConversationId(conversationId) {
  return db
    .prepare('SELECT * FROM leads WHERE conversation_id = ? ORDER BY id DESC LIMIT 1')
    .get(conversationId);
}

const LEAD_STATUSES = [
  'NEW', 'CONTACTED', 'QUALIFIED', 'VIEWING_REQUESTED', 'VIEWING_COMPLETED', 'CONVERTED', 'LOST',
];

function updateLeadStatus(id, status) {
  if (!LEAD_STATUSES.includes(status)) {
    throw new Error(`updateLeadStatus: unknown status '${status}' (expected one of ${LEAD_STATUSES.join(', ')})`);
  }
  db.prepare(
    `UPDATE leads SET status = ?, updated_at = CURRENT_TIMESTAMP, last_interaction_at = CURRENT_TIMESTAMP WHERE id = ?`,
  ).run(status, id);
  return getLead(id);
}

/**
 * Admin dashboard's Request Assignment Routing — writes both the real id
 * and the display-name string together (see LEADS_EXTENDED_COLUMNS' doc
 * comment above): `agent_id` is the precise signal going forward, while
 * `assigned_agent` keeps every existing name-based lookup working for leads
 * assigned before this column existed. Passing `agentId: null` un-assigns.
 *
 * @param {number} id
 * @param {{agentId: number|null, assignedAgent: string|null}} patch
 */
function assignLead(id, { agentId, assignedAgent } = {}) {
  db.prepare(
    `UPDATE leads SET agent_id = ?, assigned_agent = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
  ).run(toNullable(agentId), toNullable(assignedAgent), id);
  return getLead(id);
}

/** Fields a lead requirements edit may touch — the "Recherche personnalisée" columns POST /leads already accepts. */
const LEAD_REQUIREMENT_FIELDS = [
  'transaction_type', 'commune', 'communes', 'quartier', 'price_min', 'price_max', 'bedrooms', 'requirements_summary',
];

/**
 * Customer-initiated edit of their own lead (web/'s Messages & Visites
 * "Modifier ma recherche"). Only fields actually present in `patch` are
 * touched; a field explicitly set to null clears it (e.g. removing a
 * bedroom preference) — same `null` un-sets / `undefined` leave-alone
 * convention as assignLead's `agentId: null`, not
 * updateConversationRequirements's "empty value is a no-op" rule (that one
 * exists for AI-extracted patches, where an empty match is never a
 * deliberate clear).
 *
 * @param {number} id
 * @param {Object} patch Any of LEAD_REQUIREMENT_FIELDS.
 * @returns {Object} The updated lead row.
 */
function updateLeadRequirements(id, patch = {}) {
  const sets = [];
  const params = { id };

  for (const field of LEAD_REQUIREMENT_FIELDS) {
    if (patch[field] === undefined) continue;
    sets.push(`${field} = @${field}`);
    params[field] = toNullable(patch[field]);
  }

  if (sets.length === 0) return getLead(id);

  sets.push('updated_at = CURRENT_TIMESTAMP');
  db.prepare(`UPDATE leads SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getLead(id);
}

/**
 * Commune-sensitive reset — called when a "Modifier ma recherche" edit
 * (routes/admin.js's PATCH /leads/:id) actually changes the commune. Every
 * existing pitch was made by an agent covering the *old* commune (Agent
 * Demand Feed's GET /leads/open filters by commune), so it's no longer a
 * relevant proposal once the request has moved elsewhere — kept around it
 * would just show the customer stale offers for a neighbourhood they're no
 * longer searching in. A hard delete, not a soft-archive flag: no archived
 * table/column exists anywhere else in this schema, and nothing currently
 * reads a lead's past proposals once they're gone (getLeadProposals only
 * ever fetches the live set).
 *
 * Resets `pitches_count` to 0 (the real gate `listOpenLeads`/
 * `createLeadProposal` check against MAX_PITCHES_PER_LEAD) and `status`
 * back to 'NEW' so the request is fully eligible again in the new commune's
 * open-lead feed, exactly as if freshly submitted there.
 *
 * @param {number} id
 * @returns {Object} The updated lead row.
 */
function resetLeadProposals(id) {
  db.transaction(() => {
    db.prepare('DELETE FROM lead_proposals WHERE lead_id = ?').run(id);
    db.prepare(
      `UPDATE leads SET pitches_count = 0, status = 'NEW', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    ).run(id);
  })();
  return getLead(id);
}

function getLeadsByStatus(status, limit = 50) {
  return status
    ? db.prepare('SELECT * FROM leads WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, limit)
    : db.prepare('SELECT * FROM leads ORDER BY id DESC LIMIT ?').all(limit);
}

/** Every lead ever tied to a conversation, most recent first — full enquiry history for the admin conversation detail view (§19), unlike getLeadByConversationId's single most-recent row. */
function getLeadsByConversation(conversationId) {
  return db.prepare('SELECT * FROM leads WHERE conversation_id = ? ORDER BY id DESC').all(conversationId);
}

const LEADS_LIST_LIMIT_DEFAULT = 50;
const LEADS_LIST_LIMIT_MAX = 100;

/**
 * Paginated lead list for the admin dashboard.
 *
 * @param {Object} [options]
 * @param {string} [options.status] Filter to one LEAD_STATUSES value.
 * @param {number[]} [options.propertyIds] Filter to leads on these property ids.
 * @param {string} [options.assignedAgent] Filter to leads whose `assigned_agent`
 *   matches this exact string — see the column's own comment for why this is
 *   a display-name string, not an id, and the fragility that implies.
 * @param {number} [options.agentId] Filter to leads whose real `agent_id`
 *   matches — the precise signal Request Assignment Routing writes (see
 *   assignLead below); OR'd alongside propertyIds/assignedAgent, not a
 *   replacement for either, since plenty of pre-existing leads only ever
 *   got the display-name column set.
 * @param {string} [options.waId] Filter to one submitter's own leads (customer inquiry history).
 * @param {number} [options.limit]
 * @param {number} [options.offset]
 * @returns {{total: number, limit: number, offset: number, count: number, data: Object[]}}
 */
function listLeads({ status, propertyIds, assignedAgent, agentId, matchedAgentId, waId, q, unassigned, limit, offset } = {}) {
  const where = [];
  const params = {};
  // /admin/leads search: the customer's name or number, the request text, the
  // commune. `%`/`_` typed by an admin are text (likeTerm escapes them).
  const search = likeTerm(q);
  if (search) {
    where.push(`(name LIKE @q ESCAPE '\\' OR wa_id LIKE @q ESCAPE '\\' OR COALESCE(requirements_summary, '') LIKE @q ESCAPE '\\'
      OR COALESCE(commune, '') LIKE @q ESCAPE '\\' OR COALESCE(assigned_agent, '') LIKE @q ESCAPE '\\')`);
    params.q = search;
  }
  // No agent chosen by hand yet. A request tied to a listing still has that
  // listing's agent — the console shows it — but nobody assigned it.
  if (unassigned) where.push('agent_id IS NULL');
  if (status) {
    where.push('status = @status');
    params.status = status;
  }
  // Customer inquiry history (web/) — a customer's own submitted leads,
  // looked up by their phone number (same digits-only wa_id shape a lead's
  // wa_id column already holds).
  if (waId) {
    where.push('wa_id = @waId');
    params.waId = waId;
  }
  // Agent dashboard's Lead Activity Stream (web/) — "this agent's own
  // inbox" is the OR of two different ownership signals, not just one:
  // leads tied to any of this agent's real property_ids (the remote
  // Postgres properties.id, per this column's own inline comment above),
  // OR a general inquiry with no property_id yet that was still addressed
  // to this agent by name (assigned_agent — see submitInquiryAction in
  // web/app/(site)/agents/[id]/actions.js, which writes the agent's display
  // name there, not an id). Without the OR, a property_id-only filter
  // silently dropped every property_id: null lead from an agent's own
  // dashboard even when assigned_agent named them directly — caught during
  // manual QA of the agent-profile inquiry form. No IN-clause placeholder
  // helper exists in better-sqlite3 for a variable-length array, so the
  // property_id branch builds one @p0, @p1, ... param per id explicitly.
  //
  // `matchedAgentId` is the fourth ownership signal, added with the automated
  // dispatcher: a request the engine PUSHED to this agency is theirs to work
  // even though it names no property of theirs and was never assigned to them
  // by hand. Without it the whole point of the push would be lost — the agent
  // gets a WhatsApp alert about a request that then isn't in their dashboard.
  const hasPropertyIds = Array.isArray(propertyIds) && propertyIds.length > 0;
  const hasAssignedAgent = !!assignedAgent;
  const hasAgentId = Number.isFinite(agentId);
  const hasMatchedAgentId = Number.isFinite(matchedAgentId);
  if (hasPropertyIds || hasAssignedAgent || hasAgentId || hasMatchedAgentId) {
    const ownerClauses = [];
    if (hasPropertyIds) {
      const placeholders = propertyIds.map((id, i) => {
        params[`p${i}`] = id;
        return `@p${i}`;
      });
      ownerClauses.push(`property_id IN (${placeholders.join(', ')})`);
    }
    if (hasAssignedAgent) {
      ownerClauses.push('assigned_agent = @assignedAgent');
      params.assignedAgent = assignedAgent;
    }
    if (hasAgentId) {
      ownerClauses.push('agent_id = @agentId');
      params.agentId = agentId;
    }
    if (hasMatchedAgentId) {
      ownerClauses.push(
        'EXISTS (SELECT 1 FROM lead_matches lm WHERE lm.lead_id = leads.id AND lm.agent_id = @matchedAgentId)',
      );
      params.matchedAgentId = matchedAgentId;
    }
    where.push(`(${ownerClauses.join(' OR ')})`);
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const parsedLimit = Number.parseInt(limit, 10);
  const resolvedLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), LEADS_LIST_LIMIT_MAX)
    : LEADS_LIST_LIMIT_DEFAULT;
  const parsedOffset = Number.parseInt(offset, 10);
  const resolvedOffset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM leads ${whereClause}`).get(params);
  const data = db
    .prepare(`SELECT * FROM leads ${whereClause} ORDER BY id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: resolvedLimit, offset: resolvedOffset });

  return { total, limit: resolvedLimit, offset: resolvedOffset, count: data.length, data };
}

const OPEN_LEADS_LIMIT_DEFAULT = 50;
const OPEN_LEADS_LIMIT_MAX = 100;
const MAX_PITCHES_PER_LEAD = 7;

/**
 * Agent Demand Feed — "Trouver pour moi" requests with no listing attached
 * yet, not already capped out, filtered to the communes an agent covers.
 * Returns full rows (including wa_id/name) deliberately — stripping those
 * for the privacy boundary is routes/admin.js's job (GET /leads/open), so
 * this function stays correct for any future caller that legitimately does
 * need them (an admin view, say).
 *
 * @param {Object} [options]
 * @param {string[]} [options.communes] Real commune names (agents.primary_communes) to match against leads.commune.
 * @param {number} [options.limit]
 * @returns {{total: number, limit: number, count: number, data: Object[]}}
 */
function listOpenLeads({ communes, limit } = {}) {
  const where = [
    'property_id IS NULL',
    'pitches_count < @maxPitches',
    "status NOT IN ('CONVERTED', 'LOST')",
  ];
  const params = { maxPitches: MAX_PITCHES_PER_LEAD };

  const hasCommunes = Array.isArray(communes) && communes.length > 0;
  if (hasCommunes) {
    const placeholders = communes.map((c, i) => {
      params[`c${i}`] = c;
      return `@c${i}`;
    });
    where.push(`commune IN (${placeholders.join(', ')})`);
  } else {
    // No real commune signal at all (an agent with none set yet) must never
    // fall through to "every open request in the system" — same defensive
    // posture listViewingRequestsForOwner already takes with `0 = 1`.
    where.push('0 = 1');
  }

  const whereClause = `WHERE ${where.join(' AND ')}`;
  const parsedLimit = Number.parseInt(limit, 10);
  const resolvedLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), OPEN_LEADS_LIMIT_MAX)
    : OPEN_LEADS_LIMIT_DEFAULT;

  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM leads ${whereClause}`).get(params);
  const data = db
    .prepare(`SELECT * FROM leads ${whereClause} ORDER BY id DESC LIMIT @limit`)
    .all({ ...params, limit: resolvedLimit });

  return { total, limit: resolvedLimit, count: data.length, data };
}

/**
 * One agent pitching one of their own listings against an open request.
 * Enforces both real limits at the DB layer, not just in the UI: the
 * 7-pitch cap (MAX_PITCHES_PER_LEAD) and one-pitch-per-agent
 * (UNIQUE(lead_id, agent_id) on lead_proposals) — a request re-submitted
 * after the UI's own check raced past it still can't violate either.
 *
 * @param {{leadId: number, agentId: number, propertyId: number}} input
 * @returns {Object} the new lead_proposals row
 */
function createLeadProposal({ leadId, agentId, propertyId }) {
  const lead = getLead(leadId);
  if (!lead) throw new Error('Not found');
  if (lead.pitches_count >= MAX_PITCHES_PER_LEAD) {
    throw new Error('Ce bien a déjà atteint le nombre maximum de propositions.');
  }

  let info;
  try {
    info = db
      .prepare('INSERT INTO lead_proposals (lead_id, agent_id, property_id) VALUES (?, ?, ?)')
      .run(leadId, agentId, propertyId);
  } catch (err) {
    if (/UNIQUE constraint failed/.test(err.message)) {
      throw new Error('Vous avez déjà proposé un bien pour cette demande.');
    }
    throw err;
  }

  db.prepare('UPDATE leads SET pitches_count = pitches_count + 1 WHERE id = ?').run(leadId);
  return db.prepare('SELECT * FROM lead_proposals WHERE id = ?').get(Number(info.lastInsertRowid));
}

/**
 * How many pitches this agent has made since `since` — the real monthly
 * quota counter behind the agent dashboard's "propositions restantes".
 *
 * There is deliberately no `agent_pitch_usage` table. `lead_proposals`
 * already IS the usage record: one row per pitch, with a real `created_at`,
 * written by createLeadProposal below. A separate counter table would be a
 * second source of truth that drifts the first time a proposal is deleted
 * (resetLeadProposals does exactly that when a lead's commune changes) or a
 * write is retried.
 *
 * The window is passed in rather than computed here so the caller owns the
 * "month" definition — web/ resolves it from the same clock it renders with.
 *
 * @param {{agentId: number, since: string}} input `since` is an ISO string.
 * @returns {number}
 */
function countAgentProposalsSince({ agentId, since }) {
  const row = db
    .prepare('SELECT count(*) AS n FROM lead_proposals WHERE agent_id = ? AND created_at >= ?')
    .get(Number(agentId), since);
  return row ? row.n : 0;
}

/**
 * Bulk fetch for the customer-side "Messages & Visites" merge (web/lib/
 * customerInquiries.js) — one round trip for all of a customer's own leads
 * rather than one per lead.
 * @param {number[]} leadIds
 * @returns {Object[]}
 */
function getLeadProposals(leadIds) {
  if (!Array.isArray(leadIds) || leadIds.length === 0) return [];
  const placeholders = leadIds.map((_, i) => `@l${i}`).join(', ');
  const params = Object.fromEntries(leadIds.map((id, i) => [`l${i}`, id]));
  return db
    .prepare(`SELECT * FROM lead_proposals WHERE lead_id IN (${placeholders}) ORDER BY created_at DESC`)
    .all(params);
}

/**
 * Everything /admin's matching console needs, in one round trip.
 *
 * Real counts only. "Response rate" is matches that have a real
 * lead_proposals row from the same agency — an agency that was pushed a
 * request and answered it with a property. Nothing here estimates: a window
 * with no pushes reports zeros, not a projection.
 *
 * @param {{since: string}} options ISO timestamp — the window start.
 */
/**
 * Demand report for developers and the /admin/demande page: what customers
 * have ASKED for, by commune × transaction × bedrooms × budget band.
 *
 * Only structured requests count — a lead with no commune (a visit request,
 * a listing or project enquiry) names a property, not a need. A multi-commune
 * request counts once in each commune it names, and the per-cell `customers`
 * figure counts distinct wa_ids so one person asking three times is one
 * customer. Budget bands read `price_max` (what they can pay), falling back to
 * `price_min`; a request with neither lands in band `null` ("budget non
 * précisé") rather than being guessed into one.
 *
 * Supply (matching live listings) is NOT computed here — listings are in
 * Postgres; web/lib/demandReport.js joins the two.
 */
const DEMAND_BUDGET_BANDS = {
  location: [300, 600, 1000, 2000],
  vente: [50000, 100000, 250000, 500000],
};

function demandBudgetBand(transactionType, priceMin, priceMax) {
  const bands = DEMAND_BUDGET_BANDS[transactionType];
  const value = priceMax ?? priceMin;
  if (!bands || value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const n = Number(value);
  for (let i = 0; i < bands.length; i += 1) {
    if (n < bands[i]) return { min: i === 0 ? null : bands[i - 1], max: bands[i] };
  }
  return { min: bands[bands.length - 1], max: null };
}

function getDemandReport({ since, limit = 40 } = {}) {
  const rows = db
    .prepare(
      `SELECT wa_id, commune, communes, transaction_type, bedrooms, price_min, price_max, created_at
         FROM leads
        WHERE created_at >= datetime(@since)
          AND (commune IS NOT NULL OR communes IS NOT NULL)`,
    )
    .all({ since });

  const cells = new Map();
  const communeTotals = new Map();
  const customersAll = new Set();

  for (const row of rows) {
    let communes = [];
    if (row.communes) {
      try {
        const parsed = JSON.parse(row.communes);
        if (Array.isArray(parsed)) communes = parsed.filter((c) => typeof c === 'string' && c.trim());
      } catch { /* fall back to the single column */ }
    }
    if (!communes.length && row.commune) communes = [row.commune];
    customersAll.add(row.wa_id);
    const tx = row.transaction_type === 'vente' ? 'vente' : row.transaction_type === 'location' ? 'location' : null;
    const band = demandBudgetBand(tx, row.price_min, row.price_max);
    const bedrooms = Number.isFinite(Number(row.bedrooms)) && row.bedrooms !== null ? Number(row.bedrooms) : null;

    for (const commune of communes) {
      const key = [commune, tx, bedrooms, band?.min ?? '', band?.max ?? ''].join('|');
      let cell = cells.get(key);
      if (!cell) {
        cell = {
          commune, transaction_type: tx, bedrooms,
          budget_min: band?.min ?? null, budget_max: band?.max ?? null,
          requests: 0, customers: new Set(), last_request_at: null,
        };
        cells.set(key, cell);
      }
      cell.requests += 1;
      cell.customers.add(row.wa_id);
      if (!cell.last_request_at || row.created_at > cell.last_request_at) cell.last_request_at = row.created_at;

      const total = communeTotals.get(commune) || { commune, requests: 0, customers: new Set() };
      total.requests += 1;
      total.customers.add(row.wa_id);
      communeTotals.set(commune, total);
    }
  }

  const finish = (entry) => ({ ...entry, customers: entry.customers.size });
  const sortByDemand = (a, b) => b.customers - a.customers || b.requests - a.requests;

  return {
    since,
    requests: rows.length,
    customers: customersAll.size,
    cells: [...cells.values()].map(finish).sort(sortByDemand).slice(0, Math.max(1, Math.min(200, Number(limit) || 40))),
    communes: [...communeTotals.values()].map(finish).sort(sortByDemand),
  };
}

/**
 * Requests addressed to ONE agent, listing or project: they reach that party
 * through their own path (viewing notifications, listing enquiry, profile
 * enquiry, project enquiry, desk introduction) and are never offered to
 * several agencies. Everything else is an open request ("trouvez-moi un
 * bien") and goes through the matching. Listed by exclusion so a new open
 * form is matched by default rather than silently dropped.
 *
 * Before 2026-11-10 /admin/matching counted these as "requests with no
 * agency": on production 9 of the 10 requests in 30 days were directed ones,
 * so the page reported handled enquiries as lost.
 */
const DIRECTED_LEAD_SOURCES = [
  'listing-visit-request',
  // A customer who tapped an agent's WhatsApp and left their number, or a
  // visit the agent set after such a tap (services/directVisit.js, 2026-11-20).
  'listing-direct-visit',
  'listing-whatsapp-enquiry',
  'agent-profile-inquiry',
  'agent-profile-whatsapp',
  'project-enquiry',
  'team-introduction',
  'admin',
];

function isOpenRequestSource(source) {
  return !DIRECTED_LEAD_SOURCES.includes(String(source || ''));
}

const OPEN_SOURCE_SQL = `COALESCE(l.source, '') NOT IN (${DIRECTED_LEAD_SOURCES.map((s) => `'${s}'`).join(', ')})`;

function getMatchingStats({ since }) {
  const p = { since };
  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS leads,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM lead_matches m WHERE m.lead_id = l.id) THEN 1 ELSE 0 END) AS leads_dispatched,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM lead_matches m WHERE m.lead_id = l.id AND m.claimed_at IS NOT NULL)
                  THEN 1 ELSE 0 END) AS leads_claimed,
         SUM(CASE WHEN (SELECT MIN(m.claimed_at) FROM lead_matches m WHERE m.lead_id = l.id)
                       <= datetime(l.created_at, '+60 minutes') THEN 1 ELSE 0 END) AS claimed_within_hour,
         SUM(CASE WHEN l.dispatch_desk_alerted_at IS NOT NULL THEN 1 ELSE 0 END) AS desk_alerts
       FROM leads l
       WHERE l.created_at >= datetime(@since) AND ${OPEN_SOURCE_SQL}`,
    )
    .get(p);
  const pushes = db
    .prepare(
      `SELECT COUNT(*) AS pushes,
              SUM(CASE WHEN m.status = 'FAILED' THEN 1 ELSE 0 END) AS failed_pushes,
              SUM(CASE WHEN m.claimed_at IS NOT NULL THEN 1 ELSE 0 END) AS claims,
              SUM(CASE WHEN m.declined_at IS NOT NULL THEN 1 ELSE 0 END) AS declines
       FROM lead_matches m WHERE m.created_at >= datetime(@since)`,
    )
    .get(p);
  const proposals = db.prepare('SELECT COUNT(*) AS n FROM lead_proposals WHERE created_at >= datetime(@since)').get(p).n;
  const directed = db
    .prepare(
      `SELECT COUNT(*) AS n FROM leads l WHERE l.created_at >= datetime(@since) AND NOT (${OPEN_SOURCE_SQL})`,
    )
    .get(p).n;
  const directedBySource = db
    .prepare(
      `SELECT l.source AS source, COUNT(*) AS n FROM leads l
        WHERE l.created_at >= datetime(@since) AND NOT (${OPEN_SOURCE_SQL})
        GROUP BY l.source ORDER BY n DESC`,
    )
    .all(p);

  // Open requests that reached nobody — where to recruit. `reason` is the desk
  // alert the request earned (no commune, no agency), NULL on requests from
  // before matching in waves.
  const uncovered = db
    .prepare(
      `SELECT COALESCE(l.commune, 'Non précisée') AS commune, COUNT(*) AS n,
              MAX(l.dispatch_desk_reason) AS reason
       FROM leads l
       WHERE l.created_at >= datetime(@since) AND ${OPEN_SOURCE_SQL}
         AND NOT EXISTS (SELECT 1 FROM lead_matches m WHERE m.lead_id = l.id)
       GROUP BY COALESCE(l.commune, 'Non précisée')
       ORDER BY n DESC`,
    )
    .all(p);

  const byCommune = db
    .prepare(
      `SELECT COALESCE(l.commune, 'Non précisée') AS commune,
              COUNT(*) AS leads,
              COALESCE(SUM(mm.pushes), 0) AS pushes,
              COALESCE(SUM(mm.claims), 0) AS claims,
              COALESCE(SUM(pp.answers), 0) AS answers
       FROM leads l
       LEFT JOIN (SELECT lead_id, COUNT(*) AS pushes,
                         SUM(CASE WHEN claimed_at IS NOT NULL THEN 1 ELSE 0 END) AS claims
                    FROM lead_matches GROUP BY lead_id) mm ON mm.lead_id = l.id
       LEFT JOIN (SELECT lead_id, COUNT(*) AS answers FROM lead_proposals GROUP BY lead_id) pp ON pp.lead_id = l.id
       WHERE l.created_at >= datetime(@since) AND ${OPEN_SOURCE_SQL}
       GROUP BY COALESCE(l.commune, 'Non précisée')
       ORDER BY leads DESC`,
    )
    .all(p);

  const byAgent = db
    .prepare(
      `SELECT m.agent_id,
              m.agent_phone,
              COUNT(*) AS pushes,
              SUM(CASE WHEN m.claimed_at IS NOT NULL THEN 1 ELSE 0 END) AS claims,
              SUM(CASE WHEN m.declined_at IS NOT NULL THEN 1 ELSE 0 END) AS declines,
              SUM(CASE WHEN pr.id IS NOT NULL THEN 1 ELSE 0 END) AS answers,
              MIN(m.rank) AS best_rank,
              MIN(m.wave) AS best_wave
       FROM lead_matches m
       LEFT JOIN lead_proposals pr ON pr.lead_id = m.lead_id AND pr.agent_id = m.agent_id
       WHERE m.created_at >= datetime(@since)
       GROUP BY m.agent_id, m.agent_phone
       ORDER BY pushes DESC`,
    )
    .all(p);

  return {
    since,
    totals: {
      leads: totals.leads || 0,
      leads_dispatched: totals.leads_dispatched || 0,
      leads_claimed: totals.leads_claimed || 0,
      claimed_within_hour: totals.claimed_within_hour || 0,
      desk_alerts: totals.desk_alerts || 0,
      pushes: pushes.pushes || 0,
      failed_pushes: pushes.failed_pushes || 0,
      claims: pushes.claims || 0,
      declines: pushes.declines || 0,
      proposals,
      directed,
    },
    directedBySource,
    uncovered,
    byCommune,
    byAgent,
  };
}

const LEAD_MATCHES_LIST_LIMIT_DEFAULT = 25;
const LEAD_MATCHES_LIST_LIMIT_MAX = 100;
const LEAD_MATCH_STATUS_FILTERS = ['NOTIFIED', 'FAILED', 'ANSWERED', 'UNANSWERED', 'CLAIMED', 'DECLINED'];

/**
 * One row per (request, agency) push — the /admin/matching table.
 *
 * The "property" half of a match is `lead_proposals`: the agency's own answer
 * with a real listing. It joins one-to-one (UNIQUE lead_id, agent_id on both
 * tables), so a row carries `proposed_property_id` only when that agency
 * actually proposed something. Nothing pairs a buyer with a property the
 * agency never chose.
 *
 * Budget filters test OVERLAP between the requested range and the lead's own
 * range, with a missing bound treated as open — "300–800" matches a lead that
 * said "up to 500". A lead that stated no budget at all is excluded once a
 * budget filter is set, rather than matching every range.
 *
 * Timestamps are compared through datetime(): `created_at` is SQLite's
 * 'YYYY-MM-DD HH:MM:SS', and a raw ISO 'YYYY-MM-DDTHH…' compares lexically
 * wrong on the boundary day (' ' sorts before 'T').
 */
function listLeadMatches({
  since, commune, budgetMin, budgetMax, minScore, status, agentId, limit, offset,
} = {}) {
  const where = [];
  const params = {};
  if (agentId != null && agentId !== '' && Number.isFinite(Number(agentId))) {
    where.push('m.agent_id = @agentId');
    params.agentId = Number(agentId);
  }
  if (since) {
    where.push('m.created_at >= datetime(@since)');
    params.since = since;
  }
  if (commune === '__none__') {
    where.push('l.commune IS NULL');
  } else if (commune) {
    where.push('l.commune = @commune');
    params.commune = commune;
  }
  const min = Number(budgetMin);
  const max = Number(budgetMax);
  if (budgetMin != null && budgetMin !== '' && Number.isFinite(min)) {
    where.push('(l.price_min IS NOT NULL OR l.price_max IS NOT NULL)');
    where.push('COALESCE(l.price_max, l.price_min) >= @budgetMin');
    params.budgetMin = min;
  }
  if (budgetMax != null && budgetMax !== '' && Number.isFinite(max)) {
    where.push('(l.price_min IS NOT NULL OR l.price_max IS NOT NULL)');
    where.push('COALESCE(l.price_min, l.price_max) <= @budgetMax');
    params.budgetMax = max;
  }
  const score = Number(minScore);
  if (minScore != null && minScore !== '' && Number.isFinite(score)) {
    where.push('m.score >= @minScore');
    params.minScore = score;
  }
  if (status) {
    if (!LEAD_MATCH_STATUS_FILTERS.includes(status)) throw new Error(`Invalid match status '${status}'`);
    if (status === 'ANSWERED') where.push('p.id IS NOT NULL');
    else if (status === 'CLAIMED') where.push('m.claimed_at IS NOT NULL');
    else if (status === 'DECLINED') where.push('m.declined_at IS NOT NULL');
    else if (status === 'UNANSWERED') {
      where.push("p.id IS NULL AND m.claimed_at IS NULL AND m.declined_at IS NULL AND m.status = 'NOTIFIED'");
    }
    else {
      where.push('m.status = @status');
      params.status = status;
    }
  }
  const whereClause = where.length ? `WHERE ${[...new Set(where)].join(' AND ')}` : '';
  const page = resolvePage(limit, offset, { max: LEAD_MATCHES_LIST_LIMIT_MAX, fallback: LEAD_MATCHES_LIST_LIMIT_DEFAULT });

  const fromJoin = `FROM lead_matches m
    JOIN leads l ON l.id = m.lead_id
    LEFT JOIN lead_proposals p ON p.lead_id = m.lead_id AND p.agent_id = m.agent_id`;

  const { total } = db.prepare(`SELECT COUNT(*) AS total ${fromJoin} ${whereClause}`).get(params);
  const data = db
    .prepare(
      `SELECT m.id, m.lead_id, m.agent_id, m.agent_phone, m.rank, m.score, m.status, m.error, m.created_at,
              m.wave, m.matched_commune, m.neighbour_of, m.level, m.claimed_at, m.declined_at, m.answer_channel,
              l.name AS lead_name, l.wa_id AS lead_wa_id, l.commune, l.transaction_type,
              l.price_min, l.price_max, l.bedrooms, l.status AS lead_status,
              p.property_id AS proposed_property_id, p.created_at AS proposed_at
       ${fromJoin} ${whereClause}
       ORDER BY m.id DESC
       LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, ...page });

  // Facets over the same time window only — every option offered returns rows.
  const windowClause = since ? 'WHERE m.created_at >= datetime(@since)' : '';
  const windowParams = since ? { since } : {};
  const communes = db
    .prepare(
      `SELECT l.commune AS commune, COUNT(*) AS n
       FROM lead_matches m JOIN leads l ON l.id = m.lead_id
       ${windowClause}
       GROUP BY l.commune ORDER BY n DESC`,
    )
    .all(windowParams);
  const scoreRange = db
    .prepare(`SELECT MIN(m.score) AS min, MAX(m.score) AS max FROM lead_matches m ${windowClause}`)
    .get(windowParams);

  return {
    total, limit: page.limit, offset: page.offset, count: data.length, data,
    facets: { communes, scoreRange },
  };
}

/**
 * Enquiry and viewing counts for a page of customers, keyed by wa_id — one
 * query for the whole page, never one per row.
 */
function countLeadsByWaIds(waIds) {
  const ids = [...new Set((waIds || []).map((id) => String(id).replace(/\D/g, '')).filter(Boolean))].slice(0, 200);
  if (ids.length === 0) return {};
  const placeholders = ids.map((_, i) => `@w${i}`).join(', ');
  const params = Object.fromEntries(ids.map((id, i) => [`w${i}`, id]));
  const rows = db
    .prepare(
      `SELECT l.wa_id,
              COUNT(DISTINCT l.id)  AS leads,
              COUNT(DISTINCT vr.id) AS viewings,
              MAX(l.created_at)     AS last_lead_at,
              MIN(vr.created_at)    AS first_viewing_at
       FROM leads l
       LEFT JOIN viewing_requests vr ON vr.lead_id = l.id
       WHERE l.wa_id IN (${placeholders})
       GROUP BY l.wa_id`,
    )
    .all(params);
  // firstViewingAt: the referral credit rule (web lib/referralRules.js) counts
  // a visit request as the customer's "real action".
  return Object.fromEntries(rows.map((r) => [r.wa_id, {
    leads: r.leads, viewings: r.viewings, lastLeadAt: r.last_lead_at, firstViewingAt: r.first_viewing_at,
  }]));
}

/**
 * The engine half of /admin/telemetry's performance cards, over one window.
 *
 * "Delivery health" is deliberately built from what this engine can PROVE:
 * a send the WhatsApp API accepted vs one it refused (lead_matches.status),
 * and — the only real proof a message arrived — an agent who then answered
 * (first_response_at). Chakra does not forward Meta's delivery receipts, so
 * nothing here claims a "delivered" count.
 */
function getLeadAnalytics({ since }) {
  const p = { since };
  const pairs = (sql) => Object.fromEntries(db.prepare(sql).all(p).map((r) => [r.k ?? 'NONE', r.n]));
  const leadsBySource = pairs(
    'SELECT source AS k, COUNT(*) AS n FROM leads WHERE created_at >= datetime(@since) GROUP BY source',
  );
  const leadsByCommune = db
    .prepare(
      `SELECT commune, COUNT(*) AS n FROM leads
       WHERE created_at >= datetime(@since) AND commune IS NOT NULL
       GROUP BY commune ORDER BY n DESC LIMIT 10`,
    )
    .all(p);
  const viewingsByCommune = db
    .prepare(
      `SELECT COALESCE(vr.commune, l.commune) AS commune, COUNT(*) AS n
       FROM viewing_requests vr JOIN leads l ON l.id = vr.lead_id
       WHERE vr.created_at >= datetime(@since) AND COALESCE(vr.commune, l.commune) IS NOT NULL
       GROUP BY COALESCE(vr.commune, l.commune) ORDER BY n DESC LIMIT 10`,
    )
    .all(p);
  const pushes = pairs(
    'SELECT status AS k, COUNT(*) AS n FROM lead_matches WHERE created_at >= datetime(@since) GROUP BY status',
  );
  const viewing = db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN routing_type = 'DIRECT_WA' THEN 1 ELSE 0 END)        AS direct,
              SUM(CASE WHEN routing_type = 'CENTRAL_FALLBACK' THEN 1 ELSE 0 END) AS central,
              SUM(CASE WHEN routing_type = 'DIRECT_WA' AND first_response_at IS NOT NULL THEN 1 ELSE 0 END) AS answered,
              SUM(CASE WHEN sla_alerted_at IS NOT NULL THEN 1 ELSE 0 END)        AS escalated
       FROM viewing_requests WHERE created_at >= datetime(@since)`,
    )
    .get(p);
  const outbound = db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages WHERE direction = 'outbound' AND created_at >= datetime(@since)`,
    )
    .get(p);
  return {
    since,
    leadsBySource,
    leadsByCommune,
    viewingsByCommune,
    pushes: { notified: pushes.NOTIFIED || 0, failed: pushes.FAILED || 0 },
    viewings: {
      total: viewing.total || 0,
      direct: viewing.direct || 0,
      central: viewing.central || 0,
      answered: viewing.answered || 0,
      escalated: viewing.escalated || 0,
    },
    conversationReplies: outbound.n || 0,
  };
}

/**
 * Records that the automated dispatcher pushed a request to one agency.
 *
 * `INSERT OR IGNORE`, not a plain INSERT: UNIQUE(lead_id, agent_id) is what
 * guarantees an agency is never pushed the same request twice, and a
 * re-dispatch (a retry after a partial failure, a lead edited and re-matched)
 * must be a silent no-op for agencies already notified rather than an error
 * that aborts the whole sweep.
 *
 * @param {{leadId: number, agentId: number, agentPhone?: string|null, rank?: number|null,
 *          score?: number|null, channel?: string, status?: string, error?: string|null}} input
 * @returns {{created: boolean, row: Object|null}}
 */
function recordLeadMatch({
  leadId, agentId, agentPhone = null, rank = null, score = null,
  channel = 'whatsapp', status = 'NOTIFIED', error = null,
  wave = null, matchedCommune = null, neighbourOf = null, level = null,
}) {
  const info = db
    .prepare(
      `INSERT OR IGNORE INTO lead_matches
         (lead_id, agent_id, agent_phone, rank, score, channel, status, error, wave, matched_commune, neighbour_of, level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      Number(leadId), Number(agentId), agentPhone, rank, score, channel, status, error,
      wave, matchedCommune, neighbourOf, level,
    );

  const row = db
    .prepare('SELECT * FROM lead_matches WHERE lead_id = ? AND agent_id = ?')
    .get(Number(leadId), Number(agentId));
  return { created: info.changes > 0, row: row || null };
}

/**
 * Flips a match to FAILED after the fact — the dispatcher writes the row
 * first (so a crash mid-send still leaves evidence the agency was selected)
 * and downgrades it only if the send genuinely failed.
 */
function markLeadMatchFailed({ leadId, agentId, error }) {
  db.prepare(
    `UPDATE lead_matches SET status = 'FAILED', error = ? WHERE lead_id = ? AND agent_id = ?`,
  ).run(String(error || '').slice(0, 500), Number(leadId), Number(agentId));
}

/** Every agency this request was pushed to, best-ranked first. */
function getLeadMatches(leadId) {
  return db
    .prepare('SELECT * FROM lead_matches WHERE lead_id = ? ORDER BY rank IS NULL, rank ASC, id ASC')
    .all(Number(leadId));
}

/**
 * Responsiveness, per agency, over a real window — the share of pushed
 * requests they actually answered with a proposal.
 *
 * Both halves are real rows, never an estimate: `matched` counts
 * lead_matches, `answered` counts how many of those same leads the agency
 * also has a lead_proposals row for. An agency with no pushes yet returns
 * `matched: 0`, and the caller treats that as neutral rather than as a
 * zero score — a brand-new agency has not been unresponsive, it has not been
 * given anything.
 *
 * @param {{since: string}} options ISO timestamp.
 * @returns {Map<number, {matched: number, answered: number}>}
 */
function getAgentResponsivenessSince({ since }) {
  // "Answered" since 2026-11-10 = the agency did something with the alert:
  // claimed it, said "Pas dispo", or proposed a listing. Before, only a
  // proposal counted, which an agency without matching stock could never make.
  // datetime() on both sides: created_at is 'YYYY-MM-DD HH:MM:SS' and `since`
  // an ISO string, which compare wrong as text on the boundary day.
  const rows = db
    .prepare(
      `SELECT m.agent_id AS agent_id,
              COUNT(*) AS matched,
              SUM(CASE WHEN p.id IS NOT NULL OR m.claimed_at IS NOT NULL OR m.declined_at IS NOT NULL
                       THEN 1 ELSE 0 END) AS answered
       FROM lead_matches m
       LEFT JOIN lead_proposals p
         ON p.lead_id = m.lead_id AND p.agent_id = m.agent_id
       WHERE m.created_at >= datetime(?) AND m.status = 'NOTIFIED'
       GROUP BY m.agent_id`,
    )
    .all(since);
  return new Map(rows.map((r) => [Number(r.agent_id), { matched: r.matched, answered: r.answered || 0 }]));
}

/**
 * How many requests this agency was pushed within a window — the input to the
 * dispatcher's own fairness cap, so one agency doesn't absorb every lead in a
 * busy commune while its neighbours get none.
 */
function countAgentMatchesSince({ agentId, since }) {
  const row = db
    .prepare('SELECT count(*) AS n FROM lead_matches WHERE agent_id = ? AND created_at >= datetime(?)')
    .get(Number(agentId), since);
  return row ? row.n : 0;
}

/** One match row by id (the WhatsApp button payload names it). */
function getLeadMatchById(id) {
  return db.prepare('SELECT * FROM lead_matches WHERE id = ?').get(Number(id)) || null;
}

/** This agency's match on this request, or null. */
/**
 * The latest request alert sent to this number since `sinceIso` that went out
 * (not FAILED), or null — what a typed reply from an agency is read against
 * (services/agentMinBudget.js). Compared through datetime(): created_at is
 * SQLite's 'YYYY-MM-DD HH:MM:SS', the bound value an ISO string.
 */
function latestLeadMatchTo(waId, sinceIso) {
  const wa = String(waId || '').replace(/\D/g, '');
  if (!wa) return null;
  return db
    .prepare(
      `SELECT * FROM lead_matches
        WHERE REPLACE(REPLACE(REPLACE(COALESCE(agent_phone, ''), '+', ''), ' ', ''), '-', '') = ?
          AND status <> 'FAILED'
          AND datetime(created_at) >= datetime(?)
        ORDER BY datetime(created_at) DESC, id DESC LIMIT 1`,
    )
    .get(wa, sinceIso) || null;
}

/** Stamp the one "how to answer" hint on a match; true only the first time. */
function markLeadMatchTextHinted(matchId, iso) {
  return db
    .prepare('UPDATE lead_matches SET text_hint_at = ? WHERE id = ? AND text_hint_at IS NULL')
    .run(iso, Number(matchId)).changes > 0;
}

function getLeadMatchForAgent(leadId, agentId) {
  return db.prepare('SELECT * FROM lead_matches WHERE lead_id = ? AND agent_id = ?').get(Number(leadId), Number(agentId)) || null;
}

/** Agencies that have claimed this request ("Je m'en occupe"). */
function countLeadClaims(leadId) {
  return db.prepare('SELECT COUNT(*) AS n FROM lead_matches WHERE lead_id = ? AND claimed_at IS NOT NULL').get(Number(leadId)).n;
}

/**
 * Record an agency's claim, inside one transaction with the cap check, so two
 * agencies tapping in the same second cannot both become the fourth taker.
 * A claim stands once made; a "Pas dispo" can be turned into a claim while
 * room remains (the agency changed its mind), never the other way round.
 *
 * @returns {{outcome: 'claimed'|'already-claimed'|'full', claims: number}}
 */
function claimLeadMatch({ matchId, maxClaims, channel = 'whatsapp' }) {
  return db.transaction(() => {
    const match = db.prepare('SELECT * FROM lead_matches WHERE id = ?').get(Number(matchId));
    if (!match) return { outcome: 'missing', claims: 0 };
    const claims = db
      .prepare('SELECT COUNT(*) AS n FROM lead_matches WHERE lead_id = ? AND claimed_at IS NOT NULL')
      .get(match.lead_id).n;
    if (match.claimed_at) return { outcome: 'already-claimed', claims };
    if (claims >= maxClaims) return { outcome: 'full', claims };
    db.prepare(
      `UPDATE lead_matches SET claimed_at = CURRENT_TIMESTAMP, declined_at = NULL, answer_channel = ? WHERE id = ?`,
    ).run(channel, match.id);
    const after = claims + 1;
    if (after >= maxClaims) {
      db.prepare('UPDATE leads SET dispatch_closed_at = CURRENT_TIMESTAMP WHERE id = ? AND dispatch_closed_at IS NULL')
        .run(match.lead_id);
    }
    return { outcome: 'claimed', claims: after };
  })();
}

/** "Pas dispo". Ignored once the agency has claimed; the first answer otherwise stands. */
function declineLeadMatch({ matchId, channel = 'whatsapp' }) {
  const info = db
    .prepare(
      `UPDATE lead_matches SET declined_at = CURRENT_TIMESTAMP, answer_channel = ?
        WHERE id = ? AND claimed_at IS NULL AND declined_at IS NULL`,
    )
    .run(channel, Number(matchId));
  return info.changes > 0;
}

/**
 * @param {Object} data
 * @param {number} data.leadId
 * @param {number} [data.propertyId]
 * @param {string} [data.requestedTime] Free text — see the column comment above.
 * @returns {Object} The new viewing_requests row.
 */
/**
 * How the customer asked to see the home: NULL is a visit on site (every
 * request before 2026-11-13, and the default), 'video' a WhatsApp video call
 * with the agent (the app's "En vidéo"). Anything else is not a mode we know
 * and is stored as NULL, never guessed.
 */
const VISIT_MODES = Object.freeze(['video']);
function normalizeVisitMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return VISIT_MODES.includes(mode) ? mode : null;
}

function createViewingRequest({ leadId, propertyId, requestedTime, preferredSlotAt = null, batchId = null, visitMode = null } = {}) {
  if (!leadId) throw new Error('createViewingRequest requires leadId');
  const info = db
    .prepare(
      `INSERT INTO viewing_requests (lead_id, property_id, requested_time, preferred_slot_at, batch_id, visit_mode)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(leadId, toNullable(propertyId), toNullable(requestedTime), toNullable(preferredSlotAt), toNullable(batchId), normalizeVisitMode(visitMode));
  return db.prepare('SELECT * FROM viewing_requests WHERE id = ?').get(Number(info.lastInsertRowid));
}

function getViewingRequest(id) {
  return db.prepare('SELECT * FROM viewing_requests WHERE id = ?').get(id);
}

/**
 * `decline_reason` on an already-live database.
 *
 * CREATE TABLE IF NOT EXISTS only applies to a fresh file, and production's
 * viewing_requests table predates this column — the exact schema-evolution
 * trap the admin dashboard's `notes` column already fell into (see this
 * file's migrateConversations). Same idempotent ALTER pattern, same reason.
 */
/**
 * Columns added to `viewing_requests` after it shipped.
 *
 * Every one of these must be nullable — `ALTER TABLE ADD COLUMN` cannot add
 * NOT NULL or UNIQUE to an existing SQLite table — which is also the honest
 * shape here: a request that has not been scheduled genuinely has no
 * scheduled time, and NULL says that where 0 or '' would not.
 *
 * `scheduled_at` is the one that unlocks the post-visit check-in. Note that
 * `requested_time` beside it is deliberately free text ("demain matin") and
 * always will be — it is what the CUSTOMER asked for. `scheduled_at` is what
 * the AGENT confirmed, as a real ISO-8601 instant, and only that can be
 * counted two hours forward from.
 *
 * It is stored in UTC, with a `Z`, NOT as `...+01:00` Kinshasa local time.
 * Both are unambiguous instants, but only one of them sorts: the check-in
 * sweep selects `WHERE scheduled_at <= ?` and SQLite compares TEXT
 * lexically, so a column mixing offsets — or mixing `+01:00` with a `Z`
 * cutoff — would silently return the wrong rows rather than failing. The
 * local wall-clock the agent agreed to is recovered for display by
 * converting back; the offset itself is applied once, at parse time, in
 * services/visitSchedule.js.
 *
 * `sla_alerted_at` and `checkin_sent_at` are per-ENTITY idempotence: job_runs
 * is keyed by job name and can only answer "did the sweep run", never "have
 * we already messaged this particular request". See services/scheduler.js.
 */
const VIEWING_REQUESTS_EXTENDED_COLUMNS = [
  // 'video' when the customer asked for a WhatsApp video call instead of a
  // visit on site (web app, 2026-11-13); NULL = on site. See normalizeVisitMode.
  ['visit_mode', 'TEXT'],
  ['decline_reason', 'TEXT'],
  ['scheduled_at', 'TEXT'],
  ['sla_alerted_at', 'TEXT'],
  ['checkin_sent_at', 'TEXT'],
  ['checkin_response', 'TEXT'],
  // Direct-to-agent routing (migrations/20260913_lead_routing_and_price_capture.sql).
  // `agent_id` is the Postgres agents.id the alert actually went to — or, once
  // `reassigned_at` is set, the agent an admin handed the request to.
  // `routing_type` is DIRECT_WA when a verified agent was alerted and
  // CENTRAL_FALLBACK when only Lukka Place's desk could be.
  ['agent_id', 'INTEGER'],
  ['routing_type', 'TEXT'],
  ['reassigned_at', 'TEXT'],
  // The agent's first answer, written once — response latency counts to it.
  ['first_response_at', 'TEXT'],
  // Why a viewing fell through, as a code, beside the free-text
  // `decline_reason`. `decline_reason_by` says who gave it: an agent declining
  // (the survey) and a customer disappointed by the visit (the 👎 check-in)
  // are different facts and are never merged into one.
  ['decline_reason_code', 'TEXT'],
  ['decline_reason_by', 'TEXT'],
  // The listing's commune, copied from Postgres at notify time. A visit request
  // names a listing, not a commune, so `leads.commune` is NULL on every one of
  // them — and commune is not a column in Postgres either. Without this copy
  // /admin/viewings could only filter by commune by fetching every property id
  // in that commune first, which does not survive 30k listings.
  ['commune', 'TEXT'],
  // Where the agent's latest answer came from — WHATSAPP (the Accepter /
  // Autre créneau / Décliner buttons or a typed 1/2/3) or DASHBOARD (the
  // agent portal's Visites tab). Before the dashboard went through the same
  // response path as WhatsApp, an answer given there changed the status and
  // left no trace that anybody had answered at all.
  ['agent_response_via', 'TEXT'],
  // The last time a customer-facing message about this request (confirmed,
  // new slot, declined with alternatives, cancelled) was ACCEPTED by Chakra.
  // Accepted, not delivered: Chakra does not forward Meta's receipts, and a
  // customer outside the 24h window never receives a session message. NULL
  // after an answer is the admin console's cue that nobody told the customer.
  ['customer_notified_at', 'TEXT'],
  // Who called off a CANCELLED visit: 'CUSTOMER' (Espace Client) or 'AGENT'
  // (the dashboard). A customer changing their plans must never read as the
  // agent failing them in response metrics, and the customer's own timeline
  // says which it was. NULL on older rows and on admin overrides.
  ['cancelled_by', 'TEXT'],
  // Structured booking (2026-09-29, web VisitSlotPicker): the exact instant the
  // customer picked, UTC with a Z. `requested_time` still carries the French
  // phrase generated from it, so every existing reader and message is
  // unchanged. Pinned as scheduled_at when the agent accepts a PENDING request.
  ['preferred_slot_at', 'TEXT'],
  // One "Mes visites" submission of up to four listings shares a batch id.
  ['batch_id', 'TEXT'],
  // Bon de visite: when the agent was asked "la visite a-t-elle eu lieu ?"
  // (once per request), their answer (DONE | NOT_DONE), when, and the receipt
  // sent to the customer — its text kept verbatim as the proof of
  // introduction, its time stamped only when Chakra accepted it. The agent's
  // DONE never sets status COMPLETED: that stays the customer's check-in.
  ['agent_done_asked_at', 'TEXT'],
  ['agent_completed_at', 'TEXT'],
  ['agent_visit_outcome', 'TEXT'],
  ['visit_receipt_text', 'TEXT'],
  ['visit_receipt_sent_at', 'TEXT'],
  // The customer's 1-5 star rating of the AGENT (services/agentReviews.js),
  // copied here once Postgres agent_reviews accepted it. Postgres is the
  // record the storefront reads; this copy is what lets the Espace Client
  // and the WhatsApp flow know the visit is already rated without a round trip.
  ['agent_rating', 'INTEGER'],
  ['agent_rated_at', 'TEXT'],
  // Direct contact (2026-11-07). An agent who writes to or calls the customer
  // from their own phone leaves nothing on our side — a chat between two
  // personal numbers is invisible to this system. These record that it
  // happened, when somebody tells us: the agent (the 2-hour "Avez-vous
  // déjà contacté le client ?" check, or their dashboard) or the desk.
  // `direct_contact_at` is when it was RECORDED, never a guess at when the
  // agent actually wrote; it does not touch `first_response_at`, which stays
  // the latency of an answer given through our own loop.
  ['contact_check_sent_at', 'TEXT'],
  ['direct_contact_at', 'TEXT'],
  ['direct_contact_channel', 'TEXT'],
  ['direct_contact_by', 'TEXT'],
  // The agent's new-time proposal and the customer's answer (2026-11-09).
  // `proposal_sent_at`: when the latest proposal was sent to the customer
  // (each new proposal resets the other two). `proposal_reminded_at`: the one
  // reminder, sent when the customer stayed silent. `proposal_refused_at`: the
  // customer said the time does not suit them, and the agent was asked again.
  ['proposal_sent_at', 'TEXT'],
  ['proposal_reminded_at', 'TEXT'],
  ['proposal_refused_at', 'TEXT'],
  // Customer visit reminders (services/customerAlerts.js, 2026-11-10): the
  // evening before and 2 h before, each stamped before it is sent.
  ['reminder_eve_sent_at', 'TEXT'],
  ['reminder_soon_sent_at', 'TEXT'],
  // Same customer, same listing, still unanswered when the agent answered
  // another of their requests (2026-11-11): closed as CANCELLED with the id of
  // the request that was answered. The admin shows them as one; the customer's
  // own list leaves them out. closeDuplicateViewings.
  ['duplicate_of', 'INTEGER'],
  // When the agent's "déjà loué / vendu" answer on THIS request took the
  // listing off the site (services/viewingNotifications.js takeListingOffMarket).
  ['listing_closed_at', 'TEXT'],
];

/** viewing_requests.direct_contact_channel — same words as leads.contact_channel. */
const DIRECT_CONTACT_CHANNELS = ['whatsapp', 'phone', 'in_person', 'other'];

/** viewing_requests.direct_contact_by — who told us. */
const DIRECT_CONTACT_SOURCES = ['AGENT_WHATSAPP', 'AGENT_DASHBOARD', 'DESK'];

/** viewing_requests.agent_visit_outcome. */
const AGENT_VISIT_OUTCOMES = ['DONE', 'NOT_DONE'];

/** viewing_requests.agent_response_via. */
const AGENT_RESPONSE_CHANNELS = ['WHATSAPP', 'DASHBOARD'];

/** What a customer can answer to the post-visit check-in. */
const CHECKIN_RESPONSES = ['GOOD', 'BAD', 'AGENT_ABSENT'];

function migrateViewingRequests() {
  const existing = new Set(
    db.prepare('PRAGMA table_info(viewing_requests)').all().map((c) => c.name),
  );
  const missing = VIEWING_REQUESTS_EXTENDED_COLUMNS.filter(([name]) => !existing.has(name));
  if (missing.length === 0) return [];

  db.transaction(() => {
    for (const [name, type] of missing) {
      db.exec(`ALTER TABLE viewing_requests ADD COLUMN ${name} ${type}`);
    }
  })();

  const added = missing.map(([name]) => name);
  console.log(`[db] viewing_requests schema migrated — added column(s): ${added.join(', ')}`);
  return added;
}

migrateViewingRequests();

/**
 * `pending_agent_actions.amount` — the figure we read back to an agent and are
 * waiting for them to confirm (CLOSING_PRICE_CONFIRM). Nullable: every other
 * pending kind carries no amount. Same idempotent ALTER as above.
 */
function migratePendingAgentActions() {
  const existing = new Set(
    db.prepare('PRAGMA table_info(pending_agent_actions)').all().map((c) => c.name),
  );
  if (existing.has('amount')) return false;
  db.exec('ALTER TABLE pending_agent_actions ADD COLUMN amount REAL');
  console.log('[db] pending_agent_actions schema migrated — added column(s): amount');
  return true;
}

migratePendingAgentActions();

// Indexes for the admin console's sorts and filters. Every list there is
// ORDER BY + LIMIT/OFFSET, which stays a bounded index walk only when the sort
// and filter columns are indexed — without these, each page load is a full
// scan plus a sort, and that is what stops a console at tens of thousands of
// rows. IF NOT EXISTS: re-running on every boot is a no-op.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_conversations_updated_at ON conversations (updated_at, id);
  CREATE INDEX IF NOT EXISTS idx_conversations_ai_active  ON conversations (ai_active);
  CREATE INDEX IF NOT EXISTS idx_leads_created_at         ON leads (created_at);
  CREATE INDEX IF NOT EXISTS idx_leads_commune            ON leads (commune);
  CREATE INDEX IF NOT EXISTS idx_lead_matches_created_at  ON lead_matches (created_at);
  CREATE INDEX IF NOT EXISTS idx_lead_proposals_agent     ON lead_proposals (lead_id, agent_id);
  CREATE INDEX IF NOT EXISTS idx_viewing_requests_created ON viewing_requests (created_at);
  CREATE INDEX IF NOT EXISTS idx_viewing_requests_status  ON viewing_requests (status);
  CREATE INDEX IF NOT EXISTS idx_viewing_requests_agent   ON viewing_requests (agent_id);
  CREATE INDEX IF NOT EXISTS idx_viewing_requests_commune ON viewing_requests (commune);
`);

// The agent dashboard's ownership filters (listLeads, listViewingRequestsForOwner).
// Every agent page load asks "leads on MY property ids, OR addressed to me by
// name, OR assigned to my id" — and none of those three columns was indexed,
// so each call was a full scan of `leads`. That is invisible at six leads and
// is the first thing to fall over when 1,000 agents open their inbox. SQLite
// can answer an OR of indexed predicates with a multi-index union; it cannot
// when any branch is unindexed.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_leads_property_id           ON leads (property_id);
  CREATE INDEX IF NOT EXISTS idx_leads_assigned_agent        ON leads (assigned_agent);
  CREATE INDEX IF NOT EXISTS idx_leads_agent_id              ON leads (agent_id);
  CREATE INDEX IF NOT EXISTS idx_viewing_requests_property   ON viewing_requests (property_id);
`);

/**
 * One viewing request joined to the customer who made it.
 *
 * Every handler in the agent feedback loop needs both halves at once — the
 * request to update and the lead's wa_id to reply to — and fetching them
 * separately invites a handler that updates a status and then messages
 * nobody because the lead lookup was forgotten.
 */
function getViewingRequestWithLead(id) {
  return db
    .prepare(
      `SELECT v.*, l.wa_id AS lead_wa_id, l.name AS lead_name, l.id AS lead_row_id
         FROM viewing_requests v
         JOIN leads l ON l.id = v.lead_id
        WHERE v.id = ?`,
    )
    .get(id);
}

const CUSTOMER_VIEWINGS_LIMIT_DEFAULT = 50;
const CUSTOMER_VIEWINGS_LIMIT_MAX = 100;

/**
 * One customer's own viewing requests, newest first — web/'s Espace Client
 * visit timeline. Scoped through the parent lead's `wa_id`, the same identity
 * every customer read in web/ is keyed on; web/ passes the signed-in account's
 * own stored phone, never a value from the browser.
 *
 * Only what a customer may see. No agent id, routing type or response-latency
 * stamps, and a decline reason only when the CUSTOMER gave it — an agent's
 * survey answer ("déjà loué") is for the desk, not for the person turned away.
 */
function listViewingRequestsForCustomer(waId, { limit } = {}) {
  const digits = String(waId || '').replace(/\D/g, '');
  if (!digits) return [];
  const parsed = Number.parseInt(limit, 10);
  const resolved = Number.isFinite(parsed)
    ? Math.min(Math.max(parsed, 1), CUSTOMER_VIEWINGS_LIMIT_MAX)
    : CUSTOMER_VIEWINGS_LIMIT_DEFAULT;
  return db
    .prepare(
      `SELECT vr.id, vr.lead_id, vr.property_id, vr.requested_time, vr.status, vr.scheduled_at,
              vr.created_at, vr.first_response_at, vr.sla_alerted_at, vr.checkin_response,
              vr.cancelled_by, vr.preferred_slot_at, vr.batch_id, vr.agent_visit_outcome,
              vr.agent_completed_at, vr.visit_receipt_sent_at, vr.agent_rating, vr.visit_mode,
              CASE WHEN vr.decline_reason_by = 'CUSTOMER' THEN vr.decline_reason_code END AS customer_reason_code
         FROM viewing_requests vr
         JOIN leads l ON l.id = vr.lead_id
        WHERE l.wa_id = @waId AND vr.duplicate_of IS NULL
        ORDER BY vr.created_at DESC, vr.id DESC
        LIMIT @limit`,
    )
    .all({ waId: digits, limit: resolved });
}

const VIEWING_CANCELLED_BY = ['CUSTOMER', 'AGENT'];

function setViewingCancelledBy(id, by) {
  if (!VIEWING_CANCELLED_BY.includes(by)) {
    throw new Error(`setViewingCancelledBy: unknown author '${by}' (expected one of ${VIEWING_CANCELLED_BY.join(', ')})`);
  }
  db.prepare('UPDATE viewing_requests SET cancelled_by = ? WHERE id = ?').run(by, id);
  return getViewingRequest(id);
}

/**
 * A lead that asked to visit is at VIEWING_REQUESTED. Only advances from the
 * stages before a visit, so a request made after a completed or converted
 * lead never walks it backwards.
 *
 * The web visit form never set this (only the WhatsApp assistant did), so
 * every visit asked for on the site sat at NEW and the customer's own account
 * could not tell it was a visit at all.
 */
function markLeadViewingRequested(leadId) {
  db.prepare(
    `UPDATE leads
        SET status = 'VIEWING_REQUESTED', updated_at = CURRENT_TIMESTAMP, last_interaction_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status IN ('NEW', 'CONTACTED', 'QUALIFIED')`,
  ).run(leadId);
  return getLead(leadId);
}

/** Record why an agent turned a visit down. Free-form on purpose: '3' is
 *  "autre raison", and the words that follow it are the useful part. */
function setViewingDeclineReason(id, reason) {
  db.prepare('UPDATE viewing_requests SET decline_reason = ? WHERE id = ?')
    .run(toNullable(reason), id);
  return getViewingRequest(id);
}

/**
 * How long a question we asked an agent stays answerable. Same 24h as
 * SALE_PRICE_ASK_TTL_MS and for the same reason: a bare "1" typed three days
 * later is answering something else.
 */
const PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

/** Claim this sender's next message for a specific question. */
function setPendingAgentAction({ waId, kind, viewingRequestId, amount = null }) {
  if (!waId || !kind || !viewingRequestId) {
    throw new Error('setPendingAgentAction requires waId, kind and viewingRequestId');
  }
  // One open question per number: a newer viewing question replaces any
  // availability question still open (see pending_listing_actions).
  db.prepare('DELETE FROM pending_listing_actions WHERE wa_id = ?').run(String(waId));
  db.prepare(
    `INSERT INTO pending_agent_actions (wa_id, kind, viewing_request_id, amount, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (wa_id) DO UPDATE SET
       kind = excluded.kind,
       viewing_request_id = excluded.viewing_request_id,
       amount = excluded.amount,
       created_at = excluded.created_at`,
  ).run(
    String(waId),
    String(kind),
    Number(viewingRequestId),
    Number.isFinite(Number(amount)) && amount !== null ? Number(amount) : null,
    new Date().toISOString(),
  );
  return getPendingAgentAction(waId);
}

/** The question this sender still owes us an answer to, if it hasn't aged out. */
function getPendingAgentAction(waId) {
  if (!waId) return undefined;
  const cutoff = new Date(Date.now() - PENDING_ACTION_TTL_MS).toISOString();
  return db
    .prepare('SELECT * FROM pending_agent_actions WHERE wa_id = ? AND created_at >= ?')
    .get(String(waId), cutoff);
}

/**
 * The availability check's pending question — see pending_listing_actions.
 * Replaces any viewing question this number still owes an answer to, the same
 * "newer question wins" rule setPendingAgentAction applies the other way.
 */
function setPendingListingAction({ waId, kind, propertyId, amount = null }) {
  if (!waId || !kind || !propertyId) {
    throw new Error('setPendingListingAction requires waId, kind and propertyId');
  }
  const wa = String(waId);
  db.prepare('DELETE FROM pending_agent_actions WHERE wa_id = ?').run(wa);
  db.prepare(
    `INSERT INTO pending_listing_actions (wa_id, kind, property_id, amount, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (wa_id) DO UPDATE SET
       kind = excluded.kind,
       property_id = excluded.property_id,
       amount = excluded.amount,
       created_at = excluded.created_at`,
  ).run(
    wa,
    String(kind),
    Number(propertyId),
    amount !== null && Number.isFinite(Number(amount)) ? Number(amount) : null,
    new Date().toISOString(),
  );
  return getPendingListingAction(wa);
}

/**
 * The availability question this sender still owes, or undefined. A row past
 * the 24h TTL is DELETED here rather than skipped, so a late reply falls
 * through to ordinary processing and can never be matched to it again.
 */
function getPendingListingAction(waId) {
  if (!waId) return undefined;
  const wa = String(waId);
  const cutoff = new Date(Date.now() - PENDING_ACTION_TTL_MS).toISOString();
  db.prepare('DELETE FROM pending_listing_actions WHERE wa_id = ? AND created_at < ?').run(wa, cutoff);
  return db.prepare('SELECT * FROM pending_listing_actions WHERE wa_id = ?').get(wa);
}

function clearPendingListingAction(waId) {
  if (!waId) return false;
  return db.prepare('DELETE FROM pending_listing_actions WHERE wa_id = ?').run(String(waId)).changes > 0;
}

/** Deletes every availability question past its TTL. Returns how many. */
function sweepStalePendingListingActions(now = Date.now()) {
  const cutoff = new Date(now - PENDING_ACTION_TTL_MS).toISOString();
  return db.prepare('DELETE FROM pending_listing_actions WHERE created_at < ?').run(cutoff).changes;
}

/** Whether this number owes us an answer to ANY question still in its window. */
function hasOpenAgentQuestion(waId) {
  return Boolean(getPendingAgentAction(waId) || getPendingListingAction(waId));
}

function clearPendingAgentAction(waId) {
  if (!waId) return false;
  return db.prepare('DELETE FROM pending_agent_actions WHERE wa_id = ?').run(String(waId)).changes > 0;
}

/**
 * Drop every WhatsApp question still open about ONE request. Used when the
 * agent answers somewhere else — the dashboard — so a "1" typed on WhatsApp
 * later cannot re-answer a request that is already settled (and message the
 * customer a second, contradictory time). Keyed by request, not by sender:
 * the dashboard knows which request, not which phone the question went to.
 */
function clearPendingAgentActionsForViewing(viewingRequestId) {
  if (!viewingRequestId) return 0;
  return db.prepare('DELETE FROM pending_agent_actions WHERE viewing_request_id = ?').run(viewingRequestId).changes;
}

/**
 * The customer-side twin. Same shape, same 24h TTL-on-read, different table —
 * see the CREATE TABLE comment for why they are not merged.
 */
function setPendingCustomerAction({ waId, kind, viewingRequestId }) {
  if (!waId || !kind || !viewingRequestId) {
    throw new Error('setPendingCustomerAction requires waId, kind and viewingRequestId');
  }
  db.prepare(
    `INSERT INTO pending_customer_actions (wa_id, kind, viewing_request_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (wa_id) DO UPDATE SET
       kind = excluded.kind,
       viewing_request_id = excluded.viewing_request_id,
       created_at = excluded.created_at`,
  ).run(String(waId), String(kind), Number(viewingRequestId), new Date().toISOString());
  return getPendingCustomerAction(waId);
}

function getPendingCustomerAction(waId) {
  if (!waId) return undefined;
  const cutoff = new Date(Date.now() - PENDING_ACTION_TTL_MS).toISOString();
  return db
    .prepare('SELECT * FROM pending_customer_actions WHERE wa_id = ? AND created_at >= ?')
    .get(String(waId), cutoff);
}

function clearPendingCustomerAction(waId) {
  if (!waId) return false;
  return db.prepare('DELETE FROM pending_customer_actions WHERE wa_id = ?').run(String(waId)).changes > 0;
}

/**
 * Withdraw any WhatsApp question still open with the customer about THIS
 * request — a visit they cancelled on the web must not stay answerable by a
 * typed "1" that would then mark it COMPLETED.
 */
function clearPendingCustomerActionsForViewing(viewingRequestId) {
  if (!viewingRequestId) return 0;
  return db.prepare('DELETE FROM pending_customer_actions WHERE viewing_request_id = ?').run(viewingRequestId).changes;
}

/**
 * viewing_requests.status has sat unused at its 'PENDING' default since the
 * column was added (see the CREATE TABLE comment above) — this is the first
 * real vocabulary and the first thing to ever transition it, for the agent
 * dashboard's Confirm/Cancel/Reschedule actions.
 */
/**
 * 'DECLINED' is deliberately NOT a synonym for 'CANCELLED'. Cancelled means
 * the visit was called off (either side, after it was agreed); declined means
 * the agent refused it outright — and only the second one should pull the
 * customer into the "here are three alternatives" recovery path. Collapsing
 * them would make the agent-response rate unmeasurable for the same reason
 * lead_matches and lead_proposals have to stay separate tables.
 *
 * The three WhatsApp buttons map onto the vocabulary the agent dashboard's
 * Visit Scheduler already renders rather than forking a parallel one:
 *   [✅ Accepter]       -> CONFIRMED   (same state the dashboard's Confirm sets)
 *   [🕒 Autre créneau]  -> RESCHEDULED (same state its Reprogrammer sets)
 *   [❌ Décliner]       -> DECLINED    (new — nothing could reach it before)
 */
const VIEWING_REQUEST_STATUSES = ['PENDING', 'CONFIRMED', 'RESCHEDULED', 'CANCELLED', 'DECLINED', 'COMPLETED'];

/**
 * 'COMPLETED' is reached only from the post-visit check-in, when the customer
 * says the visit happened (👍 or 👎). "Agent absent" is the opposite claim and
 * never completes a request.
 */
const ROUTING_TYPES = ['DIRECT_WA', 'CENTRAL_FALLBACK'];

/**
 * Why a viewing fell through. The first two are an agent's answers to the
 * decline survey, the next two a customer's answer to a 👎 check-in; OTHER is
 * either. PROPERTY_NO_LONGER_AVAILABLE is the only one that retires a listing.
 */
const DECLINE_REASON_CODES = [
  'PRICE_TOO_HIGH',
  'PROPERTY_NO_LONGER_AVAILABLE',
  'LOCATION_DESELECTED',
  'TERMS_UNACCEPTABLE',
  'OTHER',
];
const DECLINE_REASON_BY = ['AGENT', 'CUSTOMER'];

/**
 * @param {number} id
 * @param {{status?: string, requestedTime?: string}} patch `requestedTime`
 *   lets "Reprogrammer" propose a new free-text time in the same write as
 *   the status change, rather than a second round trip.
 */
function updateViewingRequest(id, { status, requestedTime } = {}) {
  if (status !== undefined && !VIEWING_REQUEST_STATUSES.includes(status)) {
    throw new Error(`updateViewingRequest: unknown status '${status}' (expected one of ${VIEWING_REQUEST_STATUSES.join(', ')})`);
  }
  if (status !== undefined) {
    db.prepare('UPDATE viewing_requests SET status = ? WHERE id = ?').run(status, id);
  }
  if (requestedTime !== undefined) {
    db.prepare('UPDATE viewing_requests SET requested_time = ? WHERE id = ?').run(toNullable(requestedTime), id);
  }
  return getViewingRequest(id);
}

/**
 * Record the concrete slot the agent confirmed.
 *
 * Kept separate from updateViewingRequest's `requestedTime` on purpose. That
 * one carries what the CUSTOMER asked for and stays free text forever
 * ("demain matin" is a real answer). This carries what the AGENT committed
 * to, as an offset-aware ISO-8601 instant, because the post-visit check-in
 * has to count two hours forward from it and cannot do that from a phrase.
 *
 * @param {number} id
 * @param {string|null} scheduledAt ISO-8601 in UTC (…Z) — see the column note.
 */
/**
 * Confirmed visits whose slot passed at least an hour ago and whose agent was
 * never asked whether it took place — the bon de visite sweep
 * (services/visitReceipt.js). `afterIso` stops a first deploy from asking
 * about visits from weeks ago.
 */
function listVisitsToAskAgentDone(beforeIso, afterIso) {
  return db
    .prepare(
      `SELECT v.*, l.wa_id AS lead_wa_id, l.name AS lead_name, l.id AS lead_row_id
         FROM viewing_requests v
         JOIN leads l ON l.id = v.lead_id
        WHERE v.status = 'CONFIRMED'
          AND v.scheduled_at IS NOT NULL
          AND v.scheduled_at <= ? AND v.scheduled_at >= ?
          AND v.agent_done_asked_at IS NULL
          AND v.agent_visit_outcome IS NULL
        ORDER BY v.scheduled_at ASC
        LIMIT 50`,
    )
    .all(beforeIso, afterIso);
}

function markAgentDoneAsked(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET agent_done_asked_at = COALESCE(agent_done_asked_at, ?) WHERE id = ?').run(at, id);
}

/**
 * The agent's answer, written once: a second tap, or the dashboard after
 * WhatsApp, changes nothing (`agent_visit_outcome IS NULL` in the WHERE).
 * @returns {boolean} whether this call recorded it.
 */
function recordAgentVisitOutcome(id, { outcome, at = new Date().toISOString(), receiptText = null }) {
  if (!AGENT_VISIT_OUTCOMES.includes(outcome)) throw new Error(`recordAgentVisitOutcome: unknown outcome '${outcome}'`);
  const info = db
    .prepare(
      `UPDATE viewing_requests
          SET agent_visit_outcome = @outcome,
              agent_completed_at = CASE WHEN @outcome = 'DONE' THEN @at ELSE NULL END,
              visit_receipt_text = @receipt
        WHERE id = @id AND agent_visit_outcome IS NULL`,
    )
    .run({ outcome, at, receipt: toNullable(receiptText), id });
  return info.changes > 0;
}

function markVisitReceiptSent(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET visit_receipt_sent_at = ? WHERE id = ?').run(at, id);
}

/**
 * Confirmed visits of one agent between two instants — only the instants, for
 * the public slot picker to grey out a clash. Matched by the agent stamped at
 * notify time OR any of their listings, so a request routed before the stamp
 * existed still counts. No customer data leaves this function.
 */
function listBusySlots({ propertyIds = [], agentId = null, fromIso, toIso }) {
  const ids = (propertyIds || []).map((id) => Number(id)).filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 500);
  const clauses = [];
  const params = { from: fromIso, to: toIso };
  if (agentId != null && Number.isSafeInteger(Number(agentId))) {
    clauses.push('vr.agent_id = @agent');
    params.agent = Number(agentId);
  }
  if (ids.length) {
    clauses.push(`COALESCE(vr.property_id, l.property_id) IN (${ids.map((_, i) => `@p${i}`).join(', ')})`);
    ids.forEach((id, i) => { params[`p${i}`] = id; });
  }
  if (!clauses.length) return [];
  return db
    .prepare(
      `SELECT DISTINCT vr.scheduled_at
         FROM viewing_requests vr
         JOIN leads l ON l.id = vr.lead_id
        WHERE vr.status = 'CONFIRMED'
          AND vr.scheduled_at IS NOT NULL
          AND vr.scheduled_at >= @from AND vr.scheduled_at <= @to
          AND (${clauses.join(' OR ')})
        ORDER BY vr.scheduled_at`,
    )
    .all(params)
    .map((row) => row.scheduled_at);
}

/** Multi-visit submissions from one number since an instant — one batch an hour. */
function countRecentVisitBatches(waId, sinceIso) {
  const row = db
    .prepare(
      `SELECT COUNT(DISTINCT vr.batch_id) AS n
         FROM viewing_requests vr
         JOIN leads l ON l.id = vr.lead_id
        WHERE vr.batch_id IS NOT NULL AND l.wa_id = ? AND vr.created_at >= datetime(?)`,
    )
    .get(String(waId), sinceIso);
  return Number(row?.n) || 0;
}

function setViewingScheduledAt(id, scheduledAt) {
  db.prepare('UPDATE viewing_requests SET scheduled_at = ? WHERE id = ?')
    .run(toNullable(scheduledAt), id);
  return getViewingRequest(id);
}

/**
 * Requests an agent has not answered inside the SLA.
 *
 * `sla_alerted_at IS NULL` is what makes the sweep fire once and only once —
 * job_runs cannot express this, being keyed by job name rather than by row.
 * Status stays PENDING deliberately: the agent can still accept, and
 * collapsing "unanswered" into a new status would make response rate
 * unmeasurable.
 *
 * @param {number} olderThanMs How long a request may sit unanswered.
 * @param {string} [now] ISO instant to measure from; injectable for tests.
 */
function listViewingRequestsAwaitingSla(olderThanMs, now = new Date().toISOString()) {
  const cutoff = new Date(new Date(now).getTime() - olderThanMs).toISOString();
  return db
    .prepare(
      `SELECT v.*, l.wa_id AS lead_wa_id, l.name AS lead_name, l.id AS lead_row_id,
              l.transaction_type AS lead_transaction_type, l.commune AS lead_commune,
              l.quartier AS lead_quartier, l.price_min AS lead_price_min,
              l.price_max AS lead_price_max, l.bedrooms AS lead_bedrooms
         FROM viewing_requests v
         JOIN leads l ON l.id = v.lead_id
        WHERE v.status = 'PENDING'
          AND v.sla_alerted_at IS NULL
          AND v.direct_contact_at IS NULL
          AND v.created_at <= ?
        ORDER BY v.created_at ASC`,
    )
    .all(cutoff.replace('T', ' ').replace(/\.\d+Z$/, ''));
}

/**
 * Requests to ask the agent about: "Avez-vous déjà contacté le client ?".
 * Only where a verified agent was actually alerted (DIRECT_WA) — there is
 * nobody to ask on a central fallback — and only while nothing has been heard:
 * no answer through the loop, no direct contact recorded. An escalated request
 * IS asked: the check comes after the 15-minute SLA. Requests older than
 * `maxAgeMs` are left alone. `contact_check_sent_at` makes it once per request.
 *
 * @param {number} olderThanMs How long after the request to ask.
 * @param {string} [now] ISO instant to measure from; injectable for tests.
 * @param {number} [maxAgeMs] Never ask about a request older than this.
 */
function listViewingRequestsDueForContactCheck(olderThanMs, now = new Date().toISOString(), maxAgeMs = 24 * 60 * 60 * 1000) {
  const sqlTime = (ms) => new Date(new Date(now).getTime() - ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
  return db
    .prepare(
      `SELECT v.*, l.wa_id AS lead_wa_id, l.name AS lead_name, l.id AS lead_row_id
         FROM viewing_requests v
         JOIN leads l ON l.id = v.lead_id
        WHERE v.status = 'PENDING'
          AND v.routing_type = 'DIRECT_WA'
          AND v.first_response_at IS NULL
          AND v.direct_contact_at IS NULL
          AND v.contact_check_sent_at IS NULL
          AND v.created_at <= ?
          AND v.created_at >= ?
        ORDER BY v.created_at ASC`,
    )
    .all(sqlTime(olderThanMs), sqlTime(maxAgeMs));
}

/** Stamp the contact check so it is asked once, not once a minute. */
function markContactCheckSent(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET contact_check_sent_at = ? WHERE id = ?').run(at, id);
  return getViewingRequest(id);
}

// ---------------------------------------------------------------------------
// whatsapp_message_log — every message in and out (services/messageLog.js)
// ---------------------------------------------------------------------------

const MESSAGE_LOG_DIRECTIONS = ['in', 'out'];
const MESSAGE_LOG_BODY_MAX = 4000;

function recordWhatsAppMessage({
  direction, waId, kind, body = null, templateName = null, replyId = null, mediaCount = null, wamid = null,
  senderNumber = null, at = new Date().toISOString(),
} = {}) {
  if (!MESSAGE_LOG_DIRECTIONS.includes(direction)) throw new Error(`recordWhatsAppMessage: bad direction '${direction}'`);
  const wa = String(waId || '').replace(/\D/g, '');
  if (!wa) throw new Error('recordWhatsAppMessage requires waId');
  const text = body == null ? null : String(body).slice(0, MESSAGE_LOG_BODY_MAX);
  return db
    .prepare(
      `INSERT OR IGNORE INTO whatsapp_message_log
         (direction, wa_id, kind, body, template_name, reply_id, media_count, wamid, sender_number, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(direction, wa, String(kind || 'other'), text, templateName, replyId, mediaCount, wamid, senderNumber, at).lastInsertRowid;
}

/** One number's messages, newest first; `before` (an id) pages backwards. */
function listWhatsAppMessages({ waId, limit = 100, before = null } = {}) {
  const wa = String(waId || '').replace(/\D/g, '');
  if (!wa) return [];
  const n = Math.min(Math.max(Number.parseInt(limit, 10) || 100, 1), 500);
  const beforeId = Number.parseInt(before, 10);
  return Number.isFinite(beforeId)
    ? db.prepare('SELECT * FROM whatsapp_message_log WHERE wa_id = ? AND id < ? ORDER BY id DESC LIMIT ?').all(wa, beforeId, n)
    : db.prepare('SELECT * FROM whatsapp_message_log WHERE wa_id = ? ORDER BY id DESC LIMIT ?').all(wa, n);
}

// ---------------------------------------------------------------------------
// agent_contact_attempts — an agent opened WhatsApp / a call to a customer
// from their dashboard (2026-11-09). An attempt, never proof of a message.
// ---------------------------------------------------------------------------

const CONTACT_ATTEMPT_CHANNELS = ['whatsapp', 'phone'];
const CONTACT_ATTEMPT_SOURCES = [
  'lead_card', 'quick_reply', 'alternatives', 'visit_card', 'agenda', 'today', 'declared',
];

/**
 * Record one tap. The same agent × target × channel within 2 minutes counts
 * once (a double tap, or a tab reopened). A lead still NEW moves to CONTACTED
 * with this channel: an agent who opened WhatsApp on it has started on it.
 * A visit is never moved, and no direct contact is recorded for it — opening
 * WhatsApp does not prove the customer was reached, and that record stops the
 * SLA escalation.
 *
 * @returns {{recorded: boolean, id?: number, leadMoved?: boolean}}
 */
function recordAgentContactAttempt({
  agentId, leadId = null, viewingRequestId = null, channel, source, at = new Date().toISOString(),
} = {}) {
  if (!CONTACT_ATTEMPT_CHANNELS.includes(channel)) throw new Error(`recordAgentContactAttempt: bad channel '${channel}'`);
  if (!CONTACT_ATTEMPT_SOURCES.includes(source)) throw new Error(`recordAgentContactAttempt: bad source '${source}'`);
  const agent = Number.parseInt(agentId, 10);
  if (!Number.isFinite(agent)) throw new Error('recordAgentContactAttempt requires agentId');
  if (leadId == null && viewingRequestId == null) throw new Error('recordAgentContactAttempt requires a lead or a visit');
  const since = new Date(new Date(at).getTime() - 2 * 60 * 1000).toISOString();
  const recent = db
    .prepare(
      `SELECT id FROM agent_contact_attempts
        WHERE agent_id = ? AND channel = ? AND created_at >= ?
          AND lead_id IS ? AND viewing_request_id IS ?`,
    )
    .get(agent, channel, since, leadId, viewingRequestId);
  if (recent) return { recorded: false, id: recent.id };
  const id = db
    .prepare(
      `INSERT INTO agent_contact_attempts (agent_id, lead_id, viewing_request_id, channel, source, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(agent, leadId, viewingRequestId, channel, source, at).lastInsertRowid;
  let leadMoved = false;
  if (leadId != null) {
    leadMoved = db
      .prepare("UPDATE leads SET status = 'CONTACTED', contact_channel = COALESCE(contact_channel, ?), updated_at = CURRENT_TIMESTAMP, last_interaction_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'NEW'")
      .run(channel, leadId).changes > 0;
  }
  return { recorded: true, id, leadMoved };
}

/**
 * The most recent lead from this customer about the same listing, agent or
 * project within `hours` — so a customer who taps the WhatsApp button twice
 * (or writes again) is one lead and one agent alert, not several.
 */
function findRecentLeadFor({ waId, propertyId = null, agentId = null, developmentId = null, hours = 24 } = {}) {
  const wa = String(waId || '').replace(/\D/g, '');
  if (!wa) return null;
  const since = new Date(Date.now() - hours * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  let clause;
  let value;
  if (propertyId != null) [clause, value] = ['property_id = ?', Number(propertyId)];
  else if (developmentId != null) [clause, value] = ['development_id = ?', Number(developmentId)];
  else if (agentId != null) [clause, value] = ['agent_id = ? AND property_id IS NULL', Number(agentId)];
  else return null;
  return db
    .prepare(`SELECT * FROM leads WHERE wa_id = ? AND ${clause} AND datetime(created_at) >= datetime(?) ORDER BY id DESC LIMIT 1`)
    .get(wa, value, since) || null;
}

/**
 * This customer's open visit on this listing (PENDING / RESCHEDULED /
 * CONFIRMED), whatever its age — a customer writing from their Espace Client
 * visit card is following up that visit, not making a new request.
 */
function findOpenViewingFor({ waId, propertyId } = {}) {
  const wa = String(waId || '').replace(/\D/g, '');
  if (!wa || propertyId == null) return null;
  return db
    .prepare(
      `SELECT v.* FROM viewing_requests v JOIN leads l ON l.id = v.lead_id
        WHERE l.wa_id = ? AND v.property_id = ? AND v.status IN ('PENDING', 'RESCHEDULED', 'CONFIRMED')
        ORDER BY v.id DESC LIMIT 1`,
    )
    .get(wa, Number(propertyId)) || null;
}

/**
 * This customer's UNANSWERED (PENDING) request on this listing, if any — the
 * one a second "request a visit" should update instead of duplicating
 * (2026-11-11: the assistant saved #21 and #22 76 s apart, the agent got two
 * alerts and answered one).
 */
function findPendingViewingFor({ waId, propertyId } = {}) {
  const wa = String(waId || '').replace(/\D/g, '');
  if (!wa || propertyId == null) return null;
  return db
    .prepare(
      `SELECT v.* FROM viewing_requests v JOIN leads l ON l.id = v.lead_id
        WHERE l.wa_id = ? AND v.property_id = ? AND v.status = 'PENDING'
        ORDER BY v.id DESC LIMIT 1`,
    )
    .get(wa, Number(propertyId)) || null;
}

/**
 * The agent answered `request`: the same customer's other unanswered requests
 * on the same listing are the same request. They are closed (CANCELLED,
 * duplicate_of = the answered id), with their pending agent questions, and
 * nobody is messaged — the customer hears the answer once.
 *
 * @returns {number[]} the ids closed.
 */
function closeDuplicateViewings(request) {
  const wa = String(request?.lead_wa_id || '').replace(/\D/g, '');
  if (!wa || request?.property_id == null || request?.id == null) return [];
  const ids = db
    .prepare(
      `SELECT v.id FROM viewing_requests v JOIN leads l ON l.id = v.lead_id
        WHERE l.wa_id = ? AND v.property_id = ? AND v.id <> ? AND v.status IN ('PENDING', 'RESCHEDULED')`,
    )
    .all(wa, Number(request.property_id), Number(request.id))
    .map((r) => r.id);
  const close = db.prepare(
    `UPDATE viewing_requests SET status = 'CANCELLED', duplicate_of = ?
      WHERE id = ? AND status IN ('PENDING', 'RESCHEDULED')`,
  );
  const closed = ids.filter((id) => close.run(Number(request.id), id).changes > 0);
  for (const id of closed) clearPendingAgentActionsForViewing(id);
  return closed;
}

/**
 * Other customers' live requests on a listing that has just gone (PENDING,
 * RESCHEDULED, CONFIRMED), with their lead's contact — each is declined and
 * the customer offered similar homes.
 */
function listLiveViewingsOnProperty(propertyId, exceptId = null) {
  if (propertyId == null) return [];
  return db
    .prepare(
      `SELECT v.*, l.wa_id AS lead_wa_id, l.name AS lead_name, l.id AS lead_row_id
         FROM viewing_requests v JOIN leads l ON l.id = v.lead_id
        WHERE v.property_id = ? AND v.id <> ? AND v.status IN ('PENDING', 'RESCHEDULED', 'CONFIRMED')
        ORDER BY v.id`,
    )
    .all(Number(propertyId), Number(exceptId ?? -1));
}

/**
 * The customer's new wording / pick on an unanswered request they are
 * repeating. Only a PENDING row changes; the picked instant is replaced with
 * the time so an accept never pins the old pick.
 */
function refreshPendingViewing(id, { requestedTime, preferredSlotAt, visitMode } = {}) {
  const text = requestedTime == null ? '' : String(requestedTime).trim();
  if (text) {
    db.prepare(
      `UPDATE viewing_requests SET requested_time = ?, preferred_slot_at = ? WHERE id = ? AND status = 'PENDING'`,
    ).run(text, toNullable(preferredSlotAt), Number(id));
  }
  // The repeated form says how they want to visit too (video, or back to on
  // site); a caller that sends no mode at all leaves it as it was.
  if (visitMode !== undefined) {
    db.prepare(`UPDATE viewing_requests SET visit_mode = ? WHERE id = ? AND status = 'PENDING'`)
      .run(normalizeVisitMode(visitMode), Number(id));
  }
  return getViewingRequest(id);
}

/** Stamp that this request's answer took the listing off the site; first stamp wins. */
function markViewingListingClosed(id, at = new Date().toISOString()) {
  return db
    .prepare('UPDATE viewing_requests SET listing_closed_at = ? WHERE id = ? AND listing_closed_at IS NULL')
    .run(at, Number(id)).changes > 0;
}

function listAgentContactAttempts({ leadId = null, viewingRequestId = null } = {}) {
  if (leadId != null) return db.prepare('SELECT * FROM agent_contact_attempts WHERE lead_id = ? ORDER BY id DESC').all(leadId);
  if (viewingRequestId != null) {
    return db.prepare('SELECT * FROM agent_contact_attempts WHERE viewing_request_id = ? ORDER BY id DESC').all(viewingRequestId);
  }
  return [];
}

/**
 * Record that the agent reached the customer outside our loop. The first
 * record wins (`direct_contact_at IS NULL`): a desk entry after the agent's own
 * tap must not rewrite who said it or when.
 *
 * @returns {boolean} whether this call recorded it.
 */
function recordViewingDirectContact(id, { channel, by, at = new Date().toISOString() } = {}) {
  if (!DIRECT_CONTACT_CHANNELS.includes(channel)) {
    throw new Error(`recordViewingDirectContact: unknown channel '${channel}' (expected one of ${DIRECT_CONTACT_CHANNELS.join(', ')})`);
  }
  if (!DIRECT_CONTACT_SOURCES.includes(by)) {
    throw new Error(`recordViewingDirectContact: unknown source '${by}' (expected one of ${DIRECT_CONTACT_SOURCES.join(', ')})`);
  }
  return db
    .prepare(
      `UPDATE viewing_requests
          SET direct_contact_at = ?, direct_contact_channel = ?, direct_contact_by = ?
        WHERE id = ? AND direct_contact_at IS NULL`,
    )
    .run(at, channel, by, id).changes > 0;
}

// ---------------------------------------------------------------------------
// contact_tap_alerts — "Un client vous contacte" (services/contactTapAlert.js)
// ---------------------------------------------------------------------------

/**
 * `intent` (2026-11-16): what the customer chose before WhatsApp opened —
 * 'visit' | 'video_visit' | 'availability' | 'question' (web components/WhatsAppIntentSheet.js),
 * NULL for a call tap or a tap made before the chooser. Their own tap, never
 * inferred.
 */
/*
 * 2026-11-20 (owner: "get the customer's number for visits … optional to give
 * name and phone number"; visits agreed on WhatsApp never reached the visit
 * pipeline):
 *   customer_name / customer_phone  what the customer typed in « Je veux le
 *                         visiter », optional — NULL when they skipped it
 *   lead_id               the lead made from that number (24 h follow-up,
 *                         agent's Demandes), or by « Visite fixée »
 *   viewing_request_id    the visit « Visite fixée » created
 *                         (services/directVisit.js)
 *   visit_time_asked_at   when the agent was asked « Quand a lieu la visite ? »
 *   clarified_at          when the agent was told once that our number is not
 *                         the customer's (they answered the alert as if it were)
 *   outcome / outcome_at / outcome_via   what came of the contact, from the
 *                         agent's typed reply or "Faites le point"
 */
const CONTACT_TAP_ALERT_COLUMNS = [
  ['intent', 'TEXT'],
  ['customer_name', 'TEXT'],
  ['customer_phone', 'TEXT'],
  ['lead_id', 'INTEGER'],
  ['viewing_request_id', 'INTEGER'],
  ['visit_time_asked_at', 'TEXT'],
  ['clarified_at', 'TEXT'],
  ['outcome', 'TEXT'],
  ['outcome_at', 'TEXT'],
  ['outcome_via', 'TEXT'],
  // 2026-11-21: when the contact was listed in the desk's morning « Clients
  // sans réponse » (services/unansweredContacts.js) — once per contact.
  ['desk_digest_at', 'TEXT'],
];

function migrateContactTapAlerts() {
  const existing = new Set(db.prepare('PRAGMA table_info(contact_tap_alerts)').all().map((c) => c.name));
  const added = [];
  for (const [name, type] of CONTACT_TAP_ALERT_COLUMNS) {
    if (existing.has(name)) continue;
    db.exec(`ALTER TABLE contact_tap_alerts ADD COLUMN ${name} ${type}`);
    added.push(name);
  }
  if (added.length) console.log(`[db] contact_tap_alerts schema migrated — added column(s): ${added.join(', ')}`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_contact_tap_alerts_agent_wa ON contact_tap_alerts (agent_wa, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_contact_tap_alerts_agent ON contact_tap_alerts (agent_id, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_contact_tap_alerts_created ON contact_tap_alerts (created_at)');
  return added;
}

migrateContactTapAlerts();

/**
 * Why a tap must not alert again, or null. Same visitor on the same listing
 * since `sameVisitorSince` → 'duplicate-visitor'; anyone on the same listing
 * since `sameListingSince` → 'recent-alert'.
 */
function recentContactTapAlert({ propertyId, visitorKey, sameVisitorSince, sameListingSince }) {
  if (visitorKey) {
    const seen = db
      .prepare('SELECT 1 FROM contact_tap_alerts WHERE property_id = ? AND visitor_key = ? AND created_at >= ? LIMIT 1')
      .get(Number(propertyId), String(visitorKey), sameVisitorSince);
    if (seen) return 'duplicate-visitor';
  }
  const recent = db
    .prepare('SELECT 1 FROM contact_tap_alerts WHERE property_id = ? AND created_at >= ? LIMIT 1')
    .get(Number(propertyId), sameListingSince);
  return recent ? 'recent-alert' : null;
}

/** @returns {number} the new alert id. */
function createContactTapAlert({
  propertyId, agentId, agentWa, kind, visitorKey = null, intent = null, customerName = null, customerPhone = null,
  at = new Date().toISOString(),
}) {
  return Number(
    db
      .prepare(
        `INSERT INTO contact_tap_alerts (property_id, agent_id, agent_wa, kind, visitor_key, intent,
                                         customer_name, customer_phone, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        Number(propertyId), agentId == null ? null : Number(agentId), String(agentWa), String(kind), visitorKey,
        intent || null, customerName || null, customerPhone || null, at,
      )
      .lastInsertRowid,
  );
}

/** The alert a repeated tap by the same visitor was deduped against (the newest). */
function findContactTapAlertForVisitor({ propertyId, visitorKey, since }) {
  if (!visitorKey) return undefined;
  return db
    .prepare(
      `SELECT * FROM contact_tap_alerts WHERE property_id = ? AND visitor_key = ? AND created_at >= ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(Number(propertyId), String(visitorKey), since);
}

/** The customer's name / number on an alert; never overwrites what is there. */
function attachCustomerToContactTapAlert(id, { name = null, phone = null } = {}) {
  return db
    .prepare(
      `UPDATE contact_tap_alerts
          SET customer_name = COALESCE(customer_name, ?), customer_phone = COALESCE(customer_phone, ?)
        WHERE id = ?`,
    )
    .run(name || null, phone || null, Number(id)).changes > 0;
}

function setContactTapAlertLead(id, leadId) {
  db.prepare('UPDATE contact_tap_alerts SET lead_id = COALESCE(lead_id, ?) WHERE id = ?').run(Number(leadId), Number(id));
}

function setContactTapAlertViewing(id, viewingRequestId) {
  db.prepare('UPDATE contact_tap_alerts SET viewing_request_id = COALESCE(viewing_request_id, ?) WHERE id = ?')
    .run(Number(viewingRequestId), Number(id));
}

function markContactTapVisitTimeAsked(id, at = new Date().toISOString()) {
  db.prepare('UPDATE contact_tap_alerts SET visit_time_asked_at = ? WHERE id = ?').run(at, Number(id));
}

/** Stamped once: the agent is told only once per alert that our number is not the customer's. */
function markContactTapClarified(id, at = new Date().toISOString()) {
  return db.prepare('UPDATE contact_tap_alerts SET clarified_at = ? WHERE id = ? AND clarified_at IS NULL')
    .run(at, Number(id)).changes > 0;
}

/**
 * What came of a contact, as the agent tells it (typed reply, "Faites le
 * point"). Unlike the alert's answer it can move on — "en discussion" one day,
 * "visite faite" the next — so the latest stands.
 */
const CONTACT_TAP_OUTCOMES = ['VISIT_PLANNED', 'VISITED', 'TALKING', 'NOT_INTERESTED', 'CLOSED'];
function recordContactTapOutcome(id, outcome, via, at = new Date().toISOString()) {
  if (!CONTACT_TAP_OUTCOMES.includes(outcome)) {
    throw new Error(`recordContactTapOutcome: unknown outcome '${outcome}' (expected one of ${CONTACT_TAP_OUTCOMES.join(', ')})`);
  }
  return db.prepare('UPDATE contact_tap_alerts SET outcome = ?, outcome_at = ?, outcome_via = ? WHERE id = ?')
    .run(outcome, at, via || null, Number(id)).changes > 0;
}

/** The newest alert sent to this agent number since `since` (their typed reply is about it). */
function latestContactTapAlertTo(agentWa, since) {
  const wa = String(agentWa || '').replace(/\D/g, '');
  if (!wa) return undefined;
  return db
    .prepare(
      `SELECT * FROM contact_tap_alerts
        WHERE agent_wa = ? AND created_at >= ? AND sent_via IS NOT NULL
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .get(wa, since);
}

/** The alert whose « Quand a lieu la visite ? » this agent still owes, if any. */
function contactTapAwaitingVisitTime(agentWa, since) {
  const wa = String(agentWa || '').replace(/\D/g, '');
  if (!wa) return undefined;
  return db
    .prepare(
      `SELECT a.*, v.status AS viewing_status, v.scheduled_at AS viewing_scheduled_at
         FROM contact_tap_alerts a
         JOIN viewing_requests v ON v.id = a.viewing_request_id
        WHERE a.agent_wa = ? AND a.visit_time_asked_at >= ?
          AND v.status = 'PENDING' AND v.scheduled_at IS NULL
        ORDER BY a.visit_time_asked_at DESC LIMIT 1`,
    )
    .get(wa, since);
}

/** An agent's alerts since `since`, newest first ("Faites le point": vos contacts de la semaine). */
function listContactTapAlertsForAgent(agentId, since, limit = 60) {
  if (!agentId || !since) return [];
  return db
    .prepare(
      `SELECT id, property_id, kind, intent, created_at, answer, answered_at, customer_name, customer_phone,
              viewing_request_id, outcome, outcome_at
         FROM contact_tap_alerts
        WHERE agent_id = ? AND created_at >= ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    )
    .all(Number(agentId), String(since), Math.min(Math.max(Number(limit) || 60, 1), 200));
}

/**
 * The lead behind a direct contact: the customer's number when they left it,
 * else none (wa_id '' — createLead refuses an empty number on purpose, and
 * every customer-facing send skips an empty one). Status CONTACTED when the
 * agent already says a visit is set, else NEW.
 */
function createDirectContactLead({ waId = '', name = null, propertyId, agentId, status = 'NEW', summary = null }) {
  const info = db
    .prepare(
      `INSERT INTO leads (wa_id, name, source, property_id, requirements_summary, status, last_interaction_at)
       VALUES (?, ?, 'listing-direct-visit', ?, ?, ?, CURRENT_TIMESTAMP)`,
    )
    .run(String(waId || ''), name || null, propertyId == null ? null : Number(propertyId), summary || null, status);
  const id = Number(info.lastInsertRowid);
  if (agentId != null) db.prepare('UPDATE leads SET agent_id = ? WHERE id = ?').run(Number(agentId), id);
  return getLead(id);
}

/** How the alert left (buttons | text), or NULL when it did not. */
function markContactTapAlertSent(id, via) {
  db.prepare('UPDATE contact_tap_alerts SET sent_via = ? WHERE id = ?').run(via || null, id);
}

function getContactTapAlert(id) {
  return db.prepare('SELECT * FROM contact_tap_alerts WHERE id = ?').get(Number(id));
}

// VISIT_SET (2026-11-16): the customer asked to visit and the agent says a
// visit is set — a reply too, and the one outcome the console counts apart.
const CONTACT_TAP_ANSWERS = ['REPLIED', 'NOTHING', 'VISIT_SET'];

/** The agent's answer; the first one stands. @returns {boolean} whether recorded. */
function answerContactTapAlert(id, answer, at = new Date().toISOString()) {
  if (!CONTACT_TAP_ANSWERS.includes(answer)) {
    throw new Error(`answerContactTapAlert: unknown answer '${answer}' (expected one of ${CONTACT_TAP_ANSWERS.join(', ')})`);
  }
  // The first answer stands — except that a visit set upgrades a plain
  // "J'ai répondu" (the agent answered, then fixed the visit).
  return db
    .prepare(
      `UPDATE contact_tap_alerts SET answer = ?, answered_at = ?
        WHERE id = ? AND (answer IS NULL OR (? = 'VISIT_SET' AND answer = 'REPLIED'))`,
    )
    .run(answer, at, Number(id), answer).changes > 0;
}

/**
 * The alerts behind a page of /admin/telemetry's tap log (2026-11-15, owner:
 * WhatsApp goes straight to the agent again, and the console must show per
 * tap that the agent was told and what they answered). Only the listings on
 * that page, from `since` on, newest first, capped. `agent_wa` is left out:
 * the console names agents from Postgres.
 */
function listContactTapAlerts({ propertyIds = [], since, limit = 500 } = {}) {
  const ids = [...new Set(propertyIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200);
  if (ids.length === 0 || !since) return [];
  const cap = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  return db
    .prepare(
      `SELECT id, property_id, agent_id, kind, intent, visitor_key, created_at, sent_via, answer, answered_at,
              customer_name, customer_phone, lead_id, viewing_request_id, outcome, outcome_at
         FROM contact_tap_alerts
        WHERE property_id IN (${ids.map(() => '?').join(',')}) AND created_at >= ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    )
    .all(...ids, String(since), cap);
}

/*
 * Did the agent answer? (2026-11-21, owner: 109 contacts since 2026-11-09,
 * 31 answered, 13 "Rien reçu", 65 nothing recorded.) What the data can prove
 * is the AGENT'S OWN WORD to our alert — « J'ai répondu » / « Visite fixée »
 * (button or template quick reply), a typed "disponible" / visit reply to our
 * number, or an outcome on "Faites le point" (which also sets the answer). A
 * chat between the customer and the agent's own WhatsApp is never visible
 * here: an answered alert is a claim, not a message we saw, and an alert with
 * no answer does not prove the customer was ignored. "Rien reçu" (NOTHING)
 * is the agent saying no message came — counted apart, never as a reply.
 */
const CONTACT_TAP_REPLIED_SQL = "(answer IN ('REPLIED', 'VISIT_SET') OR outcome IS NOT NULL)";
const DEMO_WA_LIKE = '2430000%';

/**
 * Per agent since `since` (ISO): alerts that left (`sent_via` set), how many
 * the agent said they answered, how many they said brought nothing. Demo
 * agents left out. `agentIds` narrows to those agents (≤ 500).
 * @returns {Array<{agent_id: number, alerted: number, replied: number, nothing: number}>}
 */
function contactTapReplyRates({ since, agentIds = null } = {}) {
  if (!since) return [];
  const ids = Array.isArray(agentIds)
    ? [...new Set(agentIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500)
    : null;
  if (ids && ids.length === 0) return [];
  return db
    .prepare(
      `SELECT agent_id,
              COUNT(*) AS alerted,
              SUM(CASE WHEN ${CONTACT_TAP_REPLIED_SQL} THEN 1 ELSE 0 END) AS replied,
              SUM(CASE WHEN answer = 'NOTHING' AND NOT ${CONTACT_TAP_REPLIED_SQL} THEN 1 ELSE 0 END) AS nothing_received
         FROM contact_tap_alerts
        WHERE sent_via IS NOT NULL AND agent_id IS NOT NULL AND created_at >= ?
          AND COALESCE(agent_wa, '') NOT LIKE ?
          ${ids ? `AND agent_id IN (${ids.map(() => '?').join(',')})` : ''}
        GROUP BY agent_id
        ORDER BY agent_id`,
    )
    .all(String(since), DEMO_WA_LIKE, ...(ids || []))
    .map((r) => ({ agent_id: Number(r.agent_id), alerted: Number(r.alerted), replied: Number(r.replied), nothing: Number(r.nothing_received) }));
}

/**
 * Contacts no agent has answered, for the desk's morning list: created in
 * [`from`, `to`] (ISO), no answer and no outcome, not yet listed. Demo
 * agents and demo customers left out. Oldest first.
 */
function listUnansweredContactTapAlerts({ from, to, limit = 200 } = {}) {
  if (!from || !to) return [];
  return db
    .prepare(
      `SELECT id, property_id, agent_id, kind, intent, created_at, sent_via, customer_name, customer_phone
         FROM contact_tap_alerts
        WHERE created_at >= ? AND created_at <= ?
          AND answer IS NULL AND outcome IS NULL AND desk_digest_at IS NULL
          AND COALESCE(agent_wa, '') NOT LIKE ? AND COALESCE(customer_phone, '') NOT LIKE ?
        ORDER BY created_at, id
        LIMIT ?`,
    )
    .all(String(from), String(to), DEMO_WA_LIKE, DEMO_WA_LIKE, Math.min(Math.max(Number(limit) || 200, 1), 1000));
}

/** Stamped once per contact listed to the desk. @returns {number} rows stamped. */
function markContactTapAlertsDigested(ids, at = new Date().toISOString()) {
  const list = [...new Set((ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (list.length === 0) return 0;
  return db
    .prepare(`UPDATE contact_tap_alerts SET desk_digest_at = ? WHERE desk_digest_at IS NULL AND id IN (${list.map(() => '?').join(',')})`)
    .run(at, ...list).changes;
}

/** Stamp the SLA alert so the sweep never fires twice for one request. */
function markSlaAlerted(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET sla_alerted_at = ? WHERE id = ?').run(at, id);
  return getViewingRequest(id);
}

/**
 * Confirmed visits whose check-in window has opened.
 *
 * Requires a real `scheduled_at`: a request whose slot was never pinned down
 * to an instant gets no check-in at all, rather than a guess counted from
 * `created_at`. Asking "how was your visit?" about a visit that has not
 * happened yet is worse than not asking.
 *
 * @param {number} afterMs How long after the slot to check in.
 * @param {string} [now] ISO instant to measure from; injectable for tests.
 */
function listViewingRequestsDueForCheckin(afterMs, now = new Date().toISOString()) {
  const cutoff = new Date(new Date(now).getTime() - afterMs).toISOString();
  return db
    .prepare(
      `SELECT v.*, l.wa_id AS lead_wa_id, l.name AS lead_name, l.id AS lead_row_id
         FROM viewing_requests v
         JOIN leads l ON l.id = v.lead_id
        WHERE v.status = 'CONFIRMED'
          AND v.scheduled_at IS NOT NULL
          AND v.checkin_sent_at IS NULL
          AND v.scheduled_at <= ?
        ORDER BY v.scheduled_at ASC`,
    )
    .all(cutoff);
}

/** Stamp the check-in so it is sent once, not once a minute. */
function markCheckinSent(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET checkin_sent_at = ? WHERE id = ?').run(at, id);
  return getViewingRequest(id);
}

/**
 * Record what the customer answered.
 *
 * Validated against CHECKIN_RESPONSES the same way updateViewingRequest
 * validates status: a typo must be a loud error here, not a row carrying a
 * value nothing downstream knows how to read.
 */
function setCheckinResponse(id, response) {
  if (!CHECKIN_RESPONSES.includes(response)) {
    throw new Error(
      `setCheckinResponse: unknown response '${response}' (expected one of ${CHECKIN_RESPONSES.join(', ')})`,
    );
  }
  db.prepare('UPDATE viewing_requests SET checkin_response = ? WHERE id = ?').run(response, id);
  return getViewingRequest(id);
}

/** Stamp the agent rating once; a second call never overwrites the first. */
function setAgentRating(id, stars, at = new Date().toISOString()) {
  const value = Number(stars);
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    throw new Error(`setAgentRating: stars must be an integer 1-5, got '${stars}'`);
  }
  db.prepare(
    'UPDATE viewing_requests SET agent_rating = ?, agent_rated_at = ? WHERE id = ? AND agent_rating IS NULL',
  ).run(value, at, id);
  return getViewingRequest(id);
}

/**
 * Who the alert went to, and by which path. Called once, at notify time.
 * `commune` is the listing's own, read from Postgres by the notifier; a NULL
 * never overwrites a commune already recorded.
 */
function setViewingRouting(id, { agentId = null, routingType, commune = null }) {
  if (!ROUTING_TYPES.includes(routingType)) {
    throw new Error(`setViewingRouting: unknown routing type '${routingType}' (expected one of ${ROUTING_TYPES.join(', ')})`);
  }
  db.prepare('UPDATE viewing_requests SET agent_id = ?, routing_type = ?, commune = COALESCE(?, commune) WHERE id = ?')
    .run(agentId == null ? null : Number(agentId), routingType, toNullable(commune), id);
  return getViewingRequest(id);
}

/** Backfill only — a commune for a request that predates the column. Never overwrites. */
function setViewingCommuneIfMissing(id, commune) {
  if (!commune) return false;
  return db.prepare('UPDATE viewing_requests SET commune = ? WHERE id = ? AND commune IS NULL').run(commune, id).changes > 0;
}

/**
 * The agent's first answer. `first_response_at IS NULL` in the WHERE is what
 * makes it the first: a later reschedule-then-accept must not move the clock.
 *
 * @returns {boolean} whether this call was the first response.
 */
function recordViewingFirstResponse(id, at = new Date().toISOString()) {
  return db
    .prepare('UPDATE viewing_requests SET first_response_at = ? WHERE id = ? AND first_response_at IS NULL')
    .run(at, id).changes > 0;
}

/** Which channel the agent's latest answer came through (AGENT_RESPONSE_CHANNELS). */
function setViewingAgentResponseVia(id, via) {
  if (!AGENT_RESPONSE_CHANNELS.includes(via)) {
    throw new Error(`setViewingAgentResponseVia: unknown channel '${via}' (expected one of ${AGENT_RESPONSE_CHANNELS.join(', ')})`);
  }
  db.prepare('UPDATE viewing_requests SET agent_response_via = ? WHERE id = ?').run(via, id);
  return getViewingRequest(id);
}

/** A customer-facing message about this request was accepted for sending. */
function markViewingCustomerNotified(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET customer_notified_at = ? WHERE id = ?').run(at, id);
  return getViewingRequest(id);
}

function setViewingDeclineCode(id, code, by) {
  if (!DECLINE_REASON_CODES.includes(code)) {
    throw new Error(`setViewingDeclineCode: unknown code '${code}' (expected one of ${DECLINE_REASON_CODES.join(', ')})`);
  }
  if (!DECLINE_REASON_BY.includes(by)) {
    throw new Error(`setViewingDeclineCode: unknown author '${by}' (expected one of ${DECLINE_REASON_BY.join(', ')})`);
  }
  db.prepare('UPDATE viewing_requests SET decline_reason_code = ?, decline_reason_by = ? WHERE id = ?')
    .run(code, by, id);
  return getViewingRequest(id);
}

/**
 * Admin override: hand a request to a different (verified) agent.
 *
 * Back to PENDING with the SLA and first-response clocks cleared, because the
 * new agent has answered nothing yet — carrying the previous agent's CONFIRMED
 * or DECLINED over would tell the customer something the new agent never said.
 * The earlier decline reason stays on the row: it is still why the first
 * agent passed.
 */
function reassignViewingRequest(id, agentId, at = new Date().toISOString()) {
  const numericAgent = Number.parseInt(agentId, 10);
  if (!Number.isFinite(numericAgent)) throw new Error('reassignViewingRequest requires a numeric agentId');
  db.prepare(
    `UPDATE viewing_requests
        SET agent_id = ?, reassigned_at = ?, routing_type = 'DIRECT_WA', status = 'PENDING',
            first_response_at = NULL, sla_alerted_at = NULL
      WHERE id = ?`,
  ).run(numericAgent, at, id);
  return getViewingRequest(id);
}

/**
 * Every viewing request, for /admin/viewings and /admin/telemetry — NOT
 * owner-scoped, which is exactly why it is a separate function from
 * listViewingRequestsForOwner (whose "no ownership signal -> nothing" rule
 * must never be weakened for the agent dashboard's sake).
 */
/**
 * Named slices of the feed that are not a status. "Escalated" in particular is
 * NOT a status and must never become one: an escalated request is still
 * PENDING (the agent can still accept), and the SLA sweep's `sla_alerted_at`
 * is what records that the desk was told. See CLAUDE.md, "Speed-to-lead".
 */
const VIEWING_FEED_VIEWS = {
  escalated: "vr.status = 'PENDING' AND vr.sla_alerted_at IS NOT NULL",
  awaiting_agent:
    "vr.routing_type = 'DIRECT_WA' AND vr.status IN ('PENDING', 'RESCHEDULED') AND vr.first_response_at IS NULL",
  checkins: "vr.scheduled_at IS NOT NULL AND vr.status IN ('CONFIRMED', 'COMPLETED')",
  // The agent proposed another time and the customer has not said yes or no.
  awaiting_customer: "vr.status = 'RESCHEDULED' AND vr.proposal_refused_at IS NULL",
};

/** A new time was sent to the customer: the reminder and refusal start over. */
function markViewingProposalSent(id, at = new Date().toISOString()) {
  db.prepare(
    'UPDATE viewing_requests SET proposal_sent_at = ?, proposal_reminded_at = NULL, proposal_refused_at = NULL WHERE id = ?',
  ).run(at, id);
  return getViewingRequest(id);
}

function markViewingProposalReminded(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET proposal_reminded_at = ? WHERE id = ?').run(at, id);
  return getViewingRequest(id);
}

function markViewingProposalRefused(id, at = new Date().toISOString()) {
  db.prepare('UPDATE viewing_requests SET proposal_refused_at = ? WHERE id = ?').run(at, id);
  return getViewingRequest(id);
}

/**
 * RESCHEDULED requests whose customer has not answered the latest proposal
 * after `silentMs`, never reminded, not refused, and sent within `maxAgeMs`
 * (so a deploy never chases old proposals). ISO timestamps compare as text.
 */
function listViewingProposalsAwaitingCustomer(silentMs, nowIso = new Date().toISOString(), maxAgeMs = 48 * 60 * 60 * 1000) {
  const now = new Date(nowIso).getTime();
  return db
    .prepare(
      `SELECT * FROM viewing_requests
        WHERE status = 'RESCHEDULED'
          AND proposal_sent_at IS NOT NULL
          AND proposal_sent_at <= ?
          AND proposal_sent_at >= ?
          AND proposal_reminded_at IS NULL
          AND proposal_refused_at IS NULL
        ORDER BY proposal_sent_at`,
    )
    .all(new Date(now - silentMs).toISOString(), new Date(now - maxAgeMs).toISOString());
}

/** The admin feed's visit-type filter (GET /admin/viewing-requests/feed?visit_mode=). */
const VISIT_FEED_MODES = Object.freeze(['in_person', 'video']);

function listAllViewingRequests({
  status, routingType, view, q, agentIds, commune, from, to, limit, offset, visitMode,
} = {}) {
  const where = [];
  const params = {};
  // Video visits (normalizeVisitMode): 'video', or 'in_person' = every other
  // row, the ones from before the column included (NULL = on site).
  if (visitMode) {
    if (!VISIT_FEED_MODES.includes(visitMode)) throw new Error(`Invalid visit mode '${visitMode}'`);
    where.push(visitMode === 'video' ? "vr.visit_mode = 'video'" : "COALESCE(vr.visit_mode, '') <> 'video'");
  }
  if (status) {
    if (!VIEWING_REQUEST_STATUSES.includes(status)) throw new Error(`Invalid status '${status}'`);
    where.push('vr.status = @status');
    params.status = status;
  }
  if (routingType) {
    if (!ROUTING_TYPES.includes(routingType)) throw new Error(`Invalid routing type '${routingType}'`);
    where.push('vr.routing_type = @routingType');
    params.routingType = routingType;
  }
  if (view) {
    if (!VIEWING_FEED_VIEWS[view]) throw new Error(`Invalid view '${view}'`);
    where.push(`(${VIEWING_FEED_VIEWS[view]})`);
  }
  // One search box: the customer's name or number, OR an agency the caller
  // already resolved to agents.id in Postgres (agency names do not live here).
  const term = likeTerm(q);
  const ids = [...new Set((agentIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  const searchParts = [];
  if (term) {
    searchParts.push(`COALESCE(l.name, '') LIKE @q ESCAPE '\\'`, `l.wa_id LIKE @q ESCAPE '\\'`);
    params.q = term;
    // A short number is also a request id (the contacts page links "Visite n° 42";
    // a visit from a direct contact may have no customer to search by).
    if (/^\d{1,7}$/.test(String(q).trim())) {
      searchParts.push('vr.id = @qid');
      params.qid = Number(String(q).trim());
    }
  }
  if (ids.length) {
    searchParts.push(`vr.agent_id IN (${ids.map((_, i) => `@agent${i}`).join(', ')})`);
    ids.forEach((id, i) => { params[`agent${i}`] = id; });
  }
  if (searchParts.length) where.push(`(${searchParts.join(' OR ')})`);
  if (commune) {
    where.push('COALESCE(vr.commune, l.commune) = @commune');
    params.commune = commune;
  }
  if (from) {
    where.push('vr.created_at >= datetime(@from)');
    params.from = from;
  }
  if (to) {
    where.push('vr.created_at < datetime(@to)');
    params.to = to;
  }
  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = resolvePage(limit, offset, {
    max: VIEWING_REQUESTS_LIST_LIMIT_MAX, fallback: VIEWING_REQUESTS_LIST_LIMIT_DEFAULT,
  });
  const resolvedLimit = page.limit;
  const resolvedOffset = page.offset;

  const fromJoin = 'FROM viewing_requests vr JOIN leads l ON l.id = vr.lead_id';
  const { total } = db.prepare(`SELECT COUNT(*) AS total ${fromJoin} ${whereClause}`).get(params);
  const data = db
    .prepare(
      `SELECT vr.*, l.wa_id AS lead_wa_id, l.name AS lead_name, l.source AS lead_source,
              l.status AS lead_status, COALESCE(vr.commune, l.commune) AS resolved_commune
       ${fromJoin} ${whereClause}
       ORDER BY vr.id DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit: resolvedLimit, offset: resolvedOffset });

  const viewCounts = Object.fromEntries(
    Object.entries(VIEWING_FEED_VIEWS).map(([name, clause]) => [
      name,
      db.prepare(`SELECT COUNT(*) AS n FROM viewing_requests vr WHERE ${clause}`).get().n,
    ]),
  );
  const communes = db
    .prepare(
      `SELECT COALESCE(vr.commune, l.commune) AS commune, COUNT(*) AS n
       ${fromJoin}
       WHERE COALESCE(vr.commune, l.commune) IS NOT NULL
       GROUP BY COALESCE(vr.commune, l.commune) ORDER BY n DESC`,
    )
    .all();

  // Unfiltered totals for the chips and the fall-through breakdown, so a
  // filtered page never makes the other buckets read as zero.
  const countBy = (column) => Object.fromEntries(
    db.prepare(`SELECT ${column} AS k, COUNT(*) AS n FROM viewing_requests GROUP BY ${column}`)
      .all()
      .map((r) => [r.k ?? 'NONE', r.n]),
  );
  const byDeclineReason = db
    .prepare(
      `SELECT decline_reason_code AS code, decline_reason_by AS by, COUNT(*) AS n
         FROM viewing_requests WHERE decline_reason_code IS NOT NULL
        GROUP BY decline_reason_code, decline_reason_by`,
    )
    .all();

  return {
    total,
    limit: resolvedLimit,
    offset: resolvedOffset,
    count: data.length,
    data,
    summary: {
      byStatus: countBy('status'),
      byRouting: countBy('routing_type'),
      byDeclineReason,
      byView: viewCounts,
      communes,
    },
  };
}

const VIEWING_REQUESTS_LIST_LIMIT_DEFAULT = 50;
const VIEWING_REQUESTS_LIST_LIMIT_MAX = 100;

/**
 * Operational alert incidents (services/opsAlerts.js). One row per incident —
 * opened when a health condition appears, resolved when it clears — so the
 * desk is told once per outage, not once per sweep. The partial unique index
 * allows exactly one OPEN row per alert_key; resolved rows are the history.
 * Timestamps are ISO-8601 with a Z, written by the sweep, so they sort.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS ops_alerts (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_key            TEXT NOT NULL,
    severity             TEXT NOT NULL,
    message              TEXT NOT NULL,
    opened_at            TEXT NOT NULL,
    last_seen_at         TEXT NOT NULL,
    resolved_at          TEXT,
    notified_at          TEXT,
    notify_attempted_at  TEXT,
    notify_error         TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ops_alerts_open_key ON ops_alerts (alert_key) WHERE resolved_at IS NULL;
  CREATE INDEX IF NOT EXISTS idx_ops_alerts_resolved_at ON ops_alerts (resolved_at);
`);

function listOpenOpsAlerts() {
  return db.prepare('SELECT * FROM ops_alerts WHERE resolved_at IS NULL ORDER BY opened_at, id').all();
}

function listRecentOpsAlerts(limit = 10) {
  const n = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 100);
  return db.prepare('SELECT * FROM ops_alerts WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC, id DESC LIMIT ?').all(n);
}

function openOpsAlert({ key, severity, message, at = new Date().toISOString() }) {
  const info = db
    .prepare('INSERT INTO ops_alerts (alert_key, severity, message, opened_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
    .run(String(key), String(severity), String(message), at, at);
  return db.prepare('SELECT * FROM ops_alerts WHERE id = ?').get(info.lastInsertRowid);
}

function touchOpsAlert(id, { message, severity, at = new Date().toISOString() }) {
  db.prepare('UPDATE ops_alerts SET message = ?, severity = ?, last_seen_at = ? WHERE id = ? AND resolved_at IS NULL')
    .run(String(message), String(severity), at, id);
}

function resolveOpsAlert(id, at = new Date().toISOString()) {
  db.prepare('UPDATE ops_alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL').run(at, id);
}

/**
 * Named "last happened at" markers. `whatsapp_webhook` is touched by every
 * authenticated webhook delivery — a message, a status callback, even a
 * payload the parser cannot read — because only listings and assistant
 * messages are stored, and "nothing stored for a day" is not the same claim as
 * "the webhook stopped arriving". The ops alert sweep's silence check reads it.
 */
db.exec('CREATE TABLE IF NOT EXISTS engine_markers (name TEXT PRIMARY KEY, at TEXT NOT NULL)');

function touchEngineMarker(name, at = new Date().toISOString()) {
  db.prepare('INSERT INTO engine_markers (name, at) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET at = excluded.at')
    .run(String(name), at);
}

function getEngineMarker(name) {
  return db.prepare('SELECT at FROM engine_markers WHERE name = ?').get(String(name))?.at || null;
}

/**
 * Messages WhatsApp refused after Chakra accepted them, from the status events
 * Chakra forwards (services/sendStatus.js). The ops alert sweep counts them by
 * error code (2026-11-26: six hours of 131042 went unnoticed). ISO times.
 */
db.exec(`CREATE TABLE IF NOT EXISTS whatsapp_send_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wamid TEXT,
  recipient TEXT,
  code INTEGER,
  title TEXT,
  created_at TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_whatsapp_send_failures_created ON whatsapp_send_failures (created_at)');
// outboundCountSince runs on every 5-minute ops sweep.
db.exec('CREATE INDEX IF NOT EXISTS idx_whatsapp_message_log_created ON whatsapp_message_log (created_at)');

function recordWhatsAppSendFailure({ wamid = null, recipient = null, code = null, title = null, at = new Date().toISOString() } = {}) {
  db.prepare('INSERT INTO whatsapp_send_failures (wamid, recipient, code, title, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(wamid, recipient, code, title, at);
}

/** Refusals since `sinceIso`, one row per error code: {code, title, n}. */
function sendFailuresByCodeSince(sinceIso) {
  return db.prepare(
    `SELECT code, MAX(title) AS title, COUNT(*) AS n FROM whatsapp_send_failures
      WHERE created_at >= ? GROUP BY code ORDER BY n DESC`,
  ).all(sinceIso);
}

/** Outbound messages the engine logged since `sinceIso` (whatsapp_message_log keeps ISO times). */
function outboundCountSince(sinceIso) {
  return db.prepare("SELECT COUNT(*) AS n FROM whatsapp_message_log WHERE direction = 'out' AND created_at >= ?").get(sinceIso).n;
}

/** A successful send sets notified_at; a failed one records only the attempt and the error. */
function markOpsAlertNotified(id, { at = null, attemptedAt = null, error = null } = {}) {
  db.prepare(
    `UPDATE ops_alerts
     SET notified_at = COALESCE(?, notified_at),
         notify_attempted_at = COALESCE(?, ?, notify_attempted_at),
         notify_error = ?
     WHERE id = ?`,
  ).run(at, attemptedAt, at, error, id);
}

/**
 * The engine's half of the admin console's "what needs doing" counts. Every
 * one is an indexed COUNT; web/lib/adminWorkQueues.js caches the result so the
 * console's 30-second polling does not multiply them per open tab.
 */
function getWorkQueueCounts() {
  const count = (sql) => db.prepare(sql).get().n;
  return {
    escalatedViewings: count(`SELECT COUNT(*) AS n FROM viewing_requests vr WHERE ${VIEWING_FEED_VIEWS.escalated}`),
    awaitingAgent: count(`SELECT COUNT(*) AS n FROM viewing_requests vr WHERE ${VIEWING_FEED_VIEWS.awaiting_agent}`),
    pendingViewings: count("SELECT COUNT(*) AS n FROM viewing_requests WHERE status = 'PENDING'"),
    humanConversations: count("SELECT COUNT(*) AS n FROM conversations WHERE ai_active = 0 AND state != 'CLOSED'"),
    failedPushes24h: count("SELECT COUNT(*) AS n FROM lead_matches WHERE status = 'FAILED' AND created_at >= datetime('now', '-1 day')"),
    newLeads24h: count("SELECT COUNT(*) AS n FROM leads WHERE created_at >= datetime('now', '-1 day')"),
    openAlerts: count('SELECT COUNT(*) AS n FROM ops_alerts WHERE resolved_at IS NULL'),
  };
}

/**
 * Operational health, read from what the engine itself records: scheduled job
 * outcomes (job_runs), the most recent inbound traffic on each channel, send
 * failures, and the database file. Nothing here is a synthetic probe — a
 * "last inbound message" hours old on a weekday is the signal that the
 * WhatsApp webhook stopped arriving.
 */
function getEngineHealth() {
  const jobs = db.prepare('SELECT name, last_run_at, succeeded_at, last_error, run_count FROM job_runs ORDER BY name').all();
  const latest = (sql) => db.prepare(sql).get()?.at || null;
  const count = (sql) => db.prepare(sql).get().n;
  let dbSizeBytes = null;
  try {
    dbSizeBytes = require('fs').statSync(DB_PATH).size;
  } catch {
    dbSizeBytes = null;
  }
  return {
    jobs,
    // Delivery as WhatsApp reports it (services/sendStatus.js): refusals in the
    // last 30 minutes by error code, and what the engine sent in the last 20.
    sends: {
      lastStatusEventAt: getEngineMarker('whatsapp_status'),
      refusedByCode30m: sendFailuresByCodeSince(new Date(Date.now() - 30 * 60 * 1000).toISOString()),
      outbound20m: outboundCountSince(new Date(Date.now() - 20 * 60 * 1000).toISOString()),
    },
    traffic: {
      lastWebhookAt: getEngineMarker('whatsapp_webhook'),
      lastListingAt: latest('SELECT MAX(created_at) AS at FROM listings'),
      lastInboundMessageAt: latest("SELECT MAX(created_at) AS at FROM messages WHERE direction = 'inbound'"),
      lastLeadAt: latest('SELECT MAX(created_at) AS at FROM leads'),
      lastViewingRequestAt: latest('SELECT MAX(created_at) AS at FROM viewing_requests'),
      listings24h: count("SELECT COUNT(*) AS n FROM listings WHERE created_at >= datetime('now', '-1 day')"),
      leads24h: count("SELECT COUNT(*) AS n FROM leads WHERE created_at >= datetime('now', '-1 day')"),
    },
    // The WhatsApp group reader (group-reader/, services/groupRelay.js): on
    // only when GROUP_READER_ENABLED is set, so an engine without it never
    // alerts on a silence it should not expect.
    groupReader: {
      enabled: /^(1|on|true|yes)$/i.test(String(process.env.GROUP_READER_ENABLED || '')),
      lastIngestAt: getEngineMarker('group_reader_ingest'),
    },
    failures: {
      failedPushes24h: count("SELECT COUNT(*) AS n FROM lead_matches WHERE status = 'FAILED' AND created_at >= datetime('now', '-1 day')"),
      slaEscalations24h: count("SELECT COUNT(*) AS n FROM viewing_requests WHERE sla_alerted_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')"),
      failedJobs: jobs.filter((job) => job.last_error && (!job.succeeded_at || job.last_run_at > job.succeeded_at)).length,
    },
    database: { path: DB_PATH, sizeBytes: dbSizeBytes },
    alerts: { open: listOpenOpsAlerts(), recent: listRecentOpsAlerts(10) },
  };
}

/**
 * Agent dashboard's Visit Scheduler — viewing_requests carries no agent
 * column of its own (see the CREATE TABLE comment above), so ownership is
 * derived through its parent lead, one hop, mirroring listLeads' own
 * property_id-OR-assigned_agent ownership rule exactly: a request counts as
 * "this agent's" if the property it's for (its own property_id, falling
 * back to the parent lead's property_id when the request itself has none)
 * is one of the agent's own listings, OR the parent lead was addressed to
 * this agent by display name.
 *
 * @param {Object} [options]
 * @param {number[]} [options.propertyIds]
 * @param {string} [options.assignedAgent]
 * @param {string} [options.status] One of VIEWING_REQUEST_STATUSES.
 * @param {number} [options.limit]
 * @param {number} [options.offset]
 * @returns {{total: number, limit: number, offset: number, count: number, data: Object[]}}
 */
/**
 * Visit requests per listing, all time — the `visit_requests_total` column of
 * web's market-data export (lib/dataExport.js). The listing is the request's
 * own property_id, else its lead's, the same COALESCE the owner-scoped list
 * uses. Grouped here rather than paged out to web: one row per listing that
 * ever had a request, not one per request.
 *
 * @returns {Array<{property_id: number, n: number}>}
 */
function countViewingRequestsByProperty() {
  return db
    .prepare(
      `SELECT COALESCE(vr.property_id, l.property_id) AS property_id, COUNT(*) AS n
         FROM viewing_requests vr
         LEFT JOIN leads l ON l.id = vr.lead_id
        WHERE COALESCE(vr.property_id, l.property_id) IS NOT NULL
        GROUP BY 1`,
    )
    .all()
    .map((row) => ({ property_id: Number(row.property_id), n: Number(row.n) }));
}

/**
 * Visit requests per listing per UTC day, from `sinceDay` (YYYY-MM-DD) on —
 * the `visit_requests` column of Postgres's listing_stats_daily, written by
 * services/listingStatsRollup.js. Same listing attribution as
 * countViewingRequestsByProperty. `created_at` is SQLite's UTC
 * `YYYY-MM-DD HH:MM:SS`, so its first ten characters ARE the UTC day, the
 * key the rollup is built on.
 *
 * @param {string} sinceDay
 * @returns {Array<{listing_id: number, day: string, n: number}>}
 */
function countViewingRequestsByPropertyDay(sinceDay) {
  return db
    .prepare(
      `SELECT COALESCE(vr.property_id, l.property_id) AS listing_id,
              substr(vr.created_at, 1, 10) AS day,
              COUNT(*) AS n
         FROM viewing_requests vr
         LEFT JOIN leads l ON l.id = vr.lead_id
        WHERE COALESCE(vr.property_id, l.property_id) IS NOT NULL
          AND substr(vr.created_at, 1, 10) >= @since
        GROUP BY 1, 2`,
    )
    .all({ since: sinceDay })
    .map((row) => ({ listing_id: Number(row.listing_id), day: String(row.day), n: Number(row.n) }));
}

function listViewingRequestsForOwner({ propertyIds, assignedAgent, status, limit, offset } = {}) {
  const where = [];
  const params = {};

  if (status) {
    where.push('vr.status = @status');
    params.status = status;
  }

  const hasPropertyIds = Array.isArray(propertyIds) && propertyIds.length > 0;
  const hasAssignedAgent = !!assignedAgent;
  if (hasPropertyIds || hasAssignedAgent) {
    const ownerClauses = [];
    if (hasPropertyIds) {
      const placeholders = propertyIds.map((id, i) => {
        params[`p${i}`] = id;
        return `@p${i}`;
      });
      ownerClauses.push(`COALESCE(vr.property_id, l.property_id) IN (${placeholders.join(', ')})`);
    }
    if (hasAssignedAgent) {
      ownerClauses.push('l.assigned_agent = @assignedAgent');
      params.assignedAgent = assignedAgent;
    }
    where.push(`(${ownerClauses.join(' OR ')})`);
  } else {
    // No real ownership signal at all (an agent with no listings and no
    // display name yet) must never fall through to "every viewing request
    // in the system" — same defensive posture callers already take with
    // listLeads (see web/app/compte/agent/actions.js's assertOwnedLead,
    // which never calls this without at least one signal either).
    where.push('0 = 1');
  }

  const whereClause = `WHERE ${where.join(' AND ')}`;

  const parsedLimit = Number.parseInt(limit, 10);
  const resolvedLimit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), VIEWING_REQUESTS_LIST_LIMIT_MAX)
    : VIEWING_REQUESTS_LIST_LIMIT_DEFAULT;
  const parsedOffset = Number.parseInt(offset, 10);
  const resolvedOffset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  const fromJoin = `FROM viewing_requests vr JOIN leads l ON l.id = vr.lead_id`;

  const { total } = db.prepare(`SELECT COUNT(*) AS total ${fromJoin} ${whereClause}`).get(params);
  const data = db
    .prepare(
      `SELECT vr.id, vr.lead_id, vr.property_id, vr.requested_time, vr.status, vr.created_at,
              vr.scheduled_at, vr.first_response_at, vr.customer_notified_at, vr.agent_response_via,
              vr.checkin_response, vr.commune,
              vr.direct_contact_at, vr.direct_contact_channel, vr.direct_contact_by, vr.visit_mode,
              l.wa_id AS lead_wa_id, l.name AS lead_name, l.assigned_agent,
              l.property_id AS lead_property_id, l.commune AS lead_commune, l.quartier AS lead_quartier
       ${fromJoin} ${whereClause}
       ORDER BY vr.id DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit: resolvedLimit, offset: resolvedOffset });

  return { total, limit: resolvedLimit, offset: resolvedOffset, count: data.length, data };
}

/** Flush WAL and release the file handle on shutdown. */
function close() {
  db.close();
}

// ---------------------------------------------------------------------------
// Console deletion of visits and prospects (2026-10-21)
// ---------------------------------------------------------------------------

/**
 * Remove one visit request and what hangs off it here: the open WhatsApp
 * questions about it (pending_agent_actions / pending_customer_actions, whose
 * foreign keys would refuse the delete). The lead it came from stays — a
 * prospect is more than one visit. Postgres rows keyed by its id
 * (agent_performance_logs, agent_reviews) are left as history; nothing joins
 * them back to a missing visit. Returns the row as it was, or null.
 */
function deleteViewingRequest(id) {
  const numericId = Number.parseInt(id, 10);
  if (!Number.isInteger(numericId)) return null;
  return db.transaction(() => {
    const row = db.prepare('SELECT * FROM viewing_requests WHERE id = ?').get(numericId);
    if (!row) return null;
    db.prepare('DELETE FROM pending_agent_actions WHERE viewing_request_id = ?').run(numericId);
    db.prepare('DELETE FROM pending_customer_actions WHERE viewing_request_id = ?').run(numericId);
    db.prepare('DELETE FROM viewing_requests WHERE id = ?').run(numericId);
    return row;
  })();
}

/**
 * Remove a prospect (lead) and everything that exists only because of it: its
 * visit requests (and their open questions), the agencies it was pushed to
 * (lead_matches) and their proposals (lead_proposals). One transaction, so a
 * failure leaves the lead whole. The conversation it came from stays: it is
 * the customer's transcript, not this request's. Returns { lead, visits }.
 */
function deleteLead(id) {
  const numericId = Number.parseInt(id, 10);
  if (!Number.isInteger(numericId)) return null;
  return db.transaction(() => {
    const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(numericId);
    if (!lead) return null;
    const visitIds = db.prepare('SELECT id FROM viewing_requests WHERE lead_id = ?').all(numericId).map((r) => r.id);
    for (const visitId of visitIds) {
      db.prepare('DELETE FROM pending_agent_actions WHERE viewing_request_id = ?').run(visitId);
      db.prepare('DELETE FROM pending_customer_actions WHERE viewing_request_id = ?').run(visitId);
    }
    db.prepare('DELETE FROM viewing_requests WHERE lead_id = ?').run(numericId);
    db.prepare('DELETE FROM lead_proposals WHERE lead_id = ?').run(numericId);
    db.prepare('DELETE FROM lead_matches WHERE lead_id = ?').run(numericId);
    db.prepare('DELETE FROM leads WHERE id = ?').run(numericId);
    return { lead, visits: visitIds.length };
  })();
}

module.exports = {
  db,
  deleteViewingRequest,
  deleteLead,
  countViewingRequestsByPropertyDay,
  saveListing,
  insertListing,
  attributeListingToAgent,
  findByWamid,
  findLatestPendingListing,
  setDraftAsideAsCustomerMessage,
  clearOnboardingSession,
  publishListing,
  retryInterruptedSyncs,
  SYNC_RETRY_AFTER_MINUTES,
  SYNC_MAX_ATTEMPTS,
  expandAndPublishListing,
  photosByProperty,
  findRecentPublishedListing,
  resyncListing,
  findListingAwaitingSalePrice,
  setAwaitingSalePrice,
  withdrawDraft,
  CORRECTION_WINDOW_MS,
  applyListingCorrection,
  getListings,
  getRecentListings,
  getListing,
  getListingByRemotePropertyId,
  getRemotePropertyIdsForWaId,
  attributeListingsForWaId,
  getReferralCapture,
  recordReferralCapture,
  countListings,
  parseRow,
  migrate,
  migrateConversations,
  CONVERSATIONS_EXTENDED_COLUMNS,
  seedLocations,
  close,
  DB_PATH,
  BASE_COLUMNS,
  EXTENDED_COLUMNS,
  LISTINGS_LIMIT_DEFAULT,
  LISTINGS_LIMIT_MAX,

  // Conversations / messages / leads / viewing requests
  createConversation,
  getConversation,
  getActiveConversation,
  updateConversationState,
  updateConversationRequirements,
  setLastShownProperties,
  setSelectedProperty,
  setConversationAiActive,
  assignConversationAgent,
  updateConversationNotes,
  listConversations,
  recordMessage,
  MESSAGE_SENDERS,
  MESSAGES_EXTENDED_COLUMNS,
  getLatestMessagesForAdmin,
  listLeadMatches,
  LEAD_MATCH_STATUS_FILTERS,
  countLeadsByWaIds,
  getLeadAnalytics,
  getInteractionCounts,
  listContactLog,
  INTERACTION_LEAD_SOURCES,
  recordTeamIntroductionLead,
  VIEWING_FEED_VIEWS,
  recordWhatsAppMessage,
  listWhatsAppMessages,
  recordAgentContactAttempt,
  listAgentContactAttempts,
  findRecentLeadFor,
  findOpenViewingFor,
  findPendingViewingFor,
  closeDuplicateViewings,
  listLiveViewingsOnProperty,
  markViewingListingClosed,
  refreshPendingViewing,
  CONTACT_ATTEMPT_CHANNELS,
  CONTACT_ATTEMPT_SOURCES,
  markViewingProposalSent,
  markViewingProposalReminded,
  markViewingProposalRefused,
  listViewingProposalsAwaitingCustomer,
  setViewingCommuneIfMissing,
  getWorkQueueCounts,
  getEngineHealth,
  getMessages,
  getRecentMessages,
  createLead,
  getLead,
  getDemandReport,
  demandBudgetBand,
  getLeadByConversationId,
  getLeadsByConversation,
  updateLeadStatus,
  assignLead,
  updateLeadRequirements,
  resetLeadProposals,
  LEAD_REQUIREMENT_FIELDS,
  getLeadsByStatus,
  listLeads,
  listOpenLeads,
  createLeadProposal,
  getLeadProposals,
  getLastJobRun,
  recordJobRun,
  getOnboardingSession,
  openOnboardingSession,
  completeOnboardingSession,
  recordLeadMatch,
  markLeadMatchFailed,
  getLeadMatches,
  getMatchingStats,
  getAgentResponsivenessSince,
  countAgentMatchesSince,
  getLeadMatchById,
  getLeadMatchForAgent,
  latestLeadMatchTo,
  markLeadMatchTextHinted,
  countLeadClaims,
  claimLeadMatch,
  declineLeadMatch,
  DIRECTED_LEAD_SOURCES,
  isOpenRequestSource,
  countAgentProposalsSince,
  MAX_PITCHES_PER_LEAD,
  createViewingRequest,
  normalizeVisitMode,
  VISIT_MODES,
  getViewingRequest,
  getViewingRequestWithLead,
  listViewingRequestsForCustomer,
  setViewingCancelledBy,
  markLeadViewingRequested,
  clearPendingCustomerActionsForViewing,
  setViewingDeclineReason,
  setPendingAgentAction,
  getPendingAgentAction,
  clearPendingAgentAction,
  setPendingListingAction,
  getPendingListingAction,
  clearPendingListingAction,
  sweepStalePendingListingActions,
  hasOpenAgentQuestion,
  PENDING_ACTION_TTL_MS,
  setPendingCustomerAction,
  setAgentRating,
  getPendingCustomerAction,
  clearPendingCustomerAction,
  updateViewingRequest,
  listViewingRequestsForOwner,
  countViewingRequestsByProperty,
  VIEWING_REQUEST_STATUSES,
  // Speed-to-lead: the SLA sweep and the post-visit check-in.
  setViewingScheduledAt,
  listViewingRequestsAwaitingSla,
  markSlaAlerted,
  recentContactTapAlert,
  createContactTapAlert,
  markContactTapAlertSent,
  getContactTapAlert,
  answerContactTapAlert,
  listContactTapAlerts,
  findContactTapAlertForVisitor,
  attachCustomerToContactTapAlert,
  setContactTapAlertLead,
  setContactTapAlertViewing,
  markContactTapVisitTimeAsked,
  markContactTapClarified,
  recordContactTapOutcome,
  CONTACT_TAP_OUTCOMES,
  latestContactTapAlertTo,
  contactTapAwaitingVisitTime,
  listContactTapAlertsForAgent,
  contactTapReplyRates,
  listUnansweredContactTapAlerts,
  markContactTapAlertsDigested,
  createDirectContactLead,
  CONTACT_TAP_ANSWERS,
  listViewingRequestsDueForContactCheck,
  markContactCheckSent,
  recordViewingDirectContact,
  DIRECT_CONTACT_CHANNELS,
  DIRECT_CONTACT_SOURCES,
  listViewingRequestsDueForCheckin,
  markCheckinSent,
  setCheckinResponse,
  CHECKIN_RESPONSES,
  // Direct-to-agent routing, performance and fall-through reasons.
  setViewingRouting,
  recordViewingFirstResponse,
  setViewingAgentResponseVia,
  markViewingCustomerNotified,
  clearPendingAgentActionsForViewing,
  listVisitsToAskAgentDone,
  markAgentDoneAsked,
  recordAgentVisitOutcome,
  markVisitReceiptSent,
  listBusySlots,
  countRecentVisitBatches,
  AGENT_VISIT_OUTCOMES,
  AGENT_RESPONSE_CHANNELS,
  setViewingDeclineCode,
  reassignViewingRequest,
  listAllViewingRequests,
  ROUTING_TYPES,
  DECLINE_REASON_CODES,
  DECLINE_REASON_BY,
  LEAD_STATUSES,
  CONVERSATION_REQUIREMENT_FIELDS,
  // Pushed operational alerts (services/opsAlerts.js).
  listOpenOpsAlerts,
  listRecentOpsAlerts,
  openOpsAlert,
  touchOpsAlert,
  resolveOpsAlert,
  markOpsAlertNotified,
  touchEngineMarker,
  getEngineMarker,
  recordWhatsAppSendFailure,
  sendFailuresByCodeSince,
  outboundCountSince,
};
