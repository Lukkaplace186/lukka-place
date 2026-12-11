/**
 * services/postgres.js
 *
 * Hybrid-sync: local SQLite (services/db.js) stays the fast, always-available
 * engine store; a *published* listing is additionally pushed to the Supabase
 * Postgres database the actual lukkaplace.com website and admin panel read
 * from — so it shows up in the site's pending-approval queue.
 *
 * This replaces an earlier attempt (services/mysql.js, now deleted) that
 * synced to a Hostinger MySQL database which turned out NOT to be what the
 * live site actually uses — confirmed by connecting directly and finding
 * property/vendor ids the website's own admin panel shows that don't exist
 * in that MySQL database at all.
 *
 * Field conventions below are not guessed: they're reverse-engineered from
 * real rows written by an earlier (now-dormant, last active 2026-08-09)
 * WhatsApp-to-property bot that used this exact database successfully —
 * several of its listings are already live and approved. Notable findings:
 *   - No vendor is created or required: bot-sourced properties use
 *     vendor_id = 0 (shows as "Admin" in the admin panel's "Post by" column).
 *     No vendor means no membership row is needed either.
 *   - `properties.type` is written capitalized ('Residential'/'Commercial'),
 *     independent of property_categories.type, which is lowercase.
 *   - `properties.area` is a text column here, not integer.
 *   - `property_contents` gets exactly one row, at language_id = 20 (the
 *     site's default/English slot) — even though the content itself is
 *     French/Lingala. The `language_id` here is a UI-locale bucket, not a
 *     claim about the text's actual language.
 *   - `featured_image` must be a full URL, not a bare filename — the site's
 *     own placeholder for "no photo yet" is
 *     https://lukkaplace.com/assets/img/noimage.jpg, used verbatim below when
 *     a listing has no downloaded photos, or Supabase Storage isn't
 *     configured. When photos exist, they're uploaded via
 *     services/supabaseStorage.js to the same bucket/path convention the
 *     old bot used, and the resulting public URLs are used instead.
 *
 * Never throws into the WhatsApp reply path — see services/db.js
 * publishListing, which calls this fire-and-forget.
 */

const { normaliseUtilities } = require('./utilities');
const { normaliseCommercialSpecs } = require('./commercial');
const { normaliseListingDetails } = require('./listingDetails');
const { Pool } = require('pg');
const { handleConnectionErrors } = require('./pgPoolErrors');
const { uploadListingPhotos, uploadListingVideos, resolveLocalPath } = require('./supabaseStorage');
const { coverFirst } = require('./coverPhotoAi');
const { resolveCommune, resolveQuartier, tidyListingLocation, LOCATIONS } = require('./locations');
const { cityOfCommune, communeLabel, resolveCity, DEFAULT_CITY } = require('./cities');
const { storeListingCoordinates, locationInputsChanged } = require('./geocoding');
const agentNumbers = require('./agentNumbers');

// The site's own "no photo" asset — used verbatim so a WhatsApp listing with
// no successfully-downloaded image looks exactly like any other unphotographed
// listing on the site, rather than a broken link.
const NO_PHOTO_URL = 'https://lukkaplace.com/assets/img/noimage.jpg';

// The site's default/UI-locale language slot — see module doc comment for
// why French content is written here rather than under the French row.
const CONTENT_LANGUAGE_ID = 20;

function isConfigured() {
  return Boolean(
    process.env.DB_HOST && process.env.DB_USER && process.env.DB_PASSWORD && process.env.DB_NAME,
  );
}

let pool = null;
function getPool() {
  if (!pool) {
    pool = new Pool({
      host: process.env.DB_HOST,
      port: Number.parseInt(process.env.DB_PORT, 10) || 5432,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      // Supabase's pooler terminates TLS with a cert chain Node doesn't
      // always have locally trusted; the connection itself is still
      // encrypted, just not chain-verified.
      ssl: { rejectUnauthorized: false },
      max: 5,
    });
    // A dropped connection is logged, never a crash (services/pgPoolErrors.js).
    handleConnectionErrors(pool, 'postgres');
  }
  return pool;
}

// ---------------------------------------------------------------------------
// Taxonomy — loaded once per process and cached. A restart is required to
// pick up a taxonomy change made in the website admin.
// ---------------------------------------------------------------------------

let taxonomyCache = null;

/** Strip accents and case for forgiving free-text matches. */
function normaliseText(text) {
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** French category name -> { id, type }. */
async function loadCategories(client) {
  const { rows } = await client.query(
    `SELECT pc.id, pc.type, pcc.name
     FROM property_categories pc
     JOIN property_category_contents pcc ON pcc.category_id = pc.id
     WHERE pcc.language_id = 26`,
  );
  const map = new Map();
  for (const row of rows) map.set(normaliseText(row.name), { id: row.id, type: row.type });
  return map;
}

/**
 * The site's DRC location rows: the country id, every city's id by name
 * (property_city_contents, either language), and every commune's amenity id
 * (location_communes, migrations/20261020_multi_city.sql). state_id stays null
 * to match the proven pattern from real WhatsApp-sourced listings.
 *
 * Before that migration has run, `location_communes` does not exist: the
 * commune map falls back to Kinshasa's 24 (COMMUNE_AMENITY_IDS), so Kinshasa
 * publishing never depends on it.
 */
async function loadLocation(client) {
  const { rows: countryRows } = await client.query(
    `SELECT country_id FROM property_country_contents WHERE name ILIKE '%Congo%' LIMIT 1`,
  );
  const { rows: cityRows } = await client.query('SELECT city_id, name FROM property_city_contents');
  const cityIds = new Map(cityRows.map((r) => [normaliseText(r.name), Number(r.city_id)]));
  if (!countryRows.length || !cityIds.has(normaliseText(DEFAULT_CITY))) {
    throw new Error(
      'services/postgres.js: could not resolve DRC / Kinshasa in the property_*_contents tables — has the site\'s location taxonomy changed?',
    );
  }

  // Runs before syncListingToPostgres opens its transaction (loadTaxonomy's
  // only caller), so a missing table is a plain failed query, not an aborted
  // transaction.
  let communeAmenityIds = new Map(Object.entries(COMMUNE_AMENITY_IDS));
  try {
    const { rows } = await client.query('SELECT name, amenity_id FROM location_communes');
    if (rows.length) communeAmenityIds = new Map(rows.map((r) => [r.name, Number(r.amenity_id)]));
  } catch (err) {
    if (err.code !== '42P01') throw err;
    console.warn('[postgres] location_communes missing — Kinshasa communes only (run scripts/migrate-multi-city.js)');
  }

  return {
    countryId: countryRows[0].country_id,
    cityId: cityIds.get(normaliseText(DEFAULT_CITY)),
    cityIds,
    communeAmenityIds,
  };
}

/**
 * The `{ countryId, cityId }` one listing is published under: its commune's
 * city, else the city the agent named, else Kinshasa (every older row). A
 * city the site's taxonomy does not have is an error, not Kinshasa: a
 * Lubumbashi listing must never go live labelled as being in Kinshasa.
 */
function resolveRowLocation(row, location) {
  const city = cityOfCommune(row.commune) || resolveCity(row.city) || DEFAULT_CITY;
  const cityId = location.cityIds ? location.cityIds.get(normaliseText(city)) : location.cityId;
  if (!cityId) {
    throw new Error(`services/postgres.js: no property_cities row for "${city}" — run scripts/migrate-multi-city.js`);
  }
  return { countryId: location.countryId, cityId, city };
}

async function loadTaxonomy(client) {
  if (taxonomyCache) return taxonomyCache;
  const categories = await loadCategories(client);
  const location = await loadLocation(client);
  taxonomyCache = { categories, location };
  return taxonomyCache;
}

// ---------------------------------------------------------------------------
// Field mapping
// ---------------------------------------------------------------------------

/**
 * Our property_type -> nearest-fit French category name. Unlike the earlier
 * MySQL attempt, this schema has a dedicated Entrepôt/Warehouse category, so
 * 'entrepot' gets an exact match instead of falling back to Immeuble.
 *
 * A list is tried in order, newest category first, so a database where its
 * migration has not run still files the listing somewhere sensible:
 * 'bureau' (20261019_commercial_spaces.sql) falls back to Immeuble; 'villa'
 * and 'concession' (20261022_property_types_immeuble_villa_concession.sql)
 * to Maison and Terrain; and Immeuble is still found under its old name
 * "Bâtiment". The taxonomy is cached per process, so the engine needs a
 * restart after either migration.
 */
const CATEGORY_FALLBACK_FR = {
  appartement: 'appartement',
  studio: ['studio', 'appartement'],
  chambre: ['chambre / annexe', 'appartement'],
  villa: ['villa', 'maison'],
  maison: 'maison',
  duplex: 'duplex',
  chambre_salon: 'appartement',
  parcelle: 'terrain',
  terrain: 'terrain',
  concession: ['concession', 'terrain'],
  ferme: ['ferme / terrain agricole', 'terrain'],
  bureau: ['bureau', 'immeuble', 'batiment'],
  boutique: 'boutique',
  entrepot: 'entrepot',
  immeuble: ['immeuble', 'batiment'],
  autre: 'appartement',
};

/**
 * A parcelle whose sub-type is a villa is filed under Villa once that
 * category exists; before, and for every other sub-type, a parcelle stays
 * on Terrain as it always has.
 */
function resolveCategory(propertyType, categories, parcelleSubtype = null) {
  const wanted = propertyType === 'parcelle' && parcelleSubtype === 'villa'
    ? ['villa', 'terrain']
    : [].concat(CATEGORY_FALLBACK_FR[propertyType] || CATEGORY_FALLBACK_FR.autre);
  for (const name of wanted) {
    const match = categories.get(normaliseText(name));
    if (match) return match;
  }

  const fallback = categories.values().next().value;
  console.warn(
    `[postgres] no category match for property_type='${propertyType}' (wanted '${wanted}') — using '${fallback?.id}' as fallback`,
  );
  return fallback;
}

/** properties.type is capitalized here, independent of category.type's own casing. */
function capitalise(text) {
  const str = String(text || '');
  return str.charAt(0).toUpperCase() + str.slice(1).toLowerCase();
}

const PROPERTY_TYPE_LABELS_FR = {
  appartement: 'Appartement',
  studio: 'Studio',
  villa: 'Villa',
  maison: 'Maison',
  duplex: 'Duplex',
  chambre_salon: 'Chambre salon',
  parcelle: 'Parcelle',
  terrain: 'Terrain',
  concession: 'Concession',
  ferme: 'Ferme',
  chambre: 'Chambre',
  bureau: 'Bureau',
  boutique: 'Boutique',
  entrepot: 'Entrepôt',
  immeuble: 'Immeuble',
  autre: 'Bien immobilier',
};

function buildTitle(row) {
  const kind = PROPERTY_TYPE_LABELS_FR[row.property_type] || 'Bien immobilier';
  const action = row.transaction_type === 'vente' ? 'à vendre' : 'à louer';
  const beds = row.bedrooms ? `${row.bedrooms} chambre${row.bedrooms > 1 ? 's' : ''} — ` : '';
  const where = row.commune ? ` à ${row.commune}` : '';
  return `${beds}${kind} ${action}${where}`.trim();
}

function buildAddress(row) {
  const city = cityOfCommune(row.commune) || resolveCity(row.city) || DEFAULT_CITY;
  const commune = row.commune ? communeLabel(row.commune) : null;
  const parts = [row.quartier, commune === city ? null : commune, city].filter(Boolean);
  return parts.join(', ');
}

/**
 * Resolve `properties.agent_id` by matching the real submitting WhatsApp
 * number (`row.wa_id`, E.164 without '+') against `agents.phone`.
 *
 * `agents.phone` was migrated 2026-08-19 from a 32-bit `integer` (which
 * could never hold a real E.164 number — 243997123456 overflows int4's
 * ~2.1B max) to `VARCHAR(32)`. That fixes the overflow, but there is still
 * no form constraining how a real phone number gets typed into that column
 * — '+243997123456', '243997123456', '0997123456' with spaces or dashes
 * are all plausible once the Laravel admin side grows real input. Comparing
 * raw strings would silently never match on formatting alone and quietly
 * defeat the whole mechanism, so both sides are digit-only normalised
 * before comparing — still an exact match, just one '+'/spaces/dashes
 * can't derail. This does NOT reconcile a local-format number (leading
 * trunk '0', no country code) against wa_id's E.164 form — that's a real
 * DRC dialling-convention decision, not something to guess at here.
 *
 * Currently a safe no-op in practice: the live `agents` table holds exactly
 * one row, and it's test/placeholder data, so this will resolve to `null`
 * for every real listing until real agent accounts with real phone numbers
 * exist. That's the correct behaviour, not a bug — `null` is what makes a
 * card fall back to the single central WhatsApp CTA, exactly as it does
 * today. Never fabricates a match.
 *
 * @param {import('pg').PoolClient} client
 * @param {string|null|undefined} waId
 * @returns {Promise<number|null>}
 */
async function resolveAgentId(client, waId) {
  if (!waId) return null;
  const digitsOnly = String(waId).replace(/\D/g, '');
  if (!digitsOnly) return null;
  // `phone_verified_at IS NOT NULL` matters: attribution decides whose name
  // appears on a public listing and which number its WhatsApp CTA dials. Three
  // of the four live agent rows are active but unverified, and one of those
  // carries the central Lukka Place number itself — so an unverified account
  // claiming listings is a real, currently-reachable state, not a theoretical
  // one. Verification is the only signal we have that the holder of that
  // number actually asked for the account.
  //
  // A number the team linked to the agent (services/agentNumbers.js) counts
  // too; the account whose own phone it is wins. The gates stay on the agent.
  const extra = await agentNumbers.extraNumbersAvailable(client);
  const { rows } = await client.query(
    `SELECT id FROM agents
     WHERE ${agentNumbers.numberMatchSql('', '$1', extra)}
       AND phone_verified_at IS NOT NULL
       AND deleted_at IS NULL
     ${extra ? `ORDER BY ${agentNumbers.ownNumberFirstSql('', '$1', true)}id` : ''}
     LIMIT 1`,
    [digitsOnly],
  );
  return rows[0]?.id ?? null;
}

/**
 * Attribute every already-published listing sent from `waId` to that agent,
 * for listings that currently have no agent at all.
 *
 * resolveAgentId only runs during a sync, and a sync only happens when a
 * listing is published or corrected. An agent who WhatsApps listings *before*
 * registering on the web — overwhelmingly the real-world order — is therefore
 * never linked to anything they sent, permanently: 23 of 31 live listings had
 * `agent_id IS NULL` when this was written. Their submitters cannot edit them,
 * cannot mark them sold, and never see them in their dashboard, while every
 * enquiry routes to the central number instead of to them.
 *
 * This closes that gap from the other side: call it when an agent's phone is
 * verified, and their existing work is claimed. `remotePropertyIds` comes from
 * the engine's own SQLite (the only place that knows which wa_id submitted
 * which property id — Postgres stores no submitter phone).
 *
 * Only ever fills a NULL: an attribution an admin made by hand always wins.
 *
 * @param {number[]} remotePropertyIds
 * @param {string} waId
 * @returns {Promise<{agentId: number|null, linkedIds: number[]}>}
 */
async function linkListingsToAgent(remotePropertyIds, waId) {
  if (!isConfigured()) return { agentId: null, linkedIds: [] };
  const ids = (remotePropertyIds || []).map(Number).filter(Number.isFinite);
  if (!ids.length) return { agentId: null, linkedIds: [] };

  const client = await getPool().connect();
  try {
    const agentId = await resolveAgentId(client, waId);
    if (!agentId) return { agentId: null, linkedIds: [] };

    const { rows } = await client.query(
      `UPDATE properties SET agent_id = $1, updated_at = NOW()
       WHERE id = ANY($2) AND agent_id IS NULL
       RETURNING id`,
      [agentId, ids],
    );
    return { agentId, linkedIds: rows.map((r) => r.id) };
  } finally {
    client.release();
  }
}

/**
 * Build the `properties` INSERT/UPDATE values object — a pure function
 * (unlike syncListingToPostgres itself) so its shape is directly
 * unit-testable without a live Postgres connection. Takes the already
 * resolved `category` (services/postgres.js's own async taxonomy lookup),
 * `location` ({ countryId, cityId }), and `agentId` (resolveAgentId above)
 * rather than looking any of them up itself.
 *
 * @param {Object} row A parsed listing row (services/db.js getListing() shape).
 * @param {Object} params
 * @param {{id: number, type: string}} params.category
 * @param {{countryId: number, cityId: number}} params.location
 * @param {number|null} [params.agentId]
 */
function buildPropertyValues(row, { category, location, agentId = null }) {
  const purpose = row.transaction_type === 'vente' ? 'sale' : 'rent';
  const area = Number.isFinite(row.surface_area_sqm) ? String(Math.round(row.surface_area_sqm * 100) / 100) : '0';

  return {
    vendor_id: 0,
    agent_id: agentId,
    category_id: category.id,
    country_id: location.countryId,
    state_id: null,
    city_id: location.cityId,
    featured_image: NO_PHOTO_URL,
    price: row.price ?? null,
    purpose,
    type: capitalise(category.type),
    beds: row.bedrooms ?? null,
    bath: row.bathrooms ?? null,
    area,
    // Dedicated column (added 2026-08-15) for exact-match search filters —
    // the commune amenity tag and the free-text address (buildAddress) stay
    // as they were; this is additive, not a replacement for either.
    quartier: row.quartier ?? null,
    // Dedicated columns (added 2026-08-15) for the classification fields
    // introduced alongside the parcelle/appartement prompt rules — see
    // services/openai.js's PARCELLE_SUBTYPES. All three are nullable and
    // simply absent from most listings (an appartement has no
    // parcelle_subtype or units_count; most listings have no reference
    // code), so `?? null` is the whole story here — nothing else reads or
    // depends on these three, unlike quartier/commune.
    parcelle_subtype: row.parcelle_subtype ?? null,
    units_count: row.units_count ?? null,
    reference: row.reference ?? null,
    // Real intake data (services/db.js CORRECTABLE_FIELDS, services/openai.js's
    // extraction prompt) that used to be dropped here before reaching the
    // public site — added once `price_period`/`deposit_months` columns exist
    // on the live Supabase `properties` table (coordinate that migration
    // before deploying this change; the sync will fail with a Postgres
    // "column does not exist" error until it does). Powers web/'s "Garantie
    // N mois" badge — see web/lib/listings.js's SELECT_FIELDS.
    price_period: row.price_period ?? null,
    // The three entry costs stay THREE fields all the way to the storefront.
    // `deposit_months` alone was all `properties` could hold until the
    // advance/commission columns were added (scripts/migrate-entry-cost-
    // columns.js), which is why "Garantie : 3 + 1 + 1" could only ever be
    // shown there as "Garantie 3 mois" — the other two were parsed, stored in
    // SQLite, and then dropped on the way out. Never re-sum them here: a
    // single 5 in deposit_months is the exact overstatement the split undid.
    deposit_months: row.deposit_months ?? null,
    advance_months: row.advance_months ?? null,
    commission_months: row.commission_months ?? null,
    // The storefront's "Caractéristiques principales" bullets. `features` is
    // a real text[] on properties (scripts/migrate-listing-features.js);
    // node-pg serialises a JS array of strings to it directly, so the
    // decoded SQLite array passes straight through.
    //
    // NULL, not [], when the agent's message stated no key feature. The two
    // are different claims on the read side: web/lib/descriptionParser.js
    // treats a missing column as "fall back to the keyword pass over the
    // description", and an empty array would say "the extraction ran and
    // found nothing", suppressing that fallback for a legacy-shaped row.
    features: Array.isArray(row.features) && row.features.length ? row.features : null,
    status: 1,
    approve_status: 0,
  };
}

/**
 * The subset of buildPropertyValues() that may be written when the property
 * already exists in Postgres.
 *
 * Two fields are deliberately dropped, because on an existing row they are
 * owned by somebody else and re-asserting the intake's opinion destroys a
 * real decision:
 *
 *   approve_status — owned by the human moderator in web/'s admin panel.
 *     buildPropertyValues always says 0 ("pending"), which is right for a
 *     brand-new listing and catastrophic for an existing one: re-syncing an
 *     approved, publicly-live listing silently reverted it to pending and
 *     dropped it off the site. This is not hypothetical — it happened to
 *     properties #256 and #257 in production, and
 *     scripts/restore-approval-256-257.js is the hand-written recovery.
 *     A re-sync is triggered by an agent replying "OK" twice, by a Chakra
 *     redelivery, or by scripts/resync-published-listings.js.
 *
 *   agent_id when it resolves to null — owned by whoever last attributed the
 *     listing. resolveAgentId() only matches a wa_id against a registered
 *     agent, so it returns null for a listing whose agent has no account
 *     yet. Writing that null over an agent_id an admin set by hand (web/'s
 *     assignAgentToListingAction) would silently un-attribute the listing.
 *     A non-null resolution is still written, so an agent who registers
 *     after submitting gets picked up on the next sync.
 *
 * `status` stays: it is always 1 on both paths and carries no human decision.
 *
 * @param {Object} values A buildPropertyValues() result.
 * @returns {Object} A new object; the input is not mutated.
 */
function updatablePropertyValues(values, currentListingStatus = null, { deleted = false } = {}) {
  const { approve_status: _approveStatus, ...updatable } = values;
  if (updatable.agent_id == null) delete updatable.agent_id;

  // Never republish a listing that has left the market.
  //
  // buildPropertyValues always sets `status = 1` (visible), and a correction
  // to an already-published listing re-syncs the whole row
  // (routes/webhook.js's resyncListing). On a property that markPropertySold
  // had set to `status = 0`, that silently put a sold listing back on the
  // public site while `listing_status` still said 'closed' — the two axes
  // disagreeing, which web/CLAUDE.md names as the bug that keeps recurring
  // here.
  //
  // 'under_offer' is included for the same reason: an agent correcting the
  // price of a property they have just told us is under offer has not
  // thereby put it back on the market.
  // A listing deleted from the console (web/lib/adminSoftDelete.js:
  // `deleted_at` + `status = 0`) is not brought back by a correction either.
  if (currentListingStatus === 'closed' || currentListingStatus === 'under_offer' || deleted) {
    delete updatable.status;
  }
  return updatable;
}

/**
 * Kinshasa communes have no dedicated column anywhere in this schema (checked
 * directly against the live database: `properties`/`property_contents` carry
 * only state_id/city_id and a free-text address). The site instead tags a
 * commune through the generic `amenities` facility — ids 21-44 are, in
 * practice, the 24 communes: confirmed by querying `amenity_contents`
 * directly, which returns exactly 24 rows named for the 24 communes, in the
 * same alphabetical order this codebase already uses. Quartier has no
 * structured home in this schema at all (no equivalent table exists for it);
 * it only ever reaches Supabase via the free-text address (buildAddress).
 */
const COMMUNE_AMENITY_IDS = {
  Bandalungwa: 21, Barumbu: 22, Bumbu: 23, Gombe: 24, Kalamu: 25,
  'Kasa-Vubu': 26, Kimbanseke: 27, Kinshasa: 28, Kintambo: 29, Kisenso: 30,
  Lemba: 31, Limete: 32, Lingwala: 33, Makala: 34, Maluku: 35, Masina: 36,
  Matete: 37, 'Mont-Ngafula': 38, Ndjili: 39, Ngaba: 40, Ngaliema: 41,
  'Ngiri-Ngiri': 42, Nsele: 43, Selembao: 44,
};

/** property_contents.description is NOT NULL and the site itself requires >= 15 chars. */
function buildDescription(row) {
  // Two prices from the agent (owner, 2026-11-21): the listing shows the
  // asking price, and the description tells the customer how low it can go.
  const low = Number(row.parsed_json?.negotiable_price);
  const negotiable = Number.isFinite(low) && low > 0 && low < Number(row.price)
    ? ` Prix négociable : jusqu'à ${low.toLocaleString('fr-FR').replace(/[  ]/g, ' ')} ${row.currency === 'CDF' ? 'FC' : row.currency === 'EUR' ? '€' : '$'}${row.transaction_type === 'vente' ? '' : ({ mois: ' / mois', an: ' / an', jour: ' / jour', semaine: ' / semaine' }[row.price_period || 'mois'] || '')}.`
    : '';
  // The estate-agent prose (services/listingDescription.js) when one was
  // written from this row's current facts; the one-line summary otherwise.
  const prose = row.public_description && row.public_description.trim();
  if (prose && prose.length >= 15) return `${prose}${negotiable ? `

${negotiable.trim()}` : ''}`;
  const summary = row.summary_fr && row.summary_fr.trim();
  if (summary && summary.length >= 15) return `${summary}${negotiable}`;

  const parts = [
    PROPERTY_TYPE_LABELS_FR[row.property_type] || 'Bien immobilier',
    row.transaction_type === 'vente' ? 'à vendre' : 'à louer',
    row.commune ? `à ${row.commune}` : null,
    row.price ? `— ${row.price} ${row.currency || 'USD'}` : null,
  ].filter(Boolean);
  return `${parts.join(' ')}.${negotiable} Annonce reçue via WhatsApp, en attente de détails complémentaires.`;
}

function slugify(text) {
  return normaliseText(text)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Defense in depth: routes/webhook.js already normalises commune/quartier
 * before a fresh extraction is stored, but a row can also reach the sync
 * layer un-normalised — a pre-resolver legacy row, or one written by a path
 * that bypassed the webhook (a direct services/db.js call, a future admin
 * edit, scripts/backfill-locations.js). Never let un-normalised text reach
 * the live site's amenity tag or its address column just because of *how*
 * the row got here. A no-op when both fields are already absent/canonical.
 *
 * @param {Object} row
 * @returns {Object} A shallow copy of `row` with commune/quartier resolved.
 */
function normaliseRowLocation(row) {
  if (!row || (!row.commune && !row.quartier)) return row;

  const city = resolveCity(row.city);
  const resolvedCommune = row.commune
    ? resolveCommune(row.commune, { city }) || resolveCommune(row.commune) || row.commune
    : row.commune;
  if (resolvedCommune && LOCATIONS[resolvedCommune]) {
    // A landmark stays out of the quartier; a quartier named in the reference
    // fills an empty one (services/locations.js tidyListingLocation).
    const tidy = tidyListingLocation({ commune: resolvedCommune, quartier: row.quartier, reference: row.reference });
    return { ...row, commune: resolvedCommune, quartier: tidy.quartier, reference: tidy.reference };
  }
  const resolvedQuartier = row.quartier
    ? resolveQuartier(row.quartier, resolvedCommune) || row.quartier
    : row.quartier;

  return { ...row, commune: resolvedCommune, quartier: resolvedQuartier };
}

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

/**
 * Insert or update this listing's row on the website's Supabase database.
 * No-ops (logged) if DB_HOST/DB_USER/DB_PASSWORD/DB_NAME aren't all set, so
 * this is always safe to call — including from the test suite.
 *
 * @param {Object} row  A parsed listing row from services/db.js (getListing()
 *        shape — `photos`/`amenities` already decoded to arrays).
 * @returns {Promise<number|null>} The Postgres `properties.id`, or null if skipped.
 */
/**
 * Take a live listing off the market from WhatsApp — "c'est loué", "vendu".
 *
 * Sets `listing_status = 'under_offer'` and NOT 'closed', deliberately.
 * web/app/compte/agent/actions.js makes 'closed' reachable only through
 * markListingSoldAction, because it must carry a real `sold_price`: the
 * institutional market export (asking vs achieved) is built on that figure,
 * and a closed row with a NULL sold_price silently corrupts it.
 *
 * 'under_offer' needs no figure, retires the listing from active browsing
 * immediately, and is honest about what we actually know. The agent is then
 * asked for the price, and answering upgrades it to 'closed' — see
 * markPropertySold below.
 *
 * @returns {Promise<boolean>} whether a row was actually updated.
 */
async function markPropertyUnderOffer(remotePropertyId) {
  if (!isConfigured() || !remotePropertyId) return false;
  const { rowCount } = await getPool().query(
    // IS DISTINCT FROM, not <>. listing_status is NULL on rows that predate
    // the column (web/lib/dataExport.js COALESCEs it to 'active' for exactly
    // that reason), and `NULL <> 'closed'` is NULL, not true — so a plain <>
    // guard refused to retire every legacy listing, which is precisely the
    // set an agent is most likely to report as already let.
    `UPDATE properties SET listing_status = 'under_offer', updated_at = NOW()
      WHERE id = $1 AND listing_status IS DISTINCT FROM 'closed'`,
    [remotePropertyId],
  );
  return rowCount > 0;
}

/**
 * The price-carrying close, mirroring web's markListingSoldAction exactly:
 * both halves of the transaction record are written together, never one
 * without the other.
 *
 * `status = 0` retires it from public search the same way the web path does.
 */
async function markPropertySold(remotePropertyId, soldPrice, soldAt = new Date(), { source = null } = {}) {
  const { updated } = await recordSoldPrice(remotePropertyId, soldPrice, { soldAt, source });
  return updated;
}

/**
 * The listing's own agent says it is let / sold (decline reason 1 on a visit,
 * 2026-11-11): 'closed' at once, off the site (status = 0), sold_at now and
 * NO price — the owner made the price optional on 2026-11-09 (web "Faites le
 * point"); the closing-price question that follows fills it in. Only when
 * `agentId` IS the listing's agent: a reassigned agent's answer never takes
 * someone else's listing down (the caller falls back to under_offer).
 *
 * @returns {Promise<boolean>} whether the listing was closed by this call.
 */
async function closeListingFromAgent(remotePropertyId, agentId) {
  if (!isConfigured() || !remotePropertyId || !agentId) return false;
  const { rowCount } = await getPool().query(
    `UPDATE properties
        SET listing_status = 'closed', sold_at = COALESCE(sold_at, NOW()), status = 0, updated_at = NOW()
      WHERE id = $1 AND agent_id = $2 AND listing_status IS DISTINCT FROM 'closed'`,
    [remotePropertyId, agentId],
  );
  return rowCount > 0;
}

/** Where a sold_price came from — properties.price_source's CHECK constraint. */
const PRICE_SOURCES = ['WHATSAPP_AGENT_REPLY', 'ADMIN_DASHBOARD', 'DIRECT_INPUT'];

/**
 * markPropertySold, plus the two things the price-capture flow needs back:
 * the provenance is written in the same UPDATE, and the listing's asking price
 * comes back (RETURNING) so the confirmation to the agent can state the real
 * delta without a second read. The delta itself is never stored — see
 * migrations/20260913_lead_routing_and_price_capture.sql.
 *
 * @returns {Promise<{updated: boolean, listPrice: number|null}>}
 */
async function recordSoldPrice(remotePropertyId, soldPrice, { soldAt = new Date(), source = null } = {}) {
  if (!isConfigured() || !remotePropertyId) return { updated: false, listPrice: null };
  if (!Number.isFinite(soldPrice) || soldPrice <= 0) {
    throw new Error('markPropertySold requires a real positive sold_price');
  }
  if (source !== null && !PRICE_SOURCES.includes(source)) {
    throw new Error(`recordSoldPrice: unknown price source '${source}' (expected one of ${PRICE_SOURCES.join(', ')})`);
  }
  const { rows } = await getPool().query(
    `UPDATE properties
        SET listing_status = 'closed', sold_price = $1, sold_at = $2, price_source = $3,
            status = 0, updated_at = NOW()
      WHERE id = $4
      RETURNING price`,
    [soldPrice, soldAt, source, remotePropertyId],
  );
  const listPrice = rows[0]?.price != null ? Number(rows[0].price) : null;
  return { updated: rows.length > 0, listPrice };
}

/** Put a listing back on the market — "finalement c'est encore libre". */
/**
 * Back on the market.
 *
 * `AND listing_status <> 'closed'` is load-bearing and matches the guard
 * markPropertyUnderOffer has carried all along. Without it, an agent replying
 * "finalement c'est encore libre" on a listing that had already been closed
 * silently NULLed `sold_price` and `sold_at` — the achieved-vs-asking pair
 * that is the entire commercial value of web/lib/dataExport.js, and which
 * cannot be recovered from anywhere else once gone. web/'s own equivalent
 * (app/compte/agent/actions.js) already refused this; the WhatsApp path was
 * the way round it.
 *
 * Reopening a genuinely closed listing is therefore a deliberate act, done
 * from the dashboard by someone who can see the figure they are discarding —
 * not a side effect of one ambiguous WhatsApp reply.
 */
async function markPropertyAvailable(remotePropertyId) {
  if (!isConfigured() || !remotePropertyId) return false;
  const { rowCount } = await getPool().query(
    `UPDATE properties
        SET listing_status = 'active', sold_price = NULL, sold_at = NULL,
            status = 1, updated_at = NOW()
      WHERE id = $1 AND listing_status IS DISTINCT FROM 'closed'`,
    [remotePropertyId],
  );
  return rowCount > 0;
}

/**
 * The owner took it off the market without it being let or sold — the
 * availability check's "Retiré du marché". The same columns web's archive
 * action writes (`status = 0`, `archived_at`), so the dashboard shows it as
 * archived and "Remettre en ligne" works on it.
 *
 * Deliberately NOT under_offer or closed: nothing was transacted, and the
 * market export must not count a withdrawal as a let. A closed listing is
 * never touched — its transaction record stands.
 *
 * @returns {Promise<boolean>} whether a row was updated.
 */
async function archivePropertyAsWithdrawn(remotePropertyId) {
  if (!isConfigured() || !remotePropertyId) return false;
  const { rowCount } = await getPool().query(
    `UPDATE properties SET status = 0, archived_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND listing_status IS DISTINCT FROM 'closed'`,
    [remotePropertyId],
  );
  return rowCount > 0;
}

/** Where an asking-price change came from. Read by the price-history trigger. */
const PRICE_CHANGE_SOURCES = ['WHATSAPP_AGENT_REPLY', 'AGENT_DASHBOARD', 'ADMIN_DASHBOARD'];
const PRICE_CURRENCIES = ['USD', 'CDF'];

/**
 * Change a published listing's asking price in BOTH stores.
 *
 * WHY BOTH
 * A listing that came in over WhatsApp lives in this engine's SQLite
 * `listings` row as well as in Postgres, and `syncListingToPostgres` rewrites
 * `properties.price` from SQLite on every re-sync (a WhatsApp correction to a
 * published listing triggers one). A price changed in Postgres alone was
 * therefore silently put back the next time the agent corrected anything
 * else. This is the one path every asking-price change should take.
 *
 * NOT A DISTRIBUTED TRANSACTION
 * SQLite and Postgres cannot share one. The order makes the failure cases
 * recoverable: Postgres is changed inside BEGIN; SQLite is written (a local,
 * synchronous write) before COMMIT; if anything fails before the COMMIT
 * returns, Postgres rolls back and the SQLite rows get their previous values
 * back. The one window left is a COMMIT that succeeds while its reply is lost
 * — then Postgres holds the new price and SQLite the old, i.e. exactly the
 * state this function exists to prevent, so the SQLite write is NOT undone
 * when COMMIT throws after it may have landed: it is re-checked instead.
 *
 * The price is USD (the same convention as every WhatsApp price in this
 * engine), so `price_original` and `currency` are rewritten with it — the
 * same three columns web's updateListingPrice sets, so a listing first priced
 * in francs does not keep showing the old franc figure as "exact".
 *
 * `lukka.change_source` is set for the transaction so the price-history
 * trigger (migrations/20260929_market_history.sql) records where the change
 * came from; before that migration nothing reads it.
 *
 * @param {number} propertyId  properties.id
 * @param {number} price       USD, > 0
 * Web price edits reach this through `PATCH /admin/properties/:id/price`
 * (routes/admin.js), passing what the person typed as `priceOriginal` +
 * `currency` (a franc price keeps its francs; `price` is always the USD
 * figure) and, for an agent, their `agentId` — then the UPDATE only matches
 * their own listing.
 *
 * @param {{source: string, priceOriginal?: number, currency?: 'USD'|'CDF', agentId?: number|null,
 *          pool?: import('pg').Pool, sqlite?: import('better-sqlite3').Database}} options
 * @returns {Promise<{updated: boolean, previousPrice: number|null, sqliteRows: number}>}
 */
async function setListingPrice(propertyId, price, {
  source, priceOriginal = null, currency = 'USD', agentId = null, pool = null, sqlite = null,
} = {}) {
  const id = Number(propertyId);
  const amount = Number(price);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('setListingPrice requires a property id');
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('setListingPrice requires a real positive price');
  if (!PRICE_CHANGE_SOURCES.includes(source)) {
    throw new Error(`setListingPrice: unknown source '${source}' (expected one of ${PRICE_CHANGE_SOURCES.join(', ')})`);
  }
  if (!PRICE_CURRENCIES.includes(currency)) throw new Error(`setListingPrice: unknown currency '${currency}'`);
  const original = priceOriginal == null ? amount : Number(priceOriginal);
  if (!Number.isFinite(original) || original <= 0) throw new Error('setListingPrice requires a real positive original price');
  const owner = agentId == null ? null : Number(agentId);
  const pg = pool || (isConfigured() ? getPool() : null);
  if (!pg) return { updated: false, previousPrice: null, sqliteRows: 0 };
  // eslint-disable-next-line global-require
  const local = sqlite || require('./db').db;

  const client = await pg.connect();
  let sqliteBefore = [];
  let sqliteWritten = false;
  let committed = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('lukka.change_source', $1, true)", [source]);
    const { rows } = await client.query(
      `UPDATE properties p
          SET price = $1, price_original = $3, currency = $4, updated_at = NOW()
         FROM (SELECT id, price AS previous_price, price_original AS previous_original, currency AS previous_currency
                 FROM properties
                WHERE id = $2 AND ($5::bigint IS NULL OR agent_id = $5::bigint) FOR UPDATE) prev
        WHERE p.id = prev.id
        RETURNING prev.previous_price, prev.previous_original, prev.previous_currency`,
      [amount, id, original, currency, owner],
    );
    if (!rows.length) {
      await client.query('ROLLBACK');
      return { updated: false, previousPrice: null, sqliteRows: 0 };
    }

    // "Mise à jour le …" (services/agentEdits.js): the agent changed the
    // price they authored. Never for an admin's change, never for the same
    // figure saved again.
    if (source !== 'ADMIN_DASHBOARD' && authoredPriceChanged(rows[0], original, currency)) {
      await require('./agentEdits').stampAgentEditInTransaction(
        client, id, source === 'WHATSAPP_AGENT_REPLY' ? 'price_whatsapp' : 'price_dashboard',
      );
    }

    sqliteBefore = local
      .prepare('SELECT id, price, currency FROM listings WHERE remote_property_id = ?')
      .all(id);
    if (sqliteBefore.length) {
      local.prepare("UPDATE listings SET price = ?, currency = 'USD' WHERE remote_property_id = ?").run(amount, id);
      sqliteWritten = true;
    }

    await client.query('COMMIT');
    committed = true;
    const previous = rows[0].previous_price;
    return {
      updated: true,
      previousPrice: previous != null ? Number(previous) : null,
      sqliteRows: sqliteBefore.length,
    };
  } catch (err) {
    if (!committed) {
      await client.query('ROLLBACK').catch(() => {});
      if (sqliteWritten && !(await priceLanded(pg, id, amount))) {
        const restore = local.prepare('UPDATE listings SET price = ?, currency = ? WHERE id = ?');
        for (const row of sqliteBefore) restore.run(row.price, row.currency, row.id);
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Did the figure the agent typed change? Compared on the authored price
 * (price_original, else the USD price of a legacy row) and its currency, so a
 * franc listing re-saved at the same figure is not an update because the USD
 * conversion moved.
 */
function authoredPriceChanged(previous, original, currency) {
  const before = previous?.previous_original ?? previous?.previous_price;
  if (before == null) return true;
  const beforeCurrency = previous.previous_currency || 'USD';
  return Number(before) !== Number(original) || beforeCurrency !== currency;
}

/**
 * After a failed COMMIT: did the new price reach Postgres anyway? Only then is
 * the SQLite write kept, so the two stores agree whichever way it went. An
 * unreachable Postgres answers "no", which restores SQLite to its previous
 * value — the state before the call, and the safe one.
 */
async function priceLanded(pg, id, amount) {
  try {
    const { rows } = await pg.query('SELECT price FROM properties WHERE id = $1', [id]);
    return rows.length > 0 && Number(rows[0].price) === amount;
  } catch {
    return false;
  }
}

/**
 * Does the live `properties` table carry the multi-unit building columns yet?
 *
 * Cached after the first answer: the schema does not change under a running
 * process, and this would otherwise cost a catalogue query on every publish.
 * `null` means "not asked yet". A failed probe answers `false` — degrading to
 * "sync without the building id" is right, since a listing reaching the
 * storefront un-grouped is far better than one that fails to sync at all.
 */
let buildingColumnsAvailable = null;

async function hasBuildingColumns(client) {
  if (buildingColumnsAvailable !== null) return buildingColumnsAvailable;
  try {
    const { rows } = await client.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'properties' AND column_name = 'parent_building_id' LIMIT 1`,
    );
    buildingColumnsAvailable = rows.length > 0;
    if (!buildingColumnsAvailable) {
      console.warn(
        '[postgres] properties.parent_building_id is missing — multi-unit listings will sync '
          + 'ungrouped until scripts/migrate-building-columns.js has been run',
      );
    }
  } catch (err) {
    console.warn(`[postgres] could not probe for building columns: ${err.message}`);
    buildingColumnsAvailable = false;
  }
  return buildingColumnsAvailable;
}

/** Test seam — lets the suite drive both sides of the probe. */
function __resetBuildingColumnCache() {
  buildingColumnsAvailable = null;
}

/**
 * @param {object} row  the engine listing (services/db.js parseRow shape)
 * @param {object} [options]
 * @param {(propertyId: number) => void} [options.onCommitted]  called as soon as
 *   the property row is committed, before the slow part (embedding, geocoding,
 *   photo upload). publishListing stores the id there, so a restart during the
 *   upload leaves a row the retry UPDATEs instead of inserting it a second time
 *   (2026-11-25: #1442–1445 lost every photo to a restart 5 s after publish).
 * @param {object} [options.report]  filled with `photosExpected` and
 *   `photosUploaded`, so the caller can tell a finished sync from one whose
 *   photos never reached the site.
 */
async function syncListingToPostgres(row, options = {}) {
  if (!isConfigured()) {
    console.log('[postgres] DB_HOST/DB_USER/DB_PASSWORD/DB_NAME not fully set — skipping sync');
    return null;
  }
  if (!row) {
    throw new Error('syncListingToPostgres requires a listing row');
  }

  row = normaliseRowLocation(row);
  // Before a connection is taken: a model call must never hold a pooled
  // client. Never throws; null text = the summary is published.
  row = await require('./listingDescription').ensurePublicDescription(row, {
    kindLabel: PROPERTY_TYPE_LABELS_FR[row.property_type] || null,
  });

  const client = await getPool().connect();
  try {
    const { categories, location } = await loadTaxonomy(client);
    const category = resolveCategory(row.property_type, categories, row.parcelle_subtype);
    const agentId = await resolveAgentId(client, row.wa_id);
    const hasPhotos = Array.isArray(row.photos) && row.photos.length > 0;

    await client.query('BEGIN');

    let propertyId = row.remote_property_id;
    const wasInsert = !propertyId;

    const propertyValues = buildPropertyValues(row, { category, location: resolveRowLocation(row, location), agentId });

    // Multi-unit grouping, added only when the column actually exists.
    //
    // The sync builds its column list from this object's keys, so naming a
    // column Postgres does not have turns every publish into a "column does
    // not exist" error — exactly the trap price_period/deposit_months
    // documented above. Probing instead means this code is safe to deploy
    // BEFORE scripts/migrate-building-columns.js is run, and starts carrying
    // the building id by itself once it has been.
    if (row.parent_building_id && (await hasBuildingColumns(client))) {
      propertyValues.parent_building_id = row.parent_building_id;
    }

    if (propertyId) {
      // What market state is this row actually in? A re-sync must not put a
      // sold or under-offer listing back on the public site — see
      // updatablePropertyValues(). Read inside the transaction, so it cannot
      // race a close happening concurrently.
      //
      // The same read carries what the listing was geocoded FROM (quartier,
      // commune tag, landmark reference), so a correction that moves it can
      // drop the old pin below.
      const { rows: statusRows } = await client.query(
        `SELECT p.listing_status, p.quartier, p.reference, p.deleted_at,
           (SELECT ac.name FROM property_amenities pa
              JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
             WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)
             LIMIT 1) AS commune
         FROM properties p WHERE p.id = $1`,
        [propertyId],
      );
      const currentListingStatus = statusRows[0]?.listing_status ?? null;

      // Never re-assert moderation-owned fields on an existing row — see
      // updatablePropertyValues() for exactly which are dropped and why.
      const updateValues = updatablePropertyValues(propertyValues, currentListingStatus, { deleted: Boolean(statusRows[0]?.deleted_at) });
      const updateKeys = Object.keys(updateValues);
      const setClause = updateKeys.map((key, i) => `${key} = $${i + 1}`).join(', ');
      await client.query(
        `UPDATE properties SET ${setClause}, updated_at = NOW() WHERE id = $${updateKeys.length + 1}`,
        [...Object.values(updateValues), propertyId],
      );

      // A correction that moves the listing (another quartier, commune or
      // landmark) must not keep its old pin: the map filters on these columns,
      // so a stale coordinate shows the listing in the wrong place. Cleared
      // here, re-geocoded after COMMIT. A correction that only fixes the price
      // keeps the coordinate — including one an admin set by hand.
      if (locationInputsChanged(statusRows[0], row)) {
        await client.query('UPDATE properties SET latitude = NULL, longitude = NULL WHERE id = $1', [propertyId]);
      }
    } else {
      const keys = Object.keys(propertyValues);
      const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
      const { rows } = await client.query(
        `INSERT INTO properties (${keys.join(', ')}, created_at, updated_at)
         VALUES (${placeholders}, NOW(), NOW())
         RETURNING id`,
        Object.values(propertyValues),
      );
      propertyId = rows[0].id;

      // Kinshasa utility tags, on INSERT ONLY: once published, the agent's
      // editor owns them, and a re-sync after a WhatsApp correction must not
      // undo a change made there. In a SAVEPOINT so a database without the
      // column (migration not run) still publishes the listing.
      const utilities = normaliseUtilities(row.utilities);
      if (utilities.length) {
        await client.query('SAVEPOINT lukka_utilities');
        try {
          await client.query('UPDATE properties SET utilities = $1::text[] WHERE id = $2', [utilities, propertyId]);
          await client.query('RELEASE SAVEPOINT lukka_utilities');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT lukka_utilities');
          if (err?.code !== '42703') throw err;
          console.warn(`[postgres] properties.utilities missing — tags for #${propertyId} not synced (run migrations/20260929_listing_utilities.sql)`);
        }
      }

      // Commercial-space specs (services/commercial.js), same posture as the
      // utility tags: INSERT only (the agent's editor owns them once the
      // listing is published), and in a SAVEPOINT so a database without the
      // columns still publishes. Nothing is written for a residential
      // listing, so those never touch the columns at all.
      const specs = normaliseCommercialSpecs(row, row.property_type ?? null);
      const stated = Object.entries(specs).filter(([, value]) => value !== null);
      if (stated.length) {
        await client.query('SAVEPOINT lukka_commercial');
        try {
          await client.query(
            `UPDATE properties SET ${stated.map(([field], i) => `${field} = $${i + 1}`).join(', ')} WHERE id = $${stated.length + 1}`,
            [...stated.map(([, value]) => value), propertyId],
          );
          await client.query('RELEASE SAVEPOINT lukka_commercial');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT lukka_commercial');
          if (err?.code !== '42703') throw err;
          console.warn(`[postgres] commercial columns missing — specs for #${propertyId} not synced (run migrations/20261019_commercial_spaces.sql)`);
        }
      }

      // Practical details (services/listingDetails.js), same posture: INSERT
      // only, only what was stated, in a SAVEPOINT tolerant of the columns'
      // absence (before migrations/20261022_listing_details.sql).
      const details = normaliseListingDetails(row, {
        propertyType: row.property_type ?? null,
        parcelleSubtype: row.parcelle_subtype ?? null,
        transactionType: row.transaction_type ?? null,
      });
      const statedDetails = Object.entries(details).filter(([, value]) => value !== null);
      if (statedDetails.length) {
        await client.query('SAVEPOINT lukka_details');
        try {
          await client.query(
            `UPDATE properties SET ${statedDetails.map(([field], i) => `${field} = $${i + 1}`).join(', ')} WHERE id = $${statedDetails.length + 1}`,
            [...statedDetails.map(([, value]) => value), propertyId],
          );
          await client.query('RELEASE SAVEPOINT lukka_details');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT lukka_details');
          if (err?.code !== '42703') throw err;
          console.warn(`[postgres] detail columns missing — details for #${propertyId} not synced (run migrations/20261022_listing_details.sql)`);
        }
      }

      // Fiche pratique (services/practicalFacts.js): asked after "OK", so an
      // answer usually arrives after this INSERT and is mirrored by
      // updatePracticalFacts. A tap that beat the sync is in SQLite only —
      // read the row fresh so it is carried here.
      // eslint-disable-next-line global-require
      const fresh = (row.id && require('./db').getListing(row.id)) || row;
      const facts = practicalFactsValues(fresh);
      if (facts) {
        await client.query('SAVEPOINT lukka_fiche');
        try {
          await client.query(PRACTICAL_FACTS_SQL, [...facts, propertyId]);
          await client.query('RELEASE SAVEPOINT lukka_fiche');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT lukka_fiche');
          if (err?.code !== '42703') throw err;
          console.warn(`[postgres] fiche pratique columns missing — answers for #${propertyId} not synced (run migrations/20261112_listing_practical_facts.sql)`);
        }
      }
    }

    const title = buildTitle(row);
    const address = buildAddress(row);
    const description = buildDescription(row);
    const slug = `${slugify(title)}-${propertyId}`;

    const { rows: existingContent } = await client.query(
      'SELECT id FROM property_contents WHERE property_id = $1 AND language_id = $2',
      [propertyId, CONTENT_LANGUAGE_ID],
    );
    if (existingContent.length) {
      await client.query(
        `UPDATE property_contents SET title = $1, slug = $2, address = $3, description = $4, updated_at = NOW()
         WHERE id = $5`,
        [title, slug, address, description, existingContent[0].id],
      );
    } else {
      await client.query(
        `INSERT INTO property_contents
           (property_id, language_id, title, slug, address, description, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())`,
        [propertyId, CONTENT_LANGUAGE_ID, title, slug, address, description],
      );
    }

    // Tag the commune via the site's repurposed-amenity convention (see
    // COMMUNE_AMENITY_IDS above; every city's ids in location_communes).
    // Clear any prior commune tag first so correcting a listing's commune
    // doesn't leave the old one also checked — scoped to the commune ids,
    // never touching a real amenity (piscine, forage, ...) the agent's
    // listing separately carries.
    const communeAmenityId = location.communeAmenityIds.get(row.commune);
    await client.query(
      'DELETE FROM property_amenities WHERE property_id = $1 AND amenity_id = ANY($2::bigint[])',
      [propertyId, [...location.communeAmenityIds.values()]],
    );
    if (communeAmenityId) {
      await client.query(
        'INSERT INTO property_amenities (property_id, amenity_id, created_at, updated_at) VALUES ($1, $2, NOW(), NOW())',
        [propertyId, communeAmenityId],
      );
    }

    await client.query('COMMIT');

    if (typeof options.onCommitted === 'function') {
      try {
        options.onCommitted(propertyId);
      } catch (err) {
        console.error(`[postgres] onCommitted failed for listing #${row.id}: ${err.message}`);
      }
    }

    // Semantic-search groundwork (services/embeddings.js) — best-effort and
    // deliberately isolated from the transaction above, same posture as the
    // photo upload just below: an OpenAI-side failure here must never risk
    // or roll back an otherwise-successful property sync (that's exactly
    // the historical price_period/deposit_months bug class — a write that
    // silently never happened because it shared a fate with something
    // unrelated). Embedding stays NULL on failure and gets picked up by
    // scripts/backfill-embeddings.js's next sweep (`WHERE embedding IS
    // NULL`); the real property_id is already committed and returned either
    // way. Required lazily (not at module top) to avoid a require() cycle —
    // services/embeddings.js itself imports buildTitle/buildAddress/
    // buildDescription from this module.
    try {
      const { buildEmbeddingInput, generateEmbedding } = require('./embeddings');
      const pgvector = require('pgvector');
      const embedding = await generateEmbedding(buildEmbeddingInput(row));
      await client.query('UPDATE properties SET embedding = $1::vector WHERE id = $2', [
        pgvector.toSql(embedding),
        propertyId,
      ]);
    } catch (err) {
      console.error(`[embeddings] generation failed for property #${propertyId}: ${err.message}`);
    }

    // Coordinates for the web map's bounding-box reads (services/geocoding.js).
    // Same posture as the embedding above: after COMMIT, best-effort, never
    // able to fail or roll back the sync. Only fills blank columns, so an
    // admin-set pin survives every re-sync; a listing that does not resolve
    // at place precision stays blank and the map uses its commune centroid.
    try {
      const geo = await storeListingCoordinates(client, propertyId, row);
      if (geo.status === 'geocoded') {
        console.log(`[geocoding] property #${propertyId} -> (${geo.lat}, ${geo.lng}) via "${geo.query}"`);
      } else if (geo.status === 'unresolved') {
        console.log(`[geocoding] property #${propertyId}: no place-level match — the map will use its commune centroid`);
      }
    } catch (err) {
      console.error(`[geocoding] failed for property #${propertyId}: ${err.message}`);
    }

    // Photo upload is network I/O against a different service — deliberately
    // outside the DB transaction above, and best-effort: a Storage hiccup
    // must not undo an otherwise-successful property sync.
    let uploadedUrls = [];
    // First publish of a WhatsApp listing: the vision model may pick a better
    // cover (services/coverPhotoAi.js, OFF unless COVER_AI_PICK=on). The order
    // is saved on the SQLite row, so later syncs keep it and an agent's own
    // reordering is never overruled.
    if (hasPhotos && wasInsert && row.photos.length > 1) {
      const ordered = await coverFirst(row.photos, { resolveLocalPath });
      if (ordered !== row.photos && ordered[0] !== row.photos[0]) {
        row.photos = ordered;
        try {
          if (row.id) require('./db').db.prepare('UPDATE listings SET photos = ? WHERE id = ?').run(JSON.stringify(ordered), row.id);
        } catch (err) {
          console.warn(`[cover] listing #${row.id}: order not saved locally: ${err.message}`);
        }
      }
    }
    if (hasPhotos) {
      uploadedUrls = await uploadListingPhotos(row.photos, propertyId).catch((err) => {
        console.warn(`[postgres] photo upload failed for listing #${row.id}: ${err.message}`);
        return [];
      });
    }

    if (options.report) {
      options.report.photosExpected = hasPhotos ? row.photos.length : 0;
      options.report.photosUploaded = uploadedUrls.length;
    }

    if (uploadedUrls.length) {
      await client.query('UPDATE properties SET featured_image = $1, updated_at = NOW() WHERE id = $2', [
        uploadedUrls[0],
        propertyId,
      ]);
      await client.query('DELETE FROM property_slider_images WHERE property_id = $1', [propertyId]);
      for (const url of uploadedUrls) {
        await client.query(
          'INSERT INTO property_slider_images (property_id, image, created_at, updated_at) VALUES ($1, $2, NOW(), NOW())',
          [propertyId, url],
        );
      }
    }

    // Videos (services/listingMedia.js): `properties.videos` jsonb,
    // [{url, poster}], written only when this listing has videos — never
    // cleared from here. With no photo, the first cover frame is the card
    // image, so a video-only listing is not shown as "no image". Before
    // migrations/20261021_listing_videos.sql the UPDATE fails with 42703;
    // logged, and the rest of the sync stands.
    let uploadedVideos = [];
    if (Array.isArray(row.videos) && row.videos.length) {
      uploadedVideos = await uploadListingVideos(row.videos, propertyId).catch((err) => {
        console.warn(`[postgres] video upload failed for listing #${row.id}: ${err.message}`);
        return [];
      });
      if (uploadedVideos.length) {
        try {
          await client.query('UPDATE properties SET videos = $1::jsonb, updated_at = NOW() WHERE id = $2', [
            JSON.stringify(uploadedVideos),
            propertyId,
          ]);
        } catch (err) {
          console.warn(`[postgres] properties.videos not written for #${propertyId} (${err.code || err.message}) — run migrations/20261021_listing_videos.sql`);
        }
        const cover = uploadedVideos.find((video) => video.poster)?.poster;
        if (!uploadedUrls.length && cover) {
          await client.query('UPDATE properties SET featured_image = $1, updated_at = NOW() WHERE id = $2', [cover, propertyId]);
        }
      }
    }

    console.log(
      `[postgres] listing #${row.id} -> properties#${propertyId} (${wasInsert ? 'inserted' : 'updated'}), ` +
        `vendor_id=0, approve_status=pending, category=${category.id}, ` +
        `commune=${communeAmenityId ? `amenity#${communeAmenityId}` : 'unmatched'}, ` +
        `photos=${uploadedUrls.length}${hasPhotos && !uploadedUrls.length ? ' (upload failed or unconfigured — using noimage.jpg placeholder)' : ''}` +
        (uploadedVideos.length ? `, videos=${uploadedVideos.length}` : ''),
    );

    return propertyId;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Fiche pratique answers onto a property (services/practicalFacts.js). Never
 * clears a value (COALESCE): a column stays as it is until the agent answers
 * it. The utility codes and generator / solar ticks the answers imply are
 * ADDED to whatever the row already holds.
 */
const PRACTICAL_FACTS_SQL = `
  UPDATE properties SET
    power_supply = COALESCE($1, power_supply),
    water_supply = COALESCE($2, water_supply),
    rainy_access = COALESCE($3, rainy_access),
    visit_fee = COALESCE($4, visit_fee),
    practical_answered_at = COALESCE($5::timestamptz, practical_answered_at),
    utilities = ARRAY(SELECT DISTINCT code FROM unnest(COALESCE(utilities, '{}'::text[]) || $6::text[]) AS code ORDER BY code),
    has_generator = CASE WHEN $7::boolean THEN TRUE ELSE has_generator END,
    has_solar = CASE WHEN $8::boolean THEN TRUE ELSE has_solar END
  WHERE id = $9`;

/** The SQL parameters (without the id) for a row's answers, or null when it has none. */
function practicalFactsValues(row) {
  // eslint-disable-next-line global-require
  const practical = require('./practicalFacts');
  const facts = practical.factsOf(row);
  const answered = Object.entries(facts).filter(([, value]) => value !== null);
  if (!answered.length) return null;
  const tags = new Set();
  let generator = false;
  let solar = false;
  for (const [field, value] of answered) {
    const implied = practical.impliedFacts(field, field === 'visit_fee' ? (value ? 'oui' : 'non') : value);
    implied.utilities.forEach((code) => tags.add(code));
    if (implied.has_generator) generator = true;
    if (implied.has_solar) solar = true;
  }
  return [
    facts.power_supply,
    facts.water_supply,
    facts.rainy_access,
    facts.visit_fee,
    row.practical_answered_at || null,
    normaliseUtilities([...tags]),
    generator,
    solar,
  ];
}

/**
 * Mirror a listing's fiche pratique onto its property. Logs and returns false
 * before the migration (42703); other errors throw to the caller.
 */
async function updatePracticalFacts(propertyId, row) {
  if (!isConfigured() || !propertyId) return false;
  const values = practicalFactsValues(row);
  if (!values) return false;
  try {
    await getPool().query(PRACTICAL_FACTS_SQL, [...values, propertyId]);
    return true;
  } catch (err) {
    if (err?.code === '42703') {
      console.warn(`[postgres] fiche pratique columns missing — answers for #${propertyId} not synced (run migrations/20261112_listing_practical_facts.sql)`);
      return false;
    }
    throw err;
  }
}

module.exports = {
  updatePracticalFacts,
  practicalFactsValues,
  PRACTICAL_FACTS_SQL,
  markPropertyUnderOffer,
  closeListingFromAgent,
  archivePropertyAsWithdrawn,
  setListingPrice,
  authoredPriceChanged,
  PRICE_CHANGE_SOURCES,
  markPropertySold,
  recordSoldPrice,
  PRICE_SOURCES,
  markPropertyAvailable,
  syncListingToPostgres,
  isConfigured,
  // Shared by services/agentRanking.js, which reads `agents` for the
  // automated lead matcher. One pool per process, not a second connection
  // pool for the same database.
  getPool,
  // Exposed for tests / inspection.
  resolveCategory,
  buildTitle,
  buildAddress,
  buildDescription,
  PROPERTY_TYPE_LABELS_FR,
  slugify,
  capitalise,
  buildPropertyValues,
  updatablePropertyValues,
  resolveAgentId,
  linkListingsToAgent,
  CATEGORY_FALLBACK_FR,
  COMMUNE_AMENITY_IDS,
  normaliseRowLocation,
  NO_PHOTO_URL,
};
