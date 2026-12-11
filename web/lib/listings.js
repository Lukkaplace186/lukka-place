import 'server-only';
import { getPool } from './db';
import { COMMUNE_CENTROIDS } from './geocoding';
import { landmarkPoint, NEAR_DEFAULT_RADIUS } from './landmarks';
import { KINSHASA_PROVINCE_ENVELOPE, boundsContain, distanceKm, resolveMarkerPosition } from './mapViewport';
import { pointInZone } from './mapZone';
import { DEFAULT_CITY, cityEnvelope, searchCityOf } from './cities';
import { AMENITY_GROUPS, AMENITY_KEYWORDS, DEPOSIT_RANGE_OPTIONS } from './constants';
import { keywordTokens } from './searchKeywords';
import { UTILITY_FILTERS } from './utilityTags';
import { COMMERCIAL_FILTER_VALUE } from './commercialSpaces';
import { bedroomBounds } from './bedroomRange';
import { VIDEOS_SQL } from './listingVideos';
import { longTermSql, normaliseLeaseTerm, shortTermSql } from './leaseTerm';
import { DETAILS_SQL, PLOT_M2_SQL, plotBounds } from './listingDetails';
import { PRACTICAL_SQL } from './practicalFacts';
import { AGENCY_CAP_MAX_ROWS, NEW_AGENCY_DAYS, capPerAgency } from './agencyCap';
import { SIMILAR_CANDIDATE_POOL, SIMILAR_PRICE_HIGH, SIMILAR_PRICE_LOW, pickDiverseSimilar } from './similarSearch';
import { CONFIRM_AFTER_DAYS, badgeConfirmationDate, formatConfirmationDate } from './listingAvailability';
import { quietCommonFreshness } from './listingView';
import { RENT_BUDGETS, monthlyRentSql } from './rentBudget';

/**
 * Every read against `properties` filters on this — no exceptions. There is
 * no Row Level Security on this table (see CLAUDE.md); this query-time
 * filter is the only thing keeping pending/unapproved listings private.
 * Confirmed against live production data, not assumed: `status` and
 * `approve_status` are both integers — `status = 'approved'` would be a
 * Postgres type error, not an empty result.
 */
const APPROVED_FILTER = 'p.status = 1 AND p.approve_status = 1';

/** location = data content slot; 26 = category content slot — both fixed by
 *  lukka-place-engine/services/postgres.js's existing write-side convention. */
const CONTENT_LANGUAGE_ID = 20;
const CATEGORY_LANGUAGE_ID = 26;

/**
 * Commune is not a column — it's tagged via `property_amenities` onto one of
 * amenity ids 21-44 (see services/postgres.js's COMMUNE_AMENITY_IDS in the
 * engine repo). This subquery resolves that tag back to a name for display;
 * WHERE-clause filtering by commune uses the equivalent EXISTS form below.
 */
export const COMMUNE_SUBQUERY = `(
  SELECT ac.name FROM property_amenities pa
  JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
  WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)
  LIMIT 1
) AS commune`;

/**
 * Full photo set (featured_image is separate — this is the slider/gallery
 * table). Included on every read now, not just getListingById: the
 * Rightmove-style card design shows an inline mini-carousel on each card in
 * the feed, not just on the detail page.
 */
const GALLERY_SUBQUERY = `(
  SELECT COALESCE(array_agg(psi.image ORDER BY psi.id), ARRAY[]::text[])
  FROM property_slider_images psi
  WHERE psi.property_id = p.id
) AS gallery`;

// price_period/deposit_months: the ALTER TABLE this used to wait on
// (`price_period text, deposit_months integer`) has now run on live
// Supabase — confirmed directly against information_schema.columns, not
// assumed. services/postgres.js (engine repo) was already writing both
// fields on every sync; until this migration ran, every one of those
// writes was silently failing (syncListingToPostgres is fire-and-forget
// and swallows its own errors), so no listing has actually reached the
// public site with real deposit/period data yet — this is what turns that
// on. web/components/{ListingCard,ListingCardVertical,PropertyMetrics}.js
// already render a "Garantie N mois" badge whenever `deposit_months` is
// present; it was real code with nothing behind it until now.
// Agent contact: properties.agent_id (FK, NULL on every row today — see
// services/postgres.js's resolveAgentId in the engine repo, which only
// starts resolving real matches once real agent accounts with real phone
// numbers exist) LEFT JOINs to `agents`, never an inner join — a listing
// with no agent attached must still return, with these columns NULL, not
// disappear from the feed. `agents.image`/`agents.phone` are whatever the
// Laravel admin form eventually lets a team member enter — no known
// URL-prefixing convention for `image` was verified, so it's selected as-is
// and the UI (AgencyLogo.js) falls back to text on a load failure rather
// than assuming a base path that might be wrong. `a.id AS agent_id` is the
// real FK target itself — selected so the detail page can link to
// /agents/[id] (app/(portfolio)/agents/[id]/page.js) when a listing
// actually has one attached, rather than guessing at an id.
// Dual-column currency: p.price above stays the canonical USD figure that
// every filter (WHERE price >= / <=), ORDER BY price and MAX(price) in this
// module compare against. p.currency + p.price_original carry what the agent
// actually authored, so <Price> can render an FC-authored listing verbatim
// instead of round-tripping it through a rate that moves.
//
// p.latitude/p.longitude are real columns, and the km-radius filter below
// already reads them — but they were missing from this SELECT, so
// lib/geocoding.js's resolveListingLocation never saw a stored position and
// its `source: 'existing'` branch was dead for every listing on the site.
// Every map view re-geocoded client-side against a billable Google API, once
// per session, while the rows that do carry coordinates went unused. Two
// sources of truth for one location, disagreeing by construction; this is
// the half that was missing.
//
// (Kept as a JS comment, not an inline SQL one: this is a template literal,
// and a backtick inside it — as in a quoted column name — silently ends the
// string. That broke the build once.)

// `agency_name` is the agent's real NAME, not whatever happens to sit in
// `agents.username`. That distinction is not cosmetic: every account created
// through the WhatsApp onboarding flow or this app's own phone+password
// signup gets `username` = its own phone digits (services/agentOnboarding.js
// in the engine repo, and lib/agents.js's createAgent here), and the real
// name is written to `agent_infos.first_name`/`last_name` instead. Selecting
// `a.username` therefore printed a raw 11-digit phone number where the
// agency name belongs on every listing card and on the detail page's
// EnquiryCard — confirmed live: 8 of the 9 agents holding approved listings
// have a phone-digit username and a real first/last name beside it (agent
// #39 = "33766517388" / "NSUMBU Marie", the case this was caught on), while
// /agents/[id] showed the correct name all along because it reads through
// lib/agents.js's agent_infos join.
//
// Resolution order matches what the public /agents/[id] hero prints
// (agentDisplayName in lib/agencies.js), so a card and the profile it links
// to can never disagree: person name, then the agency's own trading name,
// then a username that is actually a name. A phone-shaped username resolves
// to NULL rather than to itself — the phone already has its own column
// (`agent_phone`, used for the tel: link), and repeating it here as a label
// is exactly the bug. 7..15 digits is E.164's real range, the same one
// lib/phone.js and the engine's routes/admin.js validate against; written as
// `[+]?` rather than `\+?` because this is a JS template literal, where a
// lone backslash-plus is silently eaten before Postgres ever sees it.
//
// NULL here is a real answer, not a gap to paper over: PropertyCard renders
// the agency slot only when this or `agency_logo_url` is non-null, and
// AgencyLogo/EnquiryCard fall back to Lukka Place's own mark, which is the
// honest signal for a listing the platform handles directly.
// Agency / trade name first (agents.agency_name — the signup form's "Nom de
// l'agence" and the WhatsApp onboarding's agency), then the person, then a
// username that is not just a phone number. Before 2026-09-21 the person came
// first; agency_name was empty on every account, so nothing public changed.
export const AGENCY_NAME_EXPR = `
  COALESCE(
    NULLIF(TRIM(a.agency_name), ''),
    NULLIF(TRIM(CONCAT_WS(' ', ai.first_name, ai.last_name)), ''),
    NULLIF(TRIM(CASE WHEN a.username ~ '^[+]?[0-9]{7,15}$' THEN NULL ELSE a.username END), '')
  ) AS agency_name`;

// LATERAL + LIMIT 1, not a plain LEFT JOIN — `agent_infos` is a per-language
// content table (one row per language_id) and agent #28 really does hold two
// of them, so a plain join fans one listing out into two identical rows.
// lib/agents.js hit exactly that and documents it; the feed would have paid
// for it far more visibly, with duplicate cards and an off-by-N page count.
export const AGENT_INFOS_JOIN = `
  LEFT JOIN LATERAL (
    SELECT first_name, last_name FROM agent_infos
    WHERE agent_id = a.id
    ORDER BY (language_id = ${CONTENT_LANGUAGE_ID}) DESC, language_id
    LIMIT 1
  ) ai ON true`;

// MULTI-UNIT BUILDINGS — parent_building_id and building_name are live.
//
// The engine stamps every unit of one building with a shared
// parent_building_id (services/db.js expandAndPublishListing), and the map
// groups on it (lib/buildingGroups.js, components/PropertyMap.js) so four
// flats at one address draw one building pin instead of four markers stacked
// on the same coordinate. Both columns were added by
// scripts/migrate-building-columns.js, run against production 2026-09-11.
//
// A listing with a NULL parent_building_id — every listing published before
// multi-unit intake existed, and every ordinary single-unit listing — groups
// as itself, exactly as before.
/**
 * The public address, with filler an extraction or a form left behind read as
 * no address. Listing #239's address was the literal "N/A", and the detail
 * page printed it as the place under the price. The admin moderation read
 * keeps the raw value so a moderator still sees what was stored.
 */
export const PUBLIC_ADDRESS_EXPR = `(CASE WHEN btrim(pc.address) ~* '^(n/?a|na|null|undefined|none|aucune?|-+|[.]+|non (precise|précisée?|renseignée?))?$' THEN NULL ELSE pc.address END)`;

/**
 * When a listing became public: the later of creation and the moderation
 * decision (same rule as getRecentListingIds below — a listing approved two
 * days after it was written is new to every visitor on the day it went up).
 */
const PUBLISHED_AT_EXPR = `GREATEST(p.created_at, COALESCE(p.moderated_at, p.created_at))`;

/** Days a listing carries the "Nouveau" badge after it went public. */
export const FRESH_LISTING_DAYS = 3;

/**
 * "À jour" (web/CLAUDE.md, "Incentives for keeping listings up to date"):
 * the listing's own agent confirmed it within CONFIRM_AFTER_DAYS, or — never
 * confirmed — it went public within that window, so a brand-new listing is up
 * to date. Plain columns, never to_jsonb(p) (web/CLAUDE.md, "Listing queries read columns, not to_jsonb(p)"):
 * the whole-row read serialised the embedding vector on every row. A row with no created_at at all is NULL here: callers treat NULL as
 * stale. The same rule is in the engine's services/agentRanking.js
 * (UP_TO_DATE_SQL) for lead routing — change one, change the other.
 */
export const UP_TO_DATE_SQL = `(COALESCE(p.availability_confirmed_at, ${PUBLISHED_AT_EXPR}) >= NOW() - interval '${CONFIRM_AFTER_DAYS} days')`;
/** Days a real price reduction stays flagged on the card. */
export const PRICE_DROP_DAYS = 14;

/**
 * The asking price before the listing's most recent price change — only when
 * that change was a REDUCTION, made in the last PRICE_DROP_DAYS, after the
 * listing went public, with the same currency, purpose and period, and the
 * row still carries the reduced price. NULL otherwise.
 *
 * Read from property_price_history (migrations/20260929_market_history.sql),
 * which a trigger writes on every price change from every writer, so this is
 * a recorded fact, never an inference. A change made before publication is a
 * draft being corrected, not a reduction any visitor saw, hence the
 * published_at bound. Computed in SQL with the database clock so the server
 * HTML and the hydrated page always agree (see LISTING_TIME_ZONE).
 */
// The listing's most recent price change and the price before it (one row,
// or none). Shared by the card badge below and by PRICE_DROP_LATERAL, which
// also needs the change's date.
const LAST_PRICE_CHANGE_SQL = `
      SELECT h.price, h.currency, h.purpose, h.price_period, h.changed_at,
             prev.price AS prev_price, prev.currency AS prev_currency,
             prev.purpose AS prev_purpose, prev.price_period AS prev_period
        FROM property_price_history h
        CROSS JOIN LATERAL (
          SELECT h2.price, h2.currency, h2.purpose, h2.price_period
            FROM property_price_history h2
           WHERE h2.property_id = h.property_id
             AND (h2.changed_at, h2.id) < (h.changed_at, h.id)
           ORDER BY h2.changed_at DESC, h2.id DESC
           LIMIT 1
        ) prev
       WHERE h.property_id = p.id
         AND h.changed_at >= NOW() - interval '${PRICE_DROP_DAYS} days'
         AND h.changed_at > ${PUBLISHED_AT_EXPR}
       ORDER BY h.changed_at DESC, h.id DESC
       LIMIT 1`;

// That change counts as a cut: lower, same currency / purpose / period, and
// the row still carries the reduced price.
const IS_PRICE_CUT_SQL = `x.prev_price > x.price AND x.price = p.price
               AND x.prev_currency IS NOT DISTINCT FROM x.currency
               AND x.prev_purpose IS NOT DISTINCT FROM x.purpose
               AND x.prev_period IS NOT DISTINCT FROM x.price_period`;

const PRICE_DROP_FROM_EXPR = `(
  SELECT CASE WHEN ${IS_PRICE_CUT_SQL} THEN x.prev_price END
    FROM (${LAST_PRICE_CHANGE_SQL}) x
)`;

/**
 * Same rule as PRICE_DROP_FROM_EXPR as a join for a query on `properties p`:
 * `pd.price_drop_from` and `pd.price_drop_at` (when the cut was recorded),
 * NULL when there is no current cut. Used by lib/favoritePriceDrops.js.
 */
export const PRICE_DROP_LATERAL = `LEFT JOIN LATERAL (
  SELECT x.prev_price AS price_drop_from, x.changed_at AS price_drop_at
    FROM (${LAST_PRICE_CHANGE_SQL}) x
   WHERE ${IS_PRICE_CUT_SQL}
) pd ON true`;

/**
 * The card's "Confirmée le 9 nov." (components/PropertyCard.js), decided on
 * the server with the detail badge's own rule (badgeConfirmationDate: a real
 * stamp no older than BADGE_MAX_AGE_DAYS) and only for an active listing
 * (NULL listing_status is a legacy active row) — "disponible" on an
 * under-offer or let/sold card would contradict its status badge.
 *
 * Both locales are formatted here because PropertyCard is a client component
 * and lib/listingAvailability.js is server-only; the strings travel as props,
 * so server HTML and hydration always agree. null = no badge.
 *
 * @returns {{fr: string, en: string}|null}
 */
export function availabilityBadge(row, now = new Date()) {
  if (!row) return null;
  if (row.listing_status != null && row.listing_status !== 'active') return null;
  const date = badgeConfirmationDate(row.availability_confirmed_at, now);
  if (!date) return null;
  return { fr: formatConfirmationDate(date, 'fr'), en: formatConfirmationDate(date, 'en') };
}

function withAvailabilityBadges(rows) {
  const now = new Date();
  // "Nouveau" only where it stands out in this list (lib/listingView.js).
  return quietCommonFreshness((rows || []).map((row) => ({ ...row, availability_badge: availabilityBadge(row, now) })));
}

const SELECT_FIELDS = `
  p.id, p.price, p.purpose, p.beds, p.bath, p.area, p.quartier,
  -- Card badges "Nouveau" and "Prix en baisse" (components/ListingBadges.js).
  -- Both decided here, on the database clock, never with Date.now() in a
  -- component, so a listing crossing the boundary cannot hydrate differently.
  (${PUBLISHED_AT_EXPR} >= NOW() - interval '${FRESH_LISTING_DAYS} days') AS is_fresh,
  ${PRICE_DROP_FROM_EXPR} AS price_drop_from,
  p.currency, p.price_original,
  p.parcelle_subtype, p.units_count, p.reference, p.featured_image,
  p.created_at, p.price_period, p.deposit_months, p.advance_months, p.commission_months, p.listing_status,
  -- The agent's last "still available" (lib/listingAvailability.js): the
  -- detail page's badge and the cards' "Confirmée le …" (availabilityBadge
  -- below). Kept as text (to_jsonb of the one column), as it always was.
  (to_jsonb(p.availability_confirmed_at) #>> '{}') AS availability_confirmed_at,
  p.parent_building_id, p.building_name,
  p.latitude, p.longitude,
  -- The listing's city (lib/cities.js): its commune normally says; this
  -- covers one with no commune (a city with no communes on file).
  (SELECT pcc.name FROM property_city_contents pcc WHERE pcc.city_id = p.city_id ORDER BY pcc.language_id DESC LIMIT 1) AS city_name,
  -- Listing-level verification: "Verified by Lukka", stamped per listing by a
  -- human from /admin/listings/[id]. A timestamp rather than a boolean so the
  -- badge can answer *when*, and NULL on almost every row — the designed
  -- state, not a gap. Distinct from approve_status (moderation: fit to
  -- publish) and from agents.phone_verified_at (a fact about a person, not
  -- about a property).
  p.verified_at,
  -- text[]; arrives as a real JS array through node-pg, or NULL for a row
  -- that predates scripts/migrate-listing-features.js (engine repo) and had
  -- nothing extractable to backfill. lib/descriptionParser.js treats both
  -- NULL and an empty array as "no column value" and falls back to the
  -- keyword pass, so neither case needs special-casing here.
  p.features,
  pc.title, pc.slug, ${PUBLIC_ADDRESS_EXPR} AS address,
  catc.name AS category_name, p.category_id,
  -- Commercial-space specs (lib/commercialSpaces.js) as one jsonb, read
  -- from the plain columns; cat.type says whether the category is commercial at all.
  jsonb_build_object(
     'office_count', p.office_count, 'floor_level', p.floor_level,
     'road_frontage', p.road_frontage, 'truck_access', p.truck_access) AS commercial_specs,
  cat.type AS category_type,
  -- Kinshasa utility codes the agent stated (lib/utilityTags.js); a jsonb
  -- array, [] before the migration or when none were stated.
  COALESCE(to_jsonb(p.utilities), '[]'::jsonb) AS utilities,
  -- Practical details (lib/listingDetails.js): furnished, households, landlord,
  -- toilet / shower, meter, plot size, instalments — one jsonb, nulls before
  -- the engine migration.
  ${DETAILS_SQL} AS listing_details,
  -- Fiche pratique (lib/practicalFacts.js): the agent's one-tap answers on
  -- WhatsApp — power, water, rainy-season access, visit fee. Nulls before
  -- the engine migration.
  ${PRACTICAL_SQL} AS practical_facts,
  pc.description,
  a.id AS agent_id, a.image AS agency_logo_url, ${AGENCY_NAME_EXPR},
  -- DIRECT-TO-AGENT ROUTING. The agent's number reaches a public page only
  -- when the agent proved they hold it (phone_verified_at) AND the team has
  -- not switched direct routing off for them (agents.direct_routing_enabled,
  -- /admin/benchmarks). Otherwise NULL, and every CTA that reads agent_phone
  -- (EnquiryCard, MobileListingBar, WhatsAppCTA, CallCTA) falls back to the
  -- central number. An unverified number is somebody's claim; publishing it
  -- sends customers to whoever typed it. Same three conditions as the
  -- engine's services/propertyRepository.js directRoutingBlocker: change one,
  -- change the other. IS NOT FALSE so a NULL flag keeps today's behaviour.
  CASE WHEN a.phone_verified_at IS NOT NULL AND a.direct_routing_enabled IS NOT FALSE
       THEN NULLIF(TRIM(a.phone), '') END AS agent_phone,
  -- The listing agent's reviewed-documents tier, for the green trust badge on
  -- cards and the enquiry panel. NULL unless a team member actually approved
  -- their documents ('verified' / 'agency_partner'); 'standard' is not sent,
  -- so a card can never render a badge for an unreviewed agent by mistake.
  --
  -- Read through to_jsonb(a), not a.verification_level, ON PURPOSE: the column
  -- comes from migrations/20260917_agent_verification.sql (engine repo), and a
  -- plain column reference makes EVERY public listing query fail with 42703
  -- until that migration has run — caught in local QA, where the homepage
  -- 500'd. Through jsonb a missing column is just NULL: no badge, no outage.
  -- Swap back to the column once the migration is applied in every
  -- environment (the per-row cost is one small row serialisation per page row).
  CASE WHEN to_jsonb(a) ->> 'verification_level' IN ('verified', 'agency_partner')
       THEN to_jsonb(a) ->> 'verification_level' END AS agent_verification_level,
  ${COMMUNE_SUBQUERY},
  ${GALLERY_SUBQUERY}
`;



const FROM_JOINS = `
  FROM properties p
  JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = ${CONTENT_LANGUAGE_ID}
  JOIN property_categories cat ON cat.id = p.category_id
  JOIN property_category_contents catc ON catc.category_id = cat.id AND catc.language_id = ${CATEGORY_LANGUAGE_ID}
  LEFT JOIN agents a ON a.id = p.agent_id
  ${AGENT_INFOS_JOIN}
`;

const TRANSACTION_TYPE_TO_PURPOSE = { location: 'rent', vente: 'sale' };

/** Escape regex metacharacters so a keyword is matched literally by `~*` below. */
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * "Plus de filtres" amenity checkboxes (lib/constants.js's AMENITY_GROUPS
 * owns the UI labels/keys — this owns the actual keyword list per key, kept
 * here rather than in constants.js since it's a query-building detail the
 * UI doesn't need). Matched with a leading-word-boundary regex (`~* '\y...'`,
 * no trailing boundary), not plain ILIKE substring matching — confirmed
 * while writing this that a plain `ILIKE '%meuble%'` (furnished) matches
 * inside "immeuble" (building), a real false-positive substring collision,
 * not a hypothetical one. The trailing boundary is deliberately omitted,
 * also confirmed live against real data: `p.description ~* '\yclimatisé\y'`
 * does NOT match a real listing's actual text ("...chambres bien
 * CLIMATISÉES...") because French adjectives inflect for gender/number —
 * requiring a boundary immediately after the keyword rejects any suffixed
 * form. A leading-only boundary matches "climatisé" as a live word-start
 * prefix (so "climatisées"/"climatisé" both match) while still correctly
 * failing to match "meuble" inside "immeuble" (no boundary exists between
 * the second "m" and "meuble" there — confirmed with the same live query).
 * The keyword list itself now lives in lib/constants.js's AMENITY_KEYWORDS
 * (imported above) so lib/listingView.js's client-side card badges can
 * share the exact same list rather than a hand-duplicated copy.
 */

// Derived, not hand-duplicated, from lib/constants.js's AMENITY_GROUPS — the
// UI can only ever send a key that's actually offered as a checkbox.
const VALID_AMENITY_KEYS = new Set(AMENITY_GROUPS.flatMap((group) => group.options.map((o) => o.key)));

/**
 * `properties.utilities` as jsonb; NULL → an empty jsonb array.
 */
const UTILITIES_JSONB = `COALESCE(to_jsonb(p.utilities), '[]'::jsonb)`;

/**
 * An amenity / utility keyword against the listing's own words: title,
 * description AND the extracted `features` bullets. Checked against production
 * (2026-09-29): "groupe électrogène", "courant", "forage" appear in features on
 * 4–14 live listings and in no description at all, so a title/description-only
 * match returned nothing for every one of them.
 */
function keywordTextMatch(idx) {
  return `pc.title ~* $${idx} OR pc.description ~* $${idx} OR array_to_string(COALESCE(p.features, '{}'::text[]), ' ') ~* $${idx}`;
}

const LISTINGS_LIMIT_DEFAULT = 12; // 12 cards per feed page
const LISTINGS_LIMIT_MAX = 60;

// FilterBar.js's "Rayon" dropdown's kilometer options. Backed by real data
// as of the 2026-08-23 geocoding backfill (scripts/geocode-listings.js) —
// every currently-approved listing has a real, Google-geocoded lat/lng.
// A future listing published without a fresh geocode will have NULL
// coordinates again until re-synced/re-geocoded; see the isKmRadius branch
// below for how that case is handled rather than ignored.
const KM_RADIUS_KM = { 1: 1, 3: 3, 5: 5 };

/**
 * Accent- and case-folding for the free-text search, in SQL. `translate()`
 * rather than the `unaccent` extension, which nothing confirms is installed
 * on this database. Both character lists are built from one table so they
 * cannot drift out of step (translate() pairs them by position).
 */
const FOLD_PAIRS = [
  ['àáâäãåā', 'a'], ['ç', 'c'], ['èéêëē', 'e'], ['ìíîïī', 'i'], ['ñ', 'n'], ['òóôöõō', 'o'], ['ùúûüū', 'u'],
  ['ýÿ', 'y'],
];
const FOLD_FROM = FOLD_PAIRS.map(([from]) => from).join('');
const FOLD_TO = FOLD_PAIRS.map(([from, to]) => to.repeat(from.length)).join('');
const fold = (expr) => `translate(lower(COALESCE(${expr}, '')), '${FOLD_FROM}', '${FOLD_TO}')`;

/**
 * One search word as a Postgres regex: a leading word boundary and no
 * trailing one, the same rule the amenity checkboxes use ("climatisé" must
 * find "climatisées"; "meuble" must not find "immeuble"). "St"/"Saint" are
 * interchangeable in Kinshasa place names ("St Luc" / "Saint-Luc").
 */
function tokenPattern(token) {
  if (token === 'saint' || token === 'st') return '\\y(saint|st)\\y';
  if (token === 'sainte' || token === 'ste') return '\\y(sainte|ste)\\y';
  return `\\y${escapeRegex(token)}`;
}

/** Most places one search may name — lib/searchParser.js MAX_SEARCH_COMMUNES. */
const MAX_SEARCH_COMMUNES = 5;

/** The commune plus any extra ones (`?communes=`), de-duplicated, capped. */
function communeListOf({ commune, communes } = {}) {
  const out = [];
  for (const name of [commune, ...(Array.isArray(communes) ? communes : [])]) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out.slice(0, MAX_SEARCH_COMMUNES);
}

/**
 * Build the WHERE clause + params shared by getListings and its COUNT query.
 *
 * "Parcelle" and "Appartement" are filtered on the fields that actually carry
 * that meaning in this schema, not on category_id directly:
 *   - Appartement -> category_content name = 'appartement'.
 *   - Parcelle -> parcelle_subtype IS NOT NULL. This is deliberately NOT the
 *     same as category_id = terrain's id: a plain 'villa' listing with no
 *     plot/compound signal (see services/openai.js's classification rules in
 *     the engine repo) is synced under the 'maison' category, not 'terrain' —
 *     only a listing that actually went through the parcelle classification
 *     path has parcelle_subtype set. Filtering on parcelle_subtype is the
 *     precise match for "this is a parcelle listing".
 */
/**
 * Property-type filter values that match more than one stored name.
 * Immeuble was "Bâtiment" until 2026-10-22 (engine migration
 * 20261022_property_types_immeuble_villa_concession.sql), and old links,
 * saved searches and alerts still carry "bâtiment". A villa is either the
 * Villa category or a parcelle the engine sub-typed villa — before that
 * category existed, the only kind there was.
 */
/** "Plus de filtres" amenity keys backed by a practical-detail column too. */
const AMENITY_DETAIL_COLUMNS = { generator: 'has_generator', solar: 'has_solar', pool: 'has_pool', gym: 'has_gym' };

const CATEGORY_ALIASES = {
  // 2026-10-22: Studio, Chambre / Annexe and Ferme / Terrain
  // agricole became categories. A studio filed under Appartement before then
  // still says so in its title.
  studio: { names: ['studio'], titleWord: 'studio', titleCategories: ['appartement'] },
  chambre: { names: ['chambre / annexe'] },
  annexe: { names: ['chambre / annexe'] },
  ferme: { names: ['ferme / terrain agricole'] },
  immeuble: { names: ['immeuble', 'bâtiment'] },
  'bâtiment': { names: ['immeuble', 'bâtiment'] },
  batiment: { names: ['immeuble', 'bâtiment'] },
  // Before 2026-10-22 the engine filed every WhatsApp villa under Maison
  // (one sits under Duplex, "Villa duplex"); their titles still say so.
  villa: { names: ['villa'], parcelleSubtype: 'villa', titleWord: 'villa', titleCategories: ['maison', 'duplex'] },
};

/**
 * The WHERE fragment for a CATEGORY_ALIASES key, pushing its params. One
 * definition for the filter and for the facet count, so "Villa 5" opens
 * exactly five listings. Needs `catc`, `pc` and `p`.
 */
/** One city's listings, by name; a Kinshasa row that predates city_id (NULL) counts as Kinshasa. */
function cityClause(city, params) {
  params.push(city);
  const nullClause = city === DEFAULT_CITY ? ' OR p.city_id IS NULL' : '';
  return `(p.city_id IN (SELECT city_id FROM property_city_contents WHERE LOWER(name) = LOWER($${params.length}))${nullClause})`;
}

function categoryAliasClause(key, params) {
  const { names, parcelleSubtype: aliasSubtype, titleWord, titleCategories = [] } = CATEGORY_ALIASES[key];
  params.push(names);
  let clause = `LOWER(catc.name) = ANY($${params.length})`;
  if (titleWord) {
    params.push(titleCategories);
    const categoriesIdx = params.length;
    params.push(`\\y${escapeRegex(titleWord)}`);
    clause = `${clause} OR (LOWER(catc.name) = ANY($${categoriesIdx}) AND pc.title ~* $${params.length})`;
  }
  if (aliasSubtype) {
    params.push(aliasSubtype);
    clause = `${clause} OR p.parcelle_subtype = $${params.length}`;
  }
  return `(${clause})`;
}

function buildFilters({ transactionType, propertyType, parcelleSubtype, commune, communes, quartier, radius, near, reference, priceMin, priceMax, bedsMin, bedsMax, bathMin, depositMax, depositRange, leaseTerm, plotMin, plotMax, amenities, search, excludeId, agentId, ids, ville, monthlyRentMax }) {
  const where = [APPROVED_FILTER];
  const params = [];


  const purpose = TRANSACTION_TYPE_TO_PURPOSE[transactionType];
  if (purpose) {
    params.push(purpose);
    where.push(`p.purpose = $${params.length}`);
  }

  // "Durée" — courte durée (priced per day / week) or longue durée, the
  // standard (lib/leaseTerm.js). Either one implies a rental.
  const term = normaliseLeaseTerm(leaseTerm);
  if (term) where.push(term === 'short' ? shortTermSql('p') : longTermSql('p'));

  // Taille du terrain, in m² (lib/listingDetails.js): the stated plot, else
  // the area of a listing whose category IS land. A listing with no known
  // size never matches a size filter.
  const plot = plotBounds(plotMin, plotMax);
  if (plot.plotMin) {
    params.push(plot.plotMin);
    where.push(`${PLOT_M2_SQL} >= $${params.length}`);
  }
  if (plot.plotMax) {
    params.push(plot.plotMax);
    where.push(`${PLOT_M2_SQL} <= $${params.length}`);
  }

  const minPrice = Number.parseFloat(priceMin);
  if (Number.isFinite(minPrice)) {
    params.push(minPrice);
    where.push(`p.price >= $${params.length}`);
  }

  const maxPrice = Number.parseFloat(priceMax);
  if (Number.isFinite(maxPrice)) {
    params.push(maxPrice);
    where.push(`p.price <= $${params.length}`);
  }

  // A budget landing page (lib/rentBudget.js): the MONTHLY rent at or under
  // the amount — a yearly rent as a twelfth, never a day/week rate or
  // "prix sur demande". Unlike priceMax, which compares the stored figure.
  const monthlyMax = Number.parseFloat(monthlyRentMax);
  if (Number.isFinite(monthlyMax) && monthlyMax > 0) {
    params.push(monthlyMax);
    where.push(`${monthlyRentSql('p')} <= $${params.length}::numeric`);
  }

  // "2 à 3 chambres" (the phone map's range, 2026-11-17; the homepage's Min /
  // Max, 2026-11-25). A maximum below the minimum is ignored rather than
  // returning nothing. A bound of 0 is STUDIO: the Studio type, whose rows
  // mostly carry no bedroom count — lib/bedroomRange.js.
  const beds = bedroomBounds(bedsMin, bedsMax);
  const bedsWhere = [];
  if (beds.min !== null) {
    params.push(beds.min);
    bedsWhere.push(`p.beds >= $${params.length}`);
  }
  if (beds.max !== null) {
    params.push(beds.max);
    bedsWhere.push(`p.beds <= $${params.length}`);
  }
  if (beds.studio === 'only') {
    where.push(categoryAliasClause('studio', params));
  } else if (beds.studio === 'include') {
    const studio = categoryAliasClause('studio', params);
    where.push(`(${studio} OR (${bedsWhere.join(' AND ')}))`);
  } else {
    where.push(...bedsWhere);
  }

  const minBath = Number.parseInt(bathMin, 10);
  if (Number.isFinite(minBath) && minBath > 0) {
    params.push(minBath);
    where.push(`p.bath >= $${params.length}`);
  }

  // Used by the detail page's "other properties in this commune" rail so a
  // listing never recommends itself.
  const excluded = Number.parseInt(excludeId, 10);
  if (Number.isFinite(excluded)) {
    params.push(excluded);
    where.push(`p.id <> $${params.length}`);
  }

  // An explicit id set, from the WhatsApp search-alert link
  // (/listings?ids=281,284). The alert message names a count, so the page it
  // opens has to show exactly those listings rather than re-running the saved
  // search and returning everything that has ever matched it.
  //
  // APPROVED_FILTER still applies (it is the first entry in `where`), so a
  // listing that has since been unapproved drops out rather than being
  // resurrected by having its id in a link someone kept.
  if (Array.isArray(ids)) {
    const numericIds = ids.map((id) => Number.parseInt(id, 10)).filter(Number.isFinite);
    // An ids param that survives parsing to nothing must return nothing, not
    // silently widen to the whole site — the visitor asked for a specific set.
    params.push(numericIds);
    where.push(`p.id = ANY($${params.length}::int[])`);
  }

  // Agent storefront (web/app/(site)/agents/[id]/page.js) — scopes results
  // to one real agents.id via the same p.agent_id column the public
  // agency_name/agency_logo_url fields already join through.
  const agent = Number.parseInt(agentId, 10);
  if (Number.isFinite(agent)) {
    params.push(agent);
    where.push(`p.agent_id = $${params.length}`);
  }

  // "Max Garantie / Avance" (FiltersDrawer.js) — deposit_months is a real,
  // structured column (see lib/constants.js's DEPOSIT_MAX_OPTIONS doc
  // comment), so unlike the amenity checkboxes below this is an exact
  // filter on verified data, not a text search. A listing whose deposit is
  // still unknown (NULL — synced before the 2026-08-19 migration, or never
  // republished since) is excluded rather than silently treated as a match.
  const maxDeposit = Number.parseInt(depositMax, 10);
  if (Number.isFinite(maxDeposit)) {
    params.push(maxDeposit);
    where.push(`p.deposit_months IS NOT NULL AND p.deposit_months <= $${params.length}`);
  }

  // "Avance exigée" — see DEPOSIT_RANGE_OPTIONS. The total is derived here
  // from the three stated figures; lower bounds are exclusive.
  const range = DEPOSIT_RANGE_OPTIONS.find((o) => o.value && o.value === depositRange);
  if (range) {
    const total = '(p.deposit_months + COALESCE(p.advance_months, 0) + COALESCE(p.commission_months, 0))';
    where.push('p.deposit_months IS NOT NULL');
    if (range.min != null) {
      params.push(range.min);
      where.push(`${total} > $${params.length}`);
    }
    if (range.max != null) {
      params.push(range.max);
      where.push(`${total} <= $${params.length}`);
    }
  }

  // "Plus de filtres" amenity checkboxes (Énergie & Eau / Accessibilité &
  // Sécurité / Conditions de location) — no structured column exists for
  // any of these (see AMENITY_KEYWORDS's doc comment above), so each
  // checked box ANDs in a real word-boundary match against the listing's
  // own title/description text. Only title/description, not address/
  // quartier/reference/commune (unlike the free-text `search` fallback
  // below): an amenity describes a feature of the property, not where it
  // is, so matching it against a quartier or reference name would be a
  // real false positive, not just an imprecise one. An unrecognised key is
  // silently ignored rather than erroring — the UI can only ever send one
  // of VALID_AMENITY_KEYS, but a stale/hand-edited URL shouldn't 500.
  if (Array.isArray(amenities)) {
    for (const key of amenities) {
      // A utility chip (lib/utilityTags.js): the agent's structured codes, OR
      // — for the many listings nobody has tagged yet — the same word-boundary
      // text match as the amenity checkboxes below. Never AND-ed across the
      // two: a tagged listing whose description does not repeat the words
      // must still match.
      const utility = UTILITY_FILTERS[key];
      if (utility) {
        params.push(utility.codes);
        const codesIdx = params.length;
        const text = utility.keywords.map((keyword) => {
          params.push(`\\y${escapeRegex(keyword)}`);
          return keywordTextMatch(params.length);
        });
        where.push(`(${UTILITIES_JSONB} ?| $${codesIdx}::text[] OR ${text.join(' OR ')})`);
        continue;
      }
      if (!VALID_AMENITY_KEYS.has(key)) continue;
      const keywords = AMENITY_KEYWORDS[key];
      const group = keywords.map((keyword) => {
        params.push(`\\y${escapeRegex(keyword)}`);
        return keywordTextMatch(params.length);
      });
      // Meublé: the agent's stated `furnished` (lib/listingDetails.js) OR the
      // words, for the many listings that predate the column. A listing the
      // agent marked unfurnished is left out even if its text says "meublé".
      if (key === 'furnished') {
        where.push(`(p.furnished IS TRUE OR (p.furnished IS NOT FALSE AND (${group.join(' OR ')})))`);
        continue;
      }
      // Generator, solar, pool, gym: the agent's ticked box OR the words.
      const column = AMENITY_DETAIL_COLUMNS[key];
      if (column) {
        where.push(`(p.${column} IS TRUE OR ${group.join(' OR ')})`);
        continue;
      }
      where.push(`(${group.join(' OR ')})`);
    }
  }

  if (propertyType === 'parcelle') {
    where.push('p.parcelle_subtype IS NOT NULL');
    if (parcelleSubtype) {
      params.push(parcelleSubtype);
      where.push(`p.parcelle_subtype = $${params.length}`);
    }
  } else if (propertyType === COMMERCIAL_FILTER_VALUE) {
    // Offices, shops, warehouses, buildings — every category the back-office
    // types 'commercial' (lib/commercialSpaces.js), not a list of names.
    where.push(`LOWER(cat.type) = 'commercial'`);
  } else if (propertyType && CATEGORY_ALIASES[propertyType.toLowerCase()]) {
    where.push(categoryAliasClause(propertyType.toLowerCase(), params));
  } else if (propertyType) {
    // Case-insensitive on purpose: the live rows are 'Appartement' and
    // 'Maison' (capitalised), while this comparison used to be hardcoded to
    // lowercase 'appartement' — so the filter matched nothing at all. Do not
    // "simplify" this back to an exact match.
    params.push(propertyType.toLowerCase());
    where.push(`LOWER(catc.name) = $${params.length}`);
  }

  // FilterBar.js's "Rayon" dropdown.
  //   'commune'  -> drop the quartier constraint, keep commune.
  //   'citywide' -> drop both.
  //   '1'|'3'|'5' -> real kilometer radius (see below).
  const isCitywide = radius === 'citywide';
  const communeList = communeListOf({ commune, communes });
  const isCommuneWide = radius === 'commune';
  const kmValue = KM_RADIUS_KM[radius];
  // "Près de UPN": centred on the landmark's own verified point
  // (lib/landmarks.js) rather than the commune's, when it has one.
  const nearPoint = landmarkPoint(commune, near);
  const isKmRadius = Boolean(kmValue) && Boolean(commune) && Boolean(nearPoint || COMMUNE_CENTROIDS[commune]);

  if (isKmRadius) {
    // A real Haversine distance, centered on the commune's real,
    // Google-verified centroid (KINSHASA_COMMUNE_CENTROIDS — lib/geocoding.js,
    // fetched live from the Geocoding API, not typed from memory). There is
    // still no quartier-level or landmark-level coordinate data, so this
    // centers on the commune regardless of whether a quartier is also
    // selected — the closest real reference point available.
    //
    // A listing whose own lat/lng is still NULL (a future un-geocoded
    // submission — see scripts/geocode-listings.js) can't be measured by
    // distance at all, so it falls back to the same commune-tag EXISTS check
    // used by the plain commune filter below rather than silently vanishing
    // from every km-radius search.
    //
    // LEAST/GREATEST clamps the acos() argument to [-1, 1]: floating-point
    // rounding on a listing essentially at the centroid itself can push the
    // cosine expression a hair past 1, and acos() of anything outside that
    // domain is NaN in Postgres — a real failure mode of this exact formula,
    // not a hypothetical one, so it's guarded here rather than shipped as
    // written in the original spec.
    const centroid = nearPoint || COMMUNE_CENTROIDS[commune];
    params.push(centroid.lat, centroid.lng, kmValue, commune);
    const latIdx = params.length - 3;
    const lngIdx = params.length - 2;
    const radiusIdx = params.length - 1;
    const communeIdx = params.length;
    where.push(`(
      (
        p.latitude IS NOT NULL AND p.longitude IS NOT NULL AND p.latitude != '' AND p.longitude != '' AND (
          6371 * acos(
            LEAST(1, GREATEST(-1,
              cos(radians($${latIdx})) * cos(radians(p.latitude::double precision)) *
              cos(radians(p.longitude::double precision) - radians($${lngIdx})) +
              sin(radians($${latIdx})) * sin(radians(p.latitude::double precision))
            ))
          )
        ) <= $${radiusIdx}
      )
      OR (
        (p.latitude IS NULL OR p.longitude IS NULL OR p.latitude = '' OR p.longitude = '') AND EXISTS (
          SELECT 1 FROM property_amenities pa
          JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
          WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes) AND ac.name = $${communeIdx}
        )
      )
    )`);
  } else if (communeList.length === 1 && !isCitywide) {
    params.push(communeList[0]);
    where.push(`EXISTS (
      SELECT 1 FROM property_amenities pa
      JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
      WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes) AND ac.name = $${params.length}
    )`);
  } else if (communeList.length > 1 && !isCitywide) {
    // "Gombe ou Ngaliema" (?communes=Gombe,Ngaliema): any of them.
    params.push(communeList);
    where.push(`EXISTS (
      SELECT 1 FROM property_amenities pa
      JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
      WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes) AND ac.name = ANY($${params.length}::text[])
    )`);
  }

  if (quartier && !isCitywide && !isCommuneWide && !isKmRadius) {
    params.push(quartier);
    where.push(`p.quartier = $${params.length}`);
  }

  // lib/searchParser.js's reference-code extraction ("LKP-2026-0091", or a
  // bare remembered number like "réf 91") — ILIKE, not an exact match:
  // "réf 91" only carries the trailing digits, with no way to reconstruct
  // the real LKP-YYYY-NNNN code from that alone, so a partial match is the
  // honest behaviour rather than requiring the visitor to have the exact
  // full code.
  if (reference) {
    params.push(`%${reference}%`);
    where.push(`p.reference ILIKE $${params.length}`);
  }

  // Free-text words: whatever lib/searchParser.js could not turn into a
  // structured filter ("meublé", "piscine", a landmark like "Saint Luc").
  // Each word is matched on its own, accent-insensitively, against the
  // columns a visitor would mean — title, description (where agents write
  // wayfinding), address, quartier, reference, commune — and every word must
  // be found somewhere (AND across words, OR across columns).
  //
  // This used to be ONE ILIKE phrase for the whole leftover text, so filler
  // sank the search: "pas cher" or "near UPN" had to appear verbatim.
  // Filler is dropped by keywordTokens (lib/searchKeywords.js, shared with
  // the parser), and getListings drops the words altogether — and says so —
  // when they would still empty the page.
  const tokens = keywordTokens(typeof search === 'string' ? search : '');
  for (const token of tokens) {
    params.push(tokenPattern(token));
    const idx = params.length;
    where.push(`(
      ${fold('pc.title')} ~* $${idx} OR
      ${fold('pc.description')} ~* $${idx} OR
      ${fold('pc.address')} ~* $${idx} OR
      ${fold('p.quartier')} ~* $${idx} OR
      ${fold('p.reference')} ~* $${idx} OR
      EXISTS (
        SELECT 1 FROM property_amenities pa
        JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
        WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes) AND ${fold('ac.name')} ~* $${idx}
      )
    )`);
  }

  // The city (2026-10-20, lib/cities.js) — pushed last, so every other
  // filter keeps its placeholder number: the one asked for (`ville`), else
  // the searched commune's own, else Kinshasa. A feed with no city is
  // Kinshasa's, so a listing from a city that is not public yet never appears
  // in it. An explicit id list or an agent's portfolio is not a feed and is
  // never narrowed. Matched by name through the Laravel taxonomy, and a
  // Kinshasa row that predates city_id (NULL) still counts as Kinshasa.
  // `ville=toutes` with no commune names no city: every city's listings.
  if (!(Array.isArray(ids) && ids.length) && !Number.isFinite(Number.parseInt(agentId, 10))) {
    const city = searchCityOf({ ville, commune, communes });
    if (city) where.push(cityClause(city, params));
  }

  return { whereClause: where.join(' AND '), params };
}

/**
 * "Annonces complètes d'abord" — the default order. A transparent rule, not a
 * recommendation engine: listings with a real photo come first (a photo-less
 * card reads as a scam in Kinshasa and is a third of the live catalogue),
 * then those with more photos (capped at 3 — the editor's own threshold),
 * a commune, a price and stated entry costs; newest first within a tier.
 * It is also the agents' reason to complete a listing: the more complete it
 * is, the higher it shows. `newest` stays available as a plain date sort.
 */
const COMPLETENESS_SCORE = `(
  (CASE WHEN COALESCE(p.featured_image, '') <> '' AND p.featured_image NOT ILIKE '%noimage%' THEN 6 ELSE 0 END)
  + LEAST((SELECT COUNT(*) FROM property_slider_images psi WHERE psi.property_id = p.id), 3)
  + (CASE WHEN EXISTS (SELECT 1 FROM property_amenities pa WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)) THEN 1 ELSE 0 END)
  + (CASE WHEN p.price > 0 THEN 1 ELSE 0 END)
  + (CASE WHEN p.deposit_months IS NOT NULL THEN 1 ELSE 0 END)
)`;

/**
 * The default order puts up-to-date listings (UP_TO_DATE_SQL) before stale
 * ones, then the completeness order inside each tier — the agents' reason to
 * answer the fortnightly availability check. Only the default: a visitor who
 * picked "newest" or a price order gets exactly that. NULL (no date at all)
 * sorts as stale.
 */
export const UP_TO_DATE_TIER_SQL = `(CASE WHEN ${UP_TO_DATE_SQL} THEN 0 ELSE 1 END)`;

/**
 * The listing's last sign of life: when it went public, or the agent's last
 * availability confirmation if that is later. Not `updated_at`, which moves
 * on any write to the row and would float a listing nobody looked at.
 */
export const LAST_ACTIVITY_SQL = `GREATEST(${PUBLISHED_AT_EXPR}, COALESCE(p.availability_confirmed_at, ${PUBLISHED_AT_EXPR}))`;

const HAS_REAL_PHOTO_SQL = `(CASE WHEN COALESCE(p.featured_image, '') <> '' AND p.featured_image NOT ILIKE '%noimage%' THEN 0 ELSE 1 END)`;

/**
 * The default order ("pertinence", owner decision 2026-11-14, for the endless
 * /listings feed): what was asked for, then what is current.
 *
 *   1. the exact bedroom count before more rooms (a "2 chambres" search is
 *      "2 or more" in SQL, but a 2-bedroom flat answers it best);
 *   2. up to date (confirmed or published within CONFIRM_AFTER_DAYS) before
 *      stale;
 *   3. a real photo before none (a photo-less card reads as a scam);
 *   4. recent activity in 5-DAY windows (ACTIVITY_WINDOW_SQL, 2026-11-30,
 *      owner: "5 days, quality listings at the top that match the search
 *      more"): a listing confirmed today and one from 3 days ago compete on
 *      quality, so posting or confirming every day no longer outranks a
 *      better listing;
 *   5. within a window, the better listing first (QUALITY_SCORE_SQL);
 *   6. then fewer contacts in the last 7 whole days (RECENT_CONTACTS_SQL,
 *      2026-11-29, owner: contacts concentrated on a few agencies);
 *   7. then the exact activity time, completeness, then id — a total order,
 *      so OFFSET pages never repeat or skip a listing between two loads of
 *      the feed. The contact count reads whole days only, so it does not
 *      move while someone scrolls.
 *
 * Ahead of all this, what matches the search best (orderByFor): the exact
 * bedroom count, and when the search was widened from a quartier to its
 * commune or the city, listings in that quartier. Every other criterion is a
 * filter, so every listing shown already matches it.
 *
 * The place is otherwise not in the order: it is a filter. Listings beyond it
 * come after the exact ones, nearest commune first — see getNearbyContinuation.
 */
/**
 * Visitors' WhatsApp taps on the listing over the last 7 whole UTC days
 * (today excluded, so the figure is fixed for the day). Index
 * whatsapp_clicks_listing_created_idx (listing_id, created_at). Staff, agents
 * and bots are not customers (viewer_kind, NULL on rows before it existed).
 */
export const RECENT_CONTACTS_SQL = `(SELECT COUNT(*) FROM whatsapp_clicks wc
  WHERE wc.listing_id = p.id
    AND wc.created_at >= (CURRENT_DATE - 7) AND wc.created_at < CURRENT_DATE
    AND COALESCE(wc.viewer_kind, 'visitor') = 'visitor')`;

/**
 * Whether the listing's agency joined in the last NEW_AGENCY_DAYS
 * (lib/agencyCap.js, 2026-12-01): the earliest account of the agency (its
 * vendor, else the agent alone), deleted accounts left out. Demo accounts
 * (numbers 2430000…, or is_test) are never new — root CLAUDE.md "Demo
 * accounts". is_test is read through to_jsonb(a) so this parses on a
 * database without that column.
 */
export const NEW_AGENCY_SQL = `COALESCE(
  a.phone NOT LIKE '2430000%'
  AND COALESCE((to_jsonb(a) ->> 'is_test')::boolean, false) = false
  AND (SELECT MIN(a2.created_at) FROM agents a2
        WHERE a2.deleted_at IS NULL
          AND (a2.id = a.id OR (a.vendor_id IS NOT NULL AND a2.vendor_id = a.vendor_id)))
      >= NOW() - interval '${NEW_AGENCY_DAYS} days',
  false)`;

/** Whole 5-day windows since the listing's last activity: 0 = the last 5 days. */
export const ACTIVITY_WINDOW_SQL = `GREATEST(0, (CURRENT_DATE - (${LAST_ACTIVITY_SQL})::date) / 5)`;

/**
 * What makes a listing worth a customer's tap, from what it states
 * (2026-11-30): up to 5 photos (a real cover photo is already a tier above),
 * a price, a commune, a quartier, the entry costs, a bedroom count, and a
 * description long enough to say something. One point each, nothing guessed:
 * a field the agent did not state scores 0.
 */
export const QUALITY_SCORE_SQL = `(
  LEAST((SELECT COUNT(*) FROM property_slider_images psi WHERE psi.property_id = p.id), 5)
  + (CASE WHEN p.price > 0 THEN 1 ELSE 0 END)
  + (CASE WHEN EXISTS (SELECT 1 FROM property_amenities pa WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)) THEN 1 ELSE 0 END)
  + (CASE WHEN COALESCE(TRIM(p.quartier), '') <> '' THEN 1 ELSE 0 END)
  + (CASE WHEN p.deposit_months IS NOT NULL THEN 1 ELSE 0 END)
  + (CASE WHEN p.beds IS NOT NULL THEN 1 ELSE 0 END)
  + (CASE WHEN LENGTH(COALESCE(pc.description, '')) >= 150 THEN 1 ELSE 0 END)
)`;

const SORT_COLUMNS = {
  complete: `${UP_TO_DATE_TIER_SQL} ASC, ${HAS_REAL_PHOTO_SQL} ASC, ${ACTIVITY_WINDOW_SQL} ASC, ${QUALITY_SCORE_SQL} DESC, ${RECENT_CONTACTS_SQL} ASC, ${LAST_ACTIVITY_SQL} DESC, ${COMPLETENESS_SCORE} DESC, p.id DESC`,
  newest: 'p.created_at DESC, p.id DESC',
  price_asc: 'p.price ASC, p.id DESC',
  price_desc: 'p.price DESC, p.id DESC',
};

/**
 * A quartier the search named but no longer filters on — "Rayon" widened to
 * the commune, the city or a km radius (buildFilters drops the quartier then):
 * listings in that quartier lead (2026-11-30). Inlined as a literal: quotes
 * doubled (standard_conforming_strings), length capped like the filter's.
 */
function quartierFirstSql(sort, options = {}) {
  if (sort !== 'complete') return '';
  const quartier = typeof options.quartier === 'string' ? options.quartier.trim().slice(0, 120) : '';
  const widened = options.radius === 'commune' || options.radius === 'citywide' || Object.hasOwn(KM_RADIUS_KM, options.radius || '');
  if (!quartier || !widened) return '';
  return `(CASE WHEN p.quartier = '${quartier.replace(/'/g, "''")}' THEN 0 ELSE 1 END) ASC, `;
}

/** ORDER BY for a search: the chosen sort, led by the exact bedroom count on the default one. */
export function orderByFor(options = {}) {
  const sort = SORT_COLUMNS[options.sort] ? options.sort : 'complete';
  const beds = Number.parseInt(options.bedsMin, 10);
  const bedsFirst = sort === 'complete' && Number.isFinite(beds) && beds > 0
    ? `(CASE WHEN p.beds = ${beds} THEN 0 ELSE 1 END) ASC, `
    : '';
  return `${bedsFirst}${quartierFirstSql(sort, options)}${SORT_COLUMNS[sort]}`;
}

/**
 * Paginated, filtered public listings.
 *
 * @param {Object} [options]
 * @param {'location'|'vente'} [options.transactionType]
 * @param {'parcelle'|'appartement'} [options.propertyType]
 * @param {'maison_type_locataire'|'villa'|'terrain_nu'} [options.parcelleSubtype]
 * @param {string} [options.commune]  Canonical commune name (see GET /locations).
 * @param {string} [options.quartier] Canonical quartier name.
 * @param {'commune'|'citywide'|'1'|'3'|'5'} [options.radius] 'commune' drops the quartier constraint (keeps commune); 'citywide' drops both. '1'|'3'|'5' is a real kilometer radius, Haversine-measured from the commune's real geocoded centroid against each listing's own real coordinates (backfilled via scripts/geocode-listings.js) — a listing still missing coordinates falls back to the commune-tag match instead of being silently excluded.
 * @param {number} [options.priceMin]
 * @param {number} [options.priceMax]
 * @param {number} [options.bedsMin] Minimum bedrooms (`p.beds >= bedsMin`).
 * @param {number} [options.depositMax] Real, structured `deposit_months <= depositMax` filter (NULL deposits excluded — see lib/constants.js's DEPOSIT_MAX_OPTIONS).
 * @param {string[]} [options.amenities] "Plus de filtres" checkboxes (lib/constants.js's AMENITY_GROUPS keys) — word-boundary text match against title/description, not a structured flag (see AMENITY_KEYWORDS above).
 * @param {string} [options.search] Free-text match against title/description/address/quartier/reference/commune.
 * @param {number} [options.agentId] Scopes to one real agents.id — the agent storefront's inventory filter.
 * @param {'newest'|'price_asc'|'price_desc'} [options.sort='newest']
 * @param {number} [options.limit]
 * @param {number} [options.offset]
 * @returns {Promise<{total: number, limit: number, offset: number, count: number, data: Object[], locationRelaxed: boolean, relaxedFromCommune: string|null, requestedRadius: string|null, radiusExpanded: boolean, effectiveRadius: string|null}>}
 */
export async function getListings(options = {}) {
  // A landmark with a real point is a distance search: 3 km around it by
  // default, widened by the radius ladder below when that finds nothing.
  if (!options.radius && landmarkPoint(options.commune, options.near)) {
    options = { ...options, radius: NEAR_DEFAULT_RADIUS };
  }
  // The map's visible area. The list must show exactly what the map counts
  // "dans cette zone", and the map places a listing by rules SQL alone cannot
  // express (stored coordinates, else the centroid of a commune read from the
  // tag or the address text — lib/mapViewport.js resolveMarkerPosition). So
  // the area is resolved through the map's own read and becomes an id set;
  // re-deriving it here would be a second definition of "in this area" that
  // drifts from the pins. As on the map, commune / quartier / radius give way
  // to the box, and the relax / radius ladders below never fire.
  let mapArea = null;
  if (options.bounds) {
    const { markers, truncated } = await getMapMarkers(options, options.bounds);
    let areaIds = markers.map((m) => Number(m.id));
    if (Array.isArray(options.ids)) {
      const wanted = new Set(options.ids.map(Number));
      areaIds = areaIds.filter((id) => wanted.has(id));
    }
    mapArea = { truncated };
    options = { ...withoutLocationFilters(options), bounds: null, ids: areaIds };
  }

  let { whereClause, params } = buildFilters(options);

  const parsedLimit = Number.parseInt(options.limit, 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), LISTINGS_LIMIT_MAX)
    : LISTINGS_LIMIT_DEFAULT;

  const parsedOffset = Number.parseInt(options.offset, 10);
  const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0;

  const orderBy = orderByFor(options);

  const pool = getPool();

  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*) AS total ${FROM_JOINS} WHERE ${whereClause}`,
    params,
  );
  let total = Number.parseInt(countRows[0].total, 10);

  // Hybrid location fallback: a landmark suggestion (LocationAutocomplete.js)
  // sets `commune` *and* `q` together, AND'd in buildFilters(). That's too
  // strict when a real listing's text matches the landmark but its commune
  // amenity tag is missing or wrong — a known real gap (see web/CLAUDE.md's
  // "no commune tag" note). Rather than presenting that as a dead end, drop
  // just the commune constraint and re-check: if the text match alone finds
  // something, use it, and say so honestly (`locationRelaxed`) instead of
  // silently pretending it was an exact match — same honesty convention as
  // `widened` in the engine's services/propertyMatching.js.
  const hasCommune = Boolean(options.commune);
  const hasSearch = typeof options.search === 'string' && options.search.trim();
  let locationRelaxed = false;

  if (total === 0 && hasCommune && hasSearch) {
    const relaxedFilters = buildFilters({ ...options, commune: undefined, communes: undefined });
    const { rows: relaxedCountRows } = await pool.query(
      `SELECT COUNT(*) AS total ${FROM_JOINS} WHERE ${relaxedFilters.whereClause}`,
      relaxedFilters.params,
    );
    const relaxedTotal = Number.parseInt(relaxedCountRows[0].total, 10);
    if (relaxedTotal > 0) {
      whereClause = relaxedFilters.whereClause;
      params = relaxedFilters.params;
      total = relaxedTotal;
      locationRelaxed = true;
    }
  }

  // Km-radius auto-expand ladder: FilterBar.js's "Rayon" pill lets a visitor
  // pick a narrow km tier explicitly. Rather than dead-ending, step through
  // the wider km tiers in order (RADIUS_LADDER, reusing KM_RADIUS_KM as the
  // one source of truth) and use the first one that finds something — same
  // swap-only-on-success shape as the locationRelaxed block above. Only ever
  // reported honestly via requestedRadius/radiusExpanded/effectiveRadius
  // below, never presented as an exact match at the tier the visitor picked.
  //
  // Deliberately does NOT auto-continue into 'commune'/'citywide' — those
  // mean "give up on distance entirely", a bigger jump than "look a bit
  // further", and stay a manual, explicit choice via
  // ListingsEmptyState.js's real relaxation links. Also does not fire for a
  // plain quartier/commune search with no radius chosen at all — silently
  // widening every such search to citywide would destroy the informative
  // "there's genuinely nothing here" signal that empty state relies on.
  const RADIUS_LADDER = Object.keys(KM_RADIUS_KM); // ['1', '3', '5']
  const requestedRadius = options.radius || null;
  const requestedIdx = RADIUS_LADDER.indexOf(options.radius);
  let radiusExpanded = false;
  let effectiveRadius = null;

  if (total === 0 && requestedIdx !== -1) {
    for (let i = requestedIdx + 1; i < RADIUS_LADDER.length; i++) {
      const candidate = RADIUS_LADDER[i];
      const widerFilters = buildFilters({ ...options, radius: candidate });
      const { rows: widerCountRows } = await pool.query(
        `SELECT COUNT(*) AS total ${FROM_JOINS} WHERE ${widerFilters.whereClause}`,
        widerFilters.params,
      );
      const widerTotal = Number.parseInt(widerCountRows[0].total, 10);
      if (widerTotal > 0) {
        whereClause = widerFilters.whereClause;
        params = widerFilters.params;
        total = widerTotal;
        radiusExpanded = true;
        effectiveRadius = candidate;
        break;
      }
    }
  }

  // Zero results is never the end of a search a visitor typed — see
  // relaxSearch. Opt-in (`allowRelax`): only /listings and its live count
  // ask for it. Saved-search alerts and every internal reader keep the
  // exact answer, since an alert about a listing that does not match is a
  // false alert.
  let relaxation = null;
  let orderIds = null;
  const canRelax =
    options.allowRelax &&
    total === 0 &&
    !mapArea &&
    !locationRelaxed &&
    !radiusExpanded &&
    !Array.isArray(options.ids) &&
    !options.reference &&
    !Number.isFinite(Number.parseInt(options.agentId, 10)) &&
    !Number.isFinite(Number.parseInt(options.excludeId, 10));
  if (canRelax) {
    const relaxed = await relaxSearch(pool, options);
    if (relaxed) {
      ({ whereClause, params, total, relaxation, orderIds } = relaxed);
    }
  }

  // The default order, at most 4 listings of one agency per page of 12
  // (lib/agencyCap.js, 2026-11-30). Opt-in (`agencyCap`): the /listings
  // results and their endless feed ask for it; counts, agent pages, alerts
  // and other internal readers keep the plain order and one query fewer.
  // The ordered ids are read once, capped, and the page is fetched by id. Nearby results keep their distance order;
  // a chosen sort (price, newest) is kept as asked.
  const defaultSort = (SORT_COLUMNS[options.sort] ? options.sort : 'complete') === 'complete';
  if (options.agencyCap && !orderIds && defaultSort && total > 0 && total <= AGENCY_CAP_MAX_ROWS) {
    const { rows: ordered } = await pool.query(
      `SELECT p.id, a.vendor_id, p.agent_id, ${NEW_AGENCY_SQL} AS is_new ${FROM_JOINS} WHERE ${whereClause} ORDER BY ${orderBy}`,
      params,
    );
    const pageIds = capPerAgency(ordered).slice(offset, offset + limit).map(Number);
    const { rows: data } = pageIds.length === 0 ? { rows: [] } : await pool.query(
      `SELECT ${SELECT_FIELDS} ${FROM_JOINS} WHERE p.id = ANY($1::bigint[]) AND ${APPROVED_FILTER}
       ORDER BY array_position($1::bigint[], p.id)`,
      [pageIds],
    );
    return listingsResult({ total, limit, offset, data, locationRelaxed, options, requestedRadius, radiusExpanded, effectiveRadius, mapArea, relaxation });
  }

  // Nearby results are listed nearest first — that order IS the answer.
  const order = orderIds ? `array_position($${params.length + 3}::int[], p.id)` : orderBy;
  const { rows: data } = await pool.query(
    `SELECT ${SELECT_FIELDS} ${FROM_JOINS} WHERE ${whereClause}
     ORDER BY ${order}
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    orderIds ? [...params, limit, offset, orderIds] : [...params, limit, offset],
  );

  return listingsResult({ total, limit, offset, data, locationRelaxed, options, requestedRadius, radiusExpanded, effectiveRadius, mapArea, relaxation });
}

/** getListings' answer, shared by the capped and the plain paths. */
function listingsResult({ total, limit, offset, data, locationRelaxed, options, requestedRadius, radiusExpanded, effectiveRadius, mapArea, relaxation }) {
  return {
    total,
    limit,
    offset,
    count: data.length,
    data: withAvailabilityBadges(data),
    locationRelaxed,
    relaxedFromCommune: locationRelaxed ? options.commune : null,
    // Radius ladder (FilterBar.js's Rayon pill): requestedRadius is exactly
    // what the caller asked for, unchanged, so the UI can always show the
    // visitor's real choice even when wider data is what's actually
    // rendered. effectiveRadius is only set when the ladder actually fired
    // and found something ('3'|'5' — never equal to requestedRadius, never
    // 'commune'/'citywide', those stay manual).
    requestedRadius,
    radiusExpanded,
    effectiveRadius,
    // Set when the results are the map's visible area, not the location
    // filters. `truncated` mirrors the map's own MAP_MARKERS_MAX ceiling.
    mapArea,
    // Set when the exact search found nothing and these are the closest real
    // alternatives — see relaxSearch. Every step taken is named, so the page
    // can say exactly what changed; null means the results are exact.
    relaxation,
  };
}

/** How far "nearby" reaches from the searched commune's centre. Kinshasa's
 *  central communes are 2-5 km apart; 15 km reaches the neighbours of an
 *  outer commune without offering the other end of the city as "proche". */
const NEARBY_MAX_KM = 15;
/** Four pages of cards — enough to choose from, nearest first. */
const NEARBY_MAX_RESULTS = 48;
/** "Budget élargi de 15 %" — a stretch a renter can plausibly consider. */
const BUDGET_STRETCH = 0.15;

/**
 * The closest real listings to the searched commune(s), for everything else
 * the visitor asked for (type, rooms, budget, purpose).
 *
 * Positions come from the map's own read (getMapMarkers +
 * resolveMarkerPosition): stored coordinates, else the listing's commune
 * centroid, else no position and the listing is left out — never a made-up
 * point. Distance is measured from the commune centroids in
 * KINSHASA_COMMUNE_CENTROIDS, which are real geocoded points. Because it goes
 * by position rather than by the commune tag, a listing with no tag but real
 * coordinates is found here too.
 *
 * @returns {Promise<{ids: number[], origin: string[], places: Array<{commune: string, km: number}>}|null>}
 */
async function findNearby(options) {
  const origins = communeListOf(options)
    .map((commune) => ({ commune, ...COMMUNE_CENTROIDS[commune] }))
    .filter((o) => Number.isFinite(o.lat) && Number.isFinite(o.lng));
  if (origins.length === 0) return null;

  const { markers } = await getMapMarkers(withoutLocationFilters(options), null);
  const scored = [];
  for (const marker of markers) {
    const km = Math.min(...origins.map((o) => distanceKm(o, marker)));
    if (!Number.isFinite(km) || km > NEARBY_MAX_KM) continue;
    scored.push({ id: Number(marker.id), km, commune: marker.commune || null });
  }
  if (scored.length === 0) return null;

  scored.sort((a, b) => a.km - b.km || a.id - b.id);
  const kept = scored.slice(0, NEARBY_MAX_RESULTS);

  // The communes the alternatives are in, nearest first, for the notice
  // ("Masina (4 km), Ndjili (6 km)"). Rounded to whole km, never below 1:
  // these are centroid-to-listing distances, not a door-to-door promise.
  const originNames = new Set(origins.map((o) => o.commune));
  const places = [];
  for (const { commune, km } of kept) {
    if (!commune || originNames.has(commune) || places.some((p) => p.commune === commune)) continue;
    places.push({ commune, km: Math.max(1, Math.round(km)) });
    if (places.length === 3) break;
  }

  return { ids: kept.map((s) => s.id), origin: origins.map((o) => o.commune), places };
}

/** A search this thin also gets a short "aussi à proximité" row under it. */
export const THIN_RESULTS_MAX = 2;
const NEARBY_EXTRAS_LIMIT = 6;

/**
 * The nearest other listings to a place search that found only a few — the
 * same distance rule as the zero-result fallback (findNearby), for the same
 * non-location filters, minus the ones already on the page. Shown UNDER the
 * exact results, never mixed into them, so the count and the heading still
 * describe the exact search.
 *
 * @param {Object} options      the page's getListings options
 * @param {Array} excludeIds    ids already shown
 * @returns {Promise<{listings: Object[], places: Array<{commune: string, km: number}>}|null>}
 */
export async function getNearbyExtras(options, excludeIds = []) {
  if (communeListOf(options).length === 0) return null;
  const near = await findNearby(options);
  if (!near) return null;
  const shown = new Set(excludeIds.map(Number));
  const ids = near.ids.filter((id) => !shown.has(id)).slice(0, NEARBY_EXTRAS_LIMIT);
  if (ids.length === 0) return null;
  const rows = await getListingsByIds(ids);
  // Nearest first — getListingsByIds orders by date.
  const order = new Map(ids.map((id, i) => [id, i]));
  rows.sort((a, b) => order.get(Number(a.id)) - order.get(Number(b.id)));
  return { listings: rows, places: near.places };
}

/** How many nearby listings can follow an exhausted place search. */
const CONTINUATION_MAX = 240;

/**
 * Whether a search's exact results may be followed by nearby ones in the
 * endless feed: a commune was searched, and the results are the exact answer
 * to it (not a map area, a fallback, a widened radius, a landmark distance,
 * an id list, a reference or one agent's portfolio).
 */
export function canContinueNearby(options = {}, result = {}) {
  return (
    communeListOf(options).length > 0 &&
    !result.mapArea &&
    !result.relaxation &&
    !result.locationRelaxed &&
    !result.radiusExpanded &&
    !options.radius &&
    !options.near &&
    !options.bounds &&
    !Array.isArray(options.ids) &&
    !options.reference &&
    !Number.isFinite(Number.parseInt(options.agentId, 10))
  );
}

/**
 * The listings within NEARBY_MAX_KM of the searched commune(s) that the exact
 * search did NOT return, for every other filter asked (type, rooms, budget,
 * purpose…), grouped commune by commune, nearest commune first. A searched
 * quartier's own commune is the nearest group (0 km). Positions are the map's
 * (stored point, else the commune centroid); a listing with no position is
 * left out, never guessed. A listing with no commune tag is its own group at
 * its own distance.
 *
 * @returns {Promise<{ids: number[], ranks: number[], places: Array<{commune: string, km: number}>}|null>}
 */
async function nearbyContinuationIds(options) {
  const origins = communeListOf(options)
    .map((commune) => ({ commune, ...COMMUNE_CENTROIDS[commune] }))
    .filter((o) => Number.isFinite(o.lat) && Number.isFinite(o.lng));
  if (origins.length === 0) return null;

  const exact = buildFilters(options);
  const [{ markers }, { rows: exactRows }] = await Promise.all([
    getMapMarkers(withoutLocationFilters(options), null),
    getPool().query(`SELECT p.id ${FROM_JOINS} WHERE ${exact.whereClause}`, exact.params),
  ]);
  const exactIds = new Set(exactRows.map((r) => Number(r.id)));
  const fromOrigins = (point) => Math.min(...origins.map((o) => distanceKm(o, point)));

  const groups = new Map(); // key -> { km, commune }
  const scored = [];
  for (const marker of markers) {
    const id = Number(marker.id);
    if (exactIds.has(id)) continue;
    const km = fromOrigins(marker);
    if (!Number.isFinite(km) || km > NEARBY_MAX_KM) continue;
    const centroid = marker.commune ? COMMUNE_CENTROIDS[marker.commune] : null;
    const key = centroid ? `c:${marker.commune}` : `l:${id}`;
    if (!groups.has(key)) groups.set(key, { km: centroid ? fromOrigins(centroid) : km, commune: centroid ? marker.commune : null });
    scored.push({ id, key });
  }
  if (scored.length === 0) return null;

  const order = [...groups.entries()].sort((a, b) => a[1].km - b[1].km || a[0].localeCompare(b[0]));
  const rankOf = new Map(order.map(([key], i) => [key, i]));
  scored.sort((a, b) => rankOf.get(a.key) - rankOf.get(b.key) || b.id - a.id);
  const kept = scored.slice(0, CONTINUATION_MAX);

  // The communes the continuation is in, nearest first, for its heading
  // ("Bandalungwa (2 km), Kintambo (3 km)"): centroid to centroid, whole km.
  const originNames = new Set(origins.map((o) => o.commune));
  const places = [];
  for (const [, group] of order) {
    if (!group.commune || originNames.has(group.commune)) continue;
    places.push({ commune: group.commune, km: Math.max(1, Math.round(group.km)) });
    if (places.length === 3) break;
  }

  return { ids: kept.map((s) => s.id), ranks: kept.map((s) => rankOf.get(s.key)), places };
}

/**
 * One page of the endless feed's second part: listings near the searched
 * place that the exact search did not return, nearest commune first and, in
 * each commune, the search's own order (orderByFor). Same public gate as
 * every read (buildFilters puts APPROVED_FILTER first).
 *
 * @returns {Promise<{data: Object[], total: number, places: Array<{commune: string, km: number}>}>}
 */
export async function getNearbyContinuation(options, { offset = 0, limit = LISTINGS_LIMIT_DEFAULT } = {}) {
  const near = await nearbyContinuationIds(options);
  if (!near) return { data: [], total: 0, places: [] };
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || LISTINGS_LIMIT_DEFAULT, 1), LISTINGS_LIMIT_MAX);
  const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
  const f = buildFilters({ ...withoutLocationFilters(options), ids: near.ids });
  const n = f.params.length;
  const { rows } = await getPool().query(
    `SELECT ${SELECT_FIELDS} ${FROM_JOINS} WHERE ${f.whereClause}
     ORDER BY ($${n + 1}::int[])[array_position($${n + 2}::int[], p.id)] ASC, ${orderByFor(options)}
     LIMIT $${n + 3} OFFSET $${n + 4}`,
    [...f.params, near.ranks, near.ids, safeLimit, safeOffset],
  );
  return { data: withAvailabilityBadges(rows), total: near.ids.length, places: near.places };
}

/**
 * When a search finds nothing, the closest honest alternative instead of an
 * empty page. Steps, each kept only if the previous ones still found nothing,
 * and every one taken recorded in `relaxation` so the page says what changed:
 *
 *   1. words the listings do not contain ("meublé", "UPN") are dropped;
 *   2. a quartier widens to its commune;
 *   3. the searched commune(s) give way to the nearest listings, by distance;
 *   4. the budget stretches by 15 %, then 5. one bedroom fewer — each first
 *      at the searched place, then nearby.
 *
 * Purpose (louer/acheter) and property type are never relaxed: a buyer shown
 * rentals, or a flat-hunter shown plots, has not been helped. The engine's
 * WhatsApp matching follows the same rule (`widened: true`).
 */
async function relaxSearch(pool, options) {
  const relaxation = {};
  let current = { ...options };
  const hasPlace = communeListOf(current).length > 0;

  async function exact(opts) {
    const f = buildFilters(opts);
    const { rows } = await pool.query(`SELECT COUNT(*) AS total ${FROM_JOINS} WHERE ${f.whereClause}`, f.params);
    const total = Number.parseInt(rows[0].total, 10);
    return total > 0 ? { whereClause: f.whereClause, params: f.params, total, relaxation, orderIds: null } : null;
  }

  async function nearby(opts) {
    if (!hasPlace) return null;
    const near = await findNearby(opts);
    if (!near) return null;
    const f = buildFilters({ ...withoutLocationFilters(opts), ids: near.ids });
    relaxation.nearby = { origin: near.origin, places: near.places };
    return { whereClause: f.whereClause, params: f.params, total: near.ids.length, relaxation, orderIds: near.ids };
  }

  const tokens = keywordTokens(typeof current.search === 'string' ? current.search : '');
  if (tokens.length > 0) {
    current = { ...current, search: undefined };
    relaxation.keywordsIgnored = tokens;
    const found = await exact(current);
    if (found) return found;
  }

  if (current.quartier && current.commune && !current.radius) {
    relaxation.quartierWidened = { quartier: current.quartier, commune: current.commune };
    current = { ...current, quartier: undefined };
    const found = await exact(current);
    if (found) return found;
  }

  const near = await nearby(current);
  if (near) return near;

  const maxPrice = Number.parseFloat(current.priceMax);
  if (Number.isFinite(maxPrice) && maxPrice > 0) {
    const to = Math.round(maxPrice * (1 + BUDGET_STRETCH));
    relaxation.priceMax = { from: maxPrice, to };
    current = { ...current, priceMax: to };
    const found = (await exact(current)) || (await nearby(current));
    if (found) return found;
  }

  const beds = Number.parseInt(current.bedsMin, 10);
  if (Number.isFinite(beds) && beds >= 2) {
    relaxation.beds = { from: beds, to: beds - 1 };
    current = { ...current, bedsMin: beds - 1 };
    const found = (await exact(current)) || (await nearby(current));
    if (found) return found;
  }

  return null;
}

/**
 * Listings by id, for the local-only Favorites page (`/favoris`): the
 * favorited ids live in the visitor's own localStorage (see lib/favorites.js
 * — there's no accounts backend), so the page needs a way to turn those ids
 * back into real listing data. Same approval filter as everywhere else — a
 * favorited listing that's since been unpublished simply drops out.
 *
 * @param {Array<number|string>} ids
 * @returns {Promise<Object[]>}
 */
export async function getListingsByIds(ids) {
  const numericIds = (ids || [])
    .map((id) => Number.parseInt(id, 10))
    .filter((id) => Number.isFinite(id));

  if (numericIds.length === 0) return [];

  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ${SELECT_FIELDS} ${FROM_JOINS} WHERE ${APPROVED_FILTER} AND p.id = ANY($1) ORDER BY p.created_at DESC`,
    [numericIds],
  );
  return withAvailabilityBadges(rows);
}

/**
 * Every public listing's id and last change, for app/sitemap.js. Same public
 * gate as every other read: a pending or archived listing must not be
 * announced to search engines any more than it is shown to visitors.
 *
 * Also the facts the keyword URL is built from (lib/listingSlug.js), so the
 * sitemap announces the same canonical address the page declares. LEFT JOINs:
 * a listing with no category row is still listed (with a shorter slug).
 *
 * @returns {Promise<Array<{id: number, updatedAt: Date, purpose, beds, parcelle_subtype, quartier, category_name, commune, city_name}>>}
 */
export async function getSitemapListings(limit = 45000) {
  const { rows } = await getPool().query(
    `SELECT p.id, GREATEST(p.created_at, COALESCE(p.updated_at, p.created_at)) AS updated_at,
            p.purpose, p.beds, p.parcelle_subtype, p.quartier, catc.name AS category_name,
            ${COMMUNE_SUBQUERY},
            (SELECT pcc.name FROM property_city_contents pcc WHERE pcc.city_id = p.city_id ORDER BY pcc.language_id DESC LIMIT 1) AS city_name
       FROM properties p
       LEFT JOIN property_category_contents catc ON catc.category_id = p.category_id AND catc.language_id = ${CATEGORY_LANGUAGE_ID}
      WHERE ${APPROVED_FILTER}
      ORDER BY p.id DESC LIMIT $1`,
    [limit],
  );
  return rows.map((row) => ({ ...row, id: Number(row.id), updatedAt: new Date(row.updated_at) }));
}

/**
 * Every public listing, all cities — the site-wide size of the catalogue.
 * (getListings' total is one city's: no `ville` means Kinshasa.)
 */
export async function countLiveListings() {
  const { rows } = await getPool().query(`SELECT COUNT(*)::int AS n FROM properties p WHERE ${APPROVED_FILTER}`);
  return rows[0]?.n || 0;
}

/**
 * How many listings went public in the last `days` days, nationwide — the
 * homepage's "N nouveaux biens cette semaine" (components/Hero.js). Published
 * means what the "Nouveau" badge and the alert sweep mean: the later of
 * creation and approval, under the public gate. A count, never padded.
 *
 * @param {number} [days=7]
 * @returns {Promise<number>}
 */
export async function countListingsPublishedSince(days = 7) {
  const span = Math.min(Math.max(Number.parseInt(days, 10) || 7, 1), 90);
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT COUNT(*) AS n FROM properties p
      WHERE ${APPROVED_FILTER} AND ${PUBLISHED_AT_EXPR} >= NOW() - make_interval(days => $1)`,
    [span],
  );
  return Number.parseInt(rows[0]?.n ?? 0, 10) || 0;
}

/**
 * Approved listings that became public since `since`, newest first — the only
 * candidates the saved-search alert sweep considers (lib/searchAlertSweep.js).
 *
 * "Became public" is the later of creation and the moderation decision: a
 * listing written two days before a moderator approved it is new to every
 * customer on the day it was approved, and ordering on created_at alone would
 * never alert anyone who saved their search in between. `moderated_at` is read
 * through to_jsonb so this still works on a database without that column.
 *
 * @param {{since?: Date|string, limit?: number}} [options]
 * @returns {Promise<Array<{id: number, publishedAt: Date}>>}
 */
export async function getRecentListingIds({ since = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000), limit = 500 } = {}) {
  const sinceDate = new Date(since);
  const parsedLimit = Number.parseInt(limit, 10);
  const boundedLimit = Math.min(Math.max(Number.isFinite(parsedLimit) ? parsedLimit : 500, 1), 2000);
  const publishedAt = `GREATEST(p.created_at, COALESCE(p.moderated_at, p.created_at))`;
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT p.id, ${publishedAt} AS published_at
       FROM properties p
      WHERE ${APPROVED_FILTER} AND ${publishedAt} >= $1
      ORDER BY published_at DESC
      LIMIT $2`,
    [Number.isNaN(sinceDate.getTime()) ? new Date(0).toISOString() : sinceDate.toISOString(), boundedLimit],
  );
  return rows.map((row) => ({ id: Number(row.id), publishedAt: new Date(row.published_at) }));
}

// ---------------------------------------------------------------------------
// Viewport map — GET /api/listings/map, components/ListingsMap.js
// ---------------------------------------------------------------------------

/**
 * `properties.latitude`/`longitude` are TEXT, filled by the engine's
 * publish-time geocoder (services/geocoding.js), the admin editor, and older
 * one-off scripts — and TEXT will hold anything. These expressions read a
 * well-formed decimal and NULL for everything else (an empty string, a
 * pasted "−4,32"), so one malformed value can never turn a bounding-box read
 * into a cast error that takes the whole map down.
 *
 * The engine's migrations/20260916_properties_geo_index.sql indexes EXACTLY
 * these expressions, under the same `status = 1 AND approve_status = 1`
 * predicate. The planner only uses an expression index for an identical
 * expression, so change one and the index silently stops being used —
 * tests/unit/map-viewport.test.js compares the two texts.
 *
 * `[.]`, not a backslash-dot: this is a JS template literal, where a lone
 * backslash is eaten before Postgres ever sees it (see AGENCY_NAME_EXPR).
 */
export const LAT_EXPR = `(CASE WHEN p.latitude ~ '^-?[0-9]+([.][0-9]+)?$' THEN p.latitude::double precision END)`;
export const LNG_EXPR = `(CASE WHEN p.longitude ~ '^-?[0-9]+([.][0-9]+)?$' THEN p.longitude::double precision END)`;

/**
 * Hard ceiling on one map response. Far above what any viewport of Kinshasa
 * holds today; what it guards against is a zoomed-out view at 30k listings.
 * Past it the response says `truncated` and the map asks the visitor to zoom
 * in, rather than shipping megabytes of pins nobody can tell apart.
 */
export const MAP_MARKERS_MAX = 2000;

/** How many unlocated ids a response names, for the console warning. */
const UNLOCATED_IDS_MAX = 50;

// Only what a marker, its hover state and the building drawer need. The
// preview card fetches the full listing through /api/listings?ids= when a pin
// is actually tapped — shipping photos and descriptions for every pin in view
// is exactly the payload this endpoint exists to avoid.
const MARKER_FIELDS = `
  p.id, p.price, p.purpose, p.price_period, p.beds, p.bath, p.quartier, p.listing_status,
  p.parent_building_id, p.building_name, p.verified_at,
  p.development_id, p.unit_label, p.unit_floor,
  (SELECT json_build_object('slug', d.slug, 'name', d.name, 'photo', d.photos[1])
     FROM developments d
    WHERE d.id = p.development_id AND d.status = 1 AND d.approve_status = 1) AS project,
  pc.title, pc.slug, ${PUBLIC_ADDRESS_EXPR} AS address,
  ${LAT_EXPR} AS lat, ${LNG_EXPR} AS lng,
  ${COMMUNE_SUBQUERY}
`;

// The same inner joins as FROM_JOINS, so a map count and a list count for the
// same filters can never disagree. The agent joins are LEFT/LIMIT 1 there and
// change no row count, so they are left out here.
const MARKER_FROM = `
  FROM properties p
  JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = ${CONTENT_LANGUAGE_ID}
  JOIN property_categories cat ON cat.id = p.category_id
  JOIN property_category_contents catc ON catc.category_id = cat.id AND catc.language_id = ${CATEGORY_LANGUAGE_ID}
`;

const LOCATION_FILTER_OPTIONS = ['commune', 'communes', 'quartier', 'radius', 'near'];

function withoutLocationFilters(options) {
  const next = { ...options };
  for (const key of LOCATION_FILTER_OPTIONS) delete next[key];
  return next;
}

/**
 * Every listing matching `options` inside `bounds`, as lightweight markers.
 *
 * With `bounds`, the location filters (commune / quartier / radius) are
 * dropped and the box is the area — see lib/mapViewport.js for why. Every
 * other filter still applies, and so does APPROVED_FILTER, which buildFilters
 * always puts first.
 *
 * Listings with no stored coordinates are read regardless of the box and
 * placed at their commune's centroid (lib/mapViewport.js's
 * resolveMarkerPosition), then kept only if that point is in view. That set
 * shrinks towards zero as the engine geocodes at publish time, which is what
 * keeps reading it unbounded-by-area affordable.
 *
 * @param {Object} options  lib/searchQuery.js's parseListingsSearchParams shape.
 * @param {{south:number, west:number, north:number, east:number}|null} bounds
 * @returns {Promise<{markers: Object[], approximate: number, unlocated: number, unlocatedIds: Array<string|number>, truncated: boolean}>}
 */
/**
 * Several communes chosen ("Ngaliema ou Gombe", no quartier or landmark)
 * stay a filter on the map (2026-12-03, owner review): the visitor picked
 * them, and dropping them for the viewport showed "454 biens sur la carte"
 * beside "83 résultats" in the list. One commune keeps the viewport model
 * above (it opens on the commune, then panning out widens the area).
 */
export function mapKeepsCommunes(options = {}) {
  return communeListOf(options).length > 1 && !options.quartier && !options.near && options.radius !== 'citywide';
}

export async function getMapMarkers(options = {}, bounds = null) {
  const zone = Array.isArray(options.zone) && options.zone.length >= 3 ? options.zone : null;
  const dropPlace = bounds && !mapKeepsCommunes(options);
  const { whereClause, params } = buildFilters(dropPlace ? withoutLocationFilters(options) : options);
  const conditions = [whereClause];
  const values = [...params];

  if (bounds) {
    values.push(bounds.south, bounds.north, bounds.west, bounds.east);
    const [s, n, w, e] = [values.length - 3, values.length - 2, values.length - 1, values.length];
    conditions.push(`(
      (${LAT_EXPR} BETWEEN $${s} AND $${n} AND ${LNG_EXPR} BETWEEN $${w} AND $${e})
      OR ${LAT_EXPR} IS NULL OR ${LNG_EXPR} IS NULL
    )`);
  }

  values.push(MAP_MARKERS_MAX + 1);
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ${MARKER_FIELDS} ${MARKER_FROM} WHERE ${conditions.join(' AND ')}
     ORDER BY p.created_at DESC
     LIMIT $${values.length}`,
    values,
  );

  const truncated = rows.length > MAP_MARKERS_MAX;
  const markers = [];
  const unlocatedIds = [];
  let approximate = 0;
  let unlocated = 0;

  for (const row of rows.slice(0, MAP_MARKERS_MAX)) {
    const position = resolveMarkerPosition(row);
    if (!position) {
      unlocated += 1;
      if (unlocatedIds.length < UNLOCATED_IDS_MAX) unlocatedIds.push(row.id);
      continue;
    }
    if (bounds && !boundsContain(bounds, position)) continue;
    // A zone drawn on the map (options.zone, lib/mapZone.js): only listings
    // whose own coordinates fall inside the shape. One placed at its commune's
    // centre for want of coordinates is not known to be inside, so it is left
    // out rather than claimed.
    if (zone && (position.approximate || !pointInZone(zone, position))) continue;
    if (position.approximate) approximate += 1;

    markers.push({
      id: row.id,
      lat: position.lat,
      lng: position.lng,
      approximate: position.approximate,
      price: row.price,
      purpose: row.purpose,
      price_period: row.price_period,
      beds: row.beds,
      bath: row.bath,
      title: row.title,
      slug: row.slug,
      address: row.address,
      quartier: row.quartier,
      commune: row.commune,
      listing_status: row.listing_status,
      parent_building_id: row.parent_building_id,
      building_name: row.building_name,
      // A developer's unit (lib/projectUnits.js): at the building's own pin,
      // never jittered — the building is publicly marketed at that address.
      exact: row.development_id != null && !position.approximate,
      unit_label: row.unit_label ?? null,
      unit_floor: row.unit_floor ?? null,
      project: row.project || null,
      // "Vérifié par Lukka Place" — a human confirmed the property, never
      // derived. Drawn as a small check in the map pill.
      verified: row.verified_at != null,
    });
  }

  return { markers, approximate, unlocated, unlocatedIds, truncated };
}

/**
 * The area the map should open on when a search names no place: the box
 * around every listing matching `options` (location filters included — this
 * is also the fallback when a named place cannot be geocoded).
 *
 * Two aggregate reads, never a row per listing: stored coordinates by
 * MIN/MAX, and the distinct communes of listings without them, whose
 * centroids widen the box. `extent: null` when nothing matching can be placed.
 *
 * @returns {Promise<{extent: {south:number, west:number, north:number, east:number}|null, total: number}>}
 */
export async function getMapExtent(options = {}) {
  const { whereClause, params } = buildFilters(options);
  const pool = getPool();

  // COUNT(*) FILTER keeps `total` honest (every match), while MIN/MAX only
  // see coordinates inside the searched city — KINSHASA_PROVINCE_ENVELOPE,
  // or another city's own box (lib/cities.js cityEnvelope).
  const searchedCity = searchCityOf(options);
  const env = (searchedCity !== DEFAULT_CITY && cityEnvelope(searchedCity)) || KINSHASA_PROVINCE_ENVELOPE;
  const boxParams = [...params, env.south, env.north, env.west, env.east];
  const [s, n, w, e] = [boxParams.length - 3, boxParams.length - 2, boxParams.length - 1, boxParams.length];
  const inProvince = `${LAT_EXPR} BETWEEN $${s} AND $${n} AND ${LNG_EXPR} BETWEEN $${w} AND $${e}`;

  const [{ rows: boxRows }, { rows: communeRows }] = await Promise.all([
    pool.query(
      `SELECT MIN(${LAT_EXPR}) FILTER (WHERE ${inProvince}) AS south, MAX(${LAT_EXPR}) FILTER (WHERE ${inProvince}) AS north,
              MIN(${LNG_EXPR}) FILTER (WHERE ${inProvince}) AS west, MAX(${LNG_EXPR}) FILTER (WHERE ${inProvince}) AS east,
              COUNT(*) AS total
       ${MARKER_FROM} WHERE ${whereClause}`,
      boxParams,
    ),
    pool.query(
      `SELECT DISTINCT ${COMMUNE_SUBQUERY}
       ${MARKER_FROM} WHERE ${whereClause} AND (${LAT_EXPR} IS NULL OR ${LNG_EXPR} IS NULL)`,
      params,
    ),
  ]);

  const box = boxRows[0] || {};
  const total = Number.parseInt(box.total, 10) || 0;
  const points = [];
  if ([box.south, box.north, box.west, box.east].every((v) => v !== null && v !== undefined)) {
    points.push({ lat: Number(box.south), lng: Number(box.west) }, { lat: Number(box.north), lng: Number(box.east) });
  }
  for (const { commune } of communeRows) {
    const centroid = COMMUNE_CENTROIDS[commune];
    if (centroid) points.push(centroid);
  }

  const valid = points.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (valid.length === 0) return { extent: null, total };

  return {
    extent: {
      south: Math.min(...valid.map((p) => p.lat)),
      north: Math.max(...valid.map((p) => p.lat)),
      west: Math.min(...valid.map((p) => p.lng)),
      east: Math.max(...valid.map((p) => p.lng)),
    },
    total,
  };
}

/**
 * One listing by id, including its full photo gallery — or `null` if it
 * doesn't exist OR isn't approved. The approval filter is repeated here
 * deliberately: a guessed/leaked URL to a pending listing must 404 exactly
 * like it would be absent from the grid, never partially visible.
 *
 * @param {number|string} id
 * @returns {Promise<Object|null>}
 */
/**
 * Communes ranked by how many approved listings they actually have — real,
 * derived data for the sidebar's "popular communes" list, not a fabricated
 * or hand-picked ranking. Communes with zero listings simply don't appear.
 *
 * @param {number} [limit=6]
 * @returns {Promise<Array<{commune: string, count: number}>>}
 */
export async function getPopularCommunes(limit = 6) {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ac.name AS commune, COUNT(*) AS count
     FROM properties p
     JOIN property_amenities pa ON pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)
     JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
     WHERE ${APPROVED_FILTER}
     GROUP BY ac.name
     ORDER BY count DESC, commune ASC
     LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ commune: r.commune, count: Number.parseInt(r.count, 10) }));
}

/**
 * Whether a listing page exists: the same public gate and the same three
 * inner joins as getListingById, so the two never disagree, but no columns.
 * Called by app/(site)/listings/[id]/layout.js ABOVE the page's loading.js,
 * which is what lets a dead listing answer a real 404 instead of a streamed
 * 200 + noindex. Cheap on purpose: prefetching a listing card runs it too.
 */
export async function publicListingExists(id) {
  const numericId = Number.parseInt(id, 10);
  if (!Number.isFinite(numericId)) return false;
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT 1
     FROM properties p
     JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = ${CONTENT_LANGUAGE_ID}
     JOIN property_categories cat ON cat.id = p.category_id
     JOIN property_category_contents catc ON catc.category_id = cat.id AND catc.language_id = ${CATEGORY_LANGUAGE_ID}
     WHERE p.id = $1 AND ${APPROVED_FILTER}
     LIMIT 1`,
    [numericId],
  );
  return rows.length > 0;
}

export async function getListingById(id) {
  const numericId = Number.parseInt(id, 10);
  if (!Number.isFinite(numericId)) return null;

  const pool = getPool();
  // availability_confirmed_at (the "Disponibilité confirmée le …" badge,
  // lib/listingAvailability.js) is in SELECT_FIELDS since 2026-11-09.
  const [{ rows }, lastAgentUpdatedAt] = await Promise.all([
    pool.query(
      `SELECT ${SELECT_FIELDS},
         (to_jsonb(p.development_id) #>> '{}') AS development_id,
         (to_jsonb(p.unit_label) #>> '{}') AS unit_label,
         ${VIDEOS_SQL} AS videos
       ${FROM_JOINS}
       WHERE p.id = $1 AND ${APPROVED_FILTER}`,
      [numericId],
    ),
    readLastAgentUpdatedAt(pool, numericId),
  ]);

  return rows[0] ? { ...rows[0], last_agent_updated_at: lastAgentUpdatedAt } : null;
}

/**
 * properties.last_agent_updated_at ("Mise à jour le …", lib/agentEdits.js),
 * read on its own so the listing page cannot 42703 before the engine's
 * migrations/20261211_listing_agent_updated_at.sql runs: a missing column is
 * just "no date". Fold it into getListingById's SELECT once applied everywhere.
 */
async function readLastAgentUpdatedAt(pool, id) {
  try {
    const { rows } = await pool.query(
      `SELECT p.last_agent_updated_at FROM properties p WHERE p.id = $1 AND ${APPROVED_FILTER}`,
      [id],
    );
    return rows[0]?.last_agent_updated_at ?? null;
  } catch (err) {
    if (err?.code !== '42703') console.warn(`[listings] last_agent_updated_at of #${id}: ${err?.message || err}`);
    return null;
  }
}

const MODERATION_STATUS_FILTERS = {
  pending: 'p.approve_status = 0',
  approved: 'p.approve_status = 1',
  rejected: 'p.approve_status = 2',
};

/**
 * The moderation queue joins LEFT where the public queries join INNER, and
 * this difference is the whole point of it existing separately.
 *
 * FROM_JOINS requires a `property_contents` row at language_id 20, a
 * `property_categories` row, and a `property_category_contents` row at
 * language_id 26. A listing missing any of the three is silently dropped
 * from the result — which for the public site is correct (an unrenderable
 * listing should not appear), but for the moderation queue means the listing
 * becomes invisible and therefore un-approvable AND un-rejectable, with no
 * error surfaced anywhere. It just never shows up.
 *
 * That is not hypothetical: property #152 sat in this blind spot for 47 days
 * with no property_contents row, while the admin queue showed one fewer
 * pending listing than the database actually held. The submitting agent had
 * already been told their listing was published.
 *
 * So the queue shows every row and labels what is missing, letting a human
 * reject a broken submission instead of leaving it stranded. `title` falls
 * back to a marker rather than rendering an empty cell, so the reason a
 * listing looks odd is visible in the UI.
 */
const MODERATION_SELECT_FIELDS = `
  p.id, p.price, p.purpose, p.beds, p.bath, p.area, p.quartier,
  p.currency, p.price_original,
  p.parcelle_subtype, p.units_count, p.reference, p.featured_image,
  p.created_at, p.price_period, p.deposit_months, p.advance_months, p.commission_months, p.listing_status,
  p.parent_building_id, p.building_name,
  p.latitude, p.longitude,
  -- So the moderation detail page can show whether this listing is already
  -- verified, and by whom, rather than offering a stamp button blind.
  p.verified_at, p.verified_by,
  COALESCE(pc.title, '[Contenu manquant]') AS title,
  pc.slug, pc.address, pc.description,
  catc.name AS category_name,
  -- Commercial-space specs (lib/commercialSpaces.js) as one jsonb, read
  -- through to_jsonb so a database without the columns yields nulls rather
  -- than a 42703; cat.type says whether the category is commercial at all.
  jsonb_build_object(
     'office_count', p.office_count, 'floor_level', p.floor_level,
     'road_frontage', p.road_frontage, 'truck_access', p.truck_access) AS commercial_specs,
  cat.type AS category_type,
  ${DETAILS_SQL} AS listing_details,
  (pc.id IS NULL) AS missing_content,
  (catc.id IS NULL) AS missing_category,
  a.id AS agent_id, a.image AS agency_logo_url, ${AGENCY_NAME_EXPR}, a.phone AS agent_phone,
  ${COMMUNE_SUBQUERY},
  ${GALLERY_SUBQUERY}
`;

const MODERATION_FROM_JOINS = `
  FROM properties p
  LEFT JOIN property_contents pc ON pc.property_id = p.id AND pc.language_id = ${CONTENT_LANGUAGE_ID}
  LEFT JOIN property_categories cat ON cat.id = p.category_id
  LEFT JOIN property_category_contents catc ON catc.category_id = cat.id AND catc.language_id = ${CATEGORY_LANGUAGE_ID}
  LEFT JOIN agents a ON a.id = p.agent_id
  ${AGENT_INFOS_JOIN}
`;

/**
 * Admin-only: every listing at a given moderation status, regardless of
 * `status`/`approve_status`. This is intentionally the one query in this
 * file that does NOT apply APPROVED_FILTER — callers must only ever reach it
 * from behind the /admin password gate (see middleware.js), never from a
 * public-facing page.
 *
 * @param {'pending'|'approved'|'rejected'} [status='pending']
 * @returns {Promise<Array<object>>}
 */
export async function getListingsForModeration(status = 'pending', { limit = 50 } = {}) {
  const filter = MODERATION_STATUS_FILTERS[status] ?? MODERATION_STATUS_FILTERS.pending;
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT ${MODERATION_SELECT_FIELDS}
     ${MODERATION_FROM_JOINS}
     WHERE ${filter}
     ORDER BY p.created_at DESC
     LIMIT $1`,
    [limit],
  );
  return rows;
}

/**
 * One showcase tile per commune: its real approved-listing count, plus the
 * photo of its most recent approved listing.
 *
 * The image is a genuine property in that commune — not stock, and not a
 * photo of somewhere else captioned as that commune. That distinction is
 * what keeps this inside CLAUDE.md's no-fabricated-data rule; the previous
 * implementation used flat CSS gradients precisely because no commune
 * photography existed, and this is the honest way to get real imagery in.
 *
 * Communes whose latest listing has no usable photo come back with
 * `image: null` and the caller falls back to the typographic treatment.
 *
 * @param {number} [limit=6]
 * @returns {Promise<Array<{commune: string, count: number, image: string|null}>>}
 */
export async function getCommuneShowcase(limit = 6) {
  const pool = getPool();
  const { rows } = await pool.query(
    `WITH tagged AS (
       SELECT ac.name AS commune, p.id, p.featured_image, p.created_at
       FROM properties p
       JOIN property_amenities pa ON pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)
       JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
       WHERE ${APPROVED_FILTER}
     ),
     ranked AS (
       SELECT
         commune,
         featured_image,
         COUNT(*) OVER (PARTITION BY commune) AS listing_count,
         ROW_NUMBER() OVER (PARTITION BY commune ORDER BY created_at DESC, id DESC) AS rn
       FROM tagged
     )
     SELECT commune, listing_count, featured_image
     FROM ranked
     WHERE rn = 1
     ORDER BY listing_count DESC, commune ASC
     LIMIT $1`,
    [limit],
  );

  return rows.map((r) => ({
    commune: r.commune,
    count: Number.parseInt(r.listing_count, 10),
    image: r.featured_image || null,
  }));
}

/**
 * Which property types actually have approved listings right now, with real
 * counts — so the filter bar never offers an option that returns zero.
 *
 * This replaces a hardcoded option list. Two things made that list wrong:
 * only 'Appartement' and 'Maison' have approved rows today, and the values
 * are capitalised in the database while the filter compared lowercase, so
 * the one category anybody would pick matched nothing.
 *
 * 'parcelle' is not a category — it is `parcelle_subtype IS NOT NULL`, the
 * precise signal that a listing went through the parcelle classification
 * path — so it is counted separately and prepended when non-empty.
 *
 * @returns {Promise<Array<{value: string, label: string, count: number}>>}
 */
/**
 * The real current highest approved-listing price — feeds FilterBar.js's
 * price slider ceiling, which was a fixed $500,000 UI constant with no
 * relationship to actual inventory ("there's no live min/max-price
 * aggregate query today"). Same principle as getPropertyTypeFacets(): don't
 * hardcode a bound the database can just answer. Typing a value above the
 * ceiling into the Max input still filters correctly either way — this only
 * changes where the slider's own top end sits.
 *
 * @returns {Promise<{maxPrice: number|null}>} null when there are no
 *   approved listings with a price at all (a genuinely empty catalog),
 *   never a fabricated fallback number.
 */
export async function getPriceRange() {
  const pool = getPool();
  const { rows } = await pool.query(
    `SELECT MAX(p.price) AS max_price ${FROM_JOINS} WHERE ${APPROVED_FILTER} AND p.price IS NOT NULL`,
  );
  const maxPrice = Number.parseFloat(rows[0]?.max_price);
  return { maxPrice: Number.isFinite(maxPrice) && maxPrice > 0 ? maxPrice : null };
}

/**
 * Semantically similar approved listings, via pgvector cosine distance
 * (`<=>`) against the target listing's own stored embedding
 * (services/embeddings.js, engine repo — written on every publish since the
 * pgvector groundwork landed, backfilled for older rows by
 * scripts/backfill-embeddings.js). Confirmed live against production: every
 * currently-approved listing has a real, non-null embedding.
 *
 * The target's own embedding is resolved inside the query (a non-correlated
 * scalar subquery, computed once) rather than round-tripped through JS —
 * simpler than pulling the vector out, reformatting it, and passing it back
 * as a bind param. Returns [] rather than throwing when the target has no
 * embedding yet (a future listing synced through an OPENAI_API_KEY outage),
 * so the caller can fall back to the existing commune-based related rail.
 *
 * @param {number|string} id
 * @param {number} [limit=6]
 * @returns {Promise<Object[]>}
 */
export async function getSimilarListings(id, limit = 6) {
  const numericId = Number.parseInt(id, 10);
  if (!Number.isFinite(numericId)) return [];

  // Same rent / sale, same rent period, price within the band of
  // lib/similarSearch.js — text similarity ranks only what passes those.
  // Before, an $800 / month flat showed a $1,000,000 building for sale
  // (listing 653). A listing with no price keeps the purpose rule only.
  //
  // Spread across agencies (2026-11-29): the query draws the closest
  // SIMILAR_CANDIDATE_POOL that pass those rules, and pickDiverseSimilar
  // keeps one per agency, the page's own agency last (lib/similarSearch.js).
  const pool = getPool();
  const { rows } = await pool.query(
    `WITH src AS (
       SELECT embedding, purpose, price, price_period, agent_id,
              (SELECT sa.vendor_id FROM agents sa WHERE sa.id = properties.agent_id) AS vendor_id
         FROM properties WHERE id = $1)
     SELECT ${SELECT_FIELDS}, a.vendor_id AS similar_vendor_id,
            src.agent_id AS similar_source_agent_id, src.vendor_id AS similar_source_vendor_id
     ${FROM_JOINS}
     CROSS JOIN src
     WHERE ${APPROVED_FILTER} AND p.id <> $1 AND p.embedding IS NOT NULL
       AND src.embedding IS NOT NULL
       AND p.purpose IS NOT DISTINCT FROM src.purpose
       AND (src.purpose IS DISTINCT FROM 'rent'
            OR COALESCE(NULLIF(p.price_period, ''), 'mois') = COALESCE(NULLIF(src.price_period, ''), 'mois'))
       AND (COALESCE(src.price, 0) <= 0
            OR p.price BETWEEN src.price * $3 AND src.price * $4)
     ORDER BY p.embedding <=> src.embedding
     LIMIT $2`,
    [numericId, Math.max(limit, SIMILAR_CANDIDATE_POOL), SIMILAR_PRICE_LOW, SIMILAR_PRICE_HIGH],
  );
  const first = rows[0] || {};
  const picked = pickDiverseSimilar(rows, {
    sourceVendorId: first.similar_source_vendor_id ?? null,
    sourceAgentId: first.similar_source_agent_id ?? null,
    limit,
  });
  return withAvailabilityBadges(picked);
}

export async function getPropertyTypeFacets({ city = null } = {}) {
  const pool = getPool();

  // With a city, the counts are that city's — the same rule the /listings
  // feed applies (cityClause), so a chip's number is the page it opens. With
  // none (the homepage, whose search starts on "Toutes les villes"), national.
  const cityParams = [];
  const cityWhere = city ? ` AND ${cityClause(city, cityParams)}` : '';
  const villaParams = [...cityParams];
  const villaClause = categoryAliasClause('villa', villaParams);
  const [categories, parcelle, villa] = await Promise.all([
    pool.query(
      `SELECT catc.name AS label, LOWER(MIN(cat.type)) AS category_type, COUNT(*) AS n
       ${FROM_JOINS}
       WHERE ${APPROVED_FILTER}${cityWhere}
       GROUP BY catc.name
       ORDER BY n DESC, label ASC`,
      cityParams,
    ),
    pool.query(
      `SELECT COUNT(*) AS n
       ${FROM_JOINS}
       WHERE ${APPROVED_FILTER}${cityWhere} AND p.parcelle_subtype IS NOT NULL`,
      cityParams,
    ),
    pool.query(`SELECT COUNT(*) AS n ${FROM_JOINS} WHERE ${APPROVED_FILTER}${cityWhere} AND ${villaClause}`, villaParams),
  ]);

  const facets = categories.rows.map((r) => ({
    value: r.label.toLowerCase(),
    label: r.label,
    count: Number.parseInt(r.n, 10),
    group: r.category_type === 'commercial' ? 'commercial' : 'residential',
  }));

  // "Locaux commerciaux": every commercial category at once (offices, shops,
  // warehouses), the entry point for someone who wants a place to work rather
  // than a particular kind. Offered only when it says something the single
  // types do not — two or more commercial categories with listings — so the
  // list never shows "Boutique (3)" next to "Locaux commerciaux (3)".
  const commercial = facets.filter((f) => f.group === 'commercial');
  if (commercial.length >= 2) {
    facets.push({
      value: COMMERCIAL_FILTER_VALUE,
      label: 'Locaux commerciaux',
      labelKey: 'listings.typePlurals.commercial',
      count: commercial.reduce((sum, f) => sum + f.count, 0),
      group: 'commercial',
      umbrella: true,
    });
  }

  // Villa: the Villa category plus the villas filed before it existed
  // (CATEGORY_ALIASES) — an overlay like Parcelle, so it can re-count a
  // Maison. Replaces the bare category row, which would undercount.
  const villaCount = Number.parseInt(villa.rows[0]?.n ?? 0, 10);
  const villaRow = facets.findIndex((f) => f.value === 'villa');
  if (villaRow !== -1) facets.splice(villaRow, 1);
  if (villaCount > 0) facets.push({ value: 'villa', label: 'Villa', count: villaCount, group: 'residential', overlay: true });

  const parcelleCount = Number.parseInt(parcelle.rows[0].n, 10);
  if (parcelleCount > 0) {
    facets.unshift({ value: 'parcelle', label: 'Parcelle', count: parcelleCount });
  }

  return facets;
}

/**
 * Market figures for a landing page (/location/appartements/gombe), from the
 * same filters and approval gate getListings applies — so the numbers
 * describe exactly the listings on the page, never a wider set.
 *
 * Rents are compared per month: a yearly rent is left out of the price
 * figures rather than divided (the agent stated a yearly figure; dividing it
 * would print a monthly price nobody quoted). `pricedCount` says how many
 * listings the price figures rest on, so the page can suppress a median
 * drawn from too few.
 *
 * @param {object} options Same filter options as getListings.
 */
export async function getListingStats(options = {}) {
  const { whereClause, params } = buildFilters(options);
  const priced = `p.price > 0 AND (p.purpose <> 'rent' OR p.price_period IS DISTINCT FROM 'an') AND COALESCE(p.price_period, '') NOT IN ('jour', 'semaine')`;
  const pool = getPool();
  const [{ rows }, { rows: quartierRows }] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) AS total,
         COUNT(*) FILTER (WHERE ${priced}) AS priced_count,
         MIN(p.price) FILTER (WHERE ${priced}) AS price_min,
         MAX(p.price) FILTER (WHERE ${priced}) AS price_max,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY p.price) FILTER (WHERE ${priced}) AS price_median,
         COUNT(p.deposit_months) AS deposit_count,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY p.deposit_months) FILTER (WHERE p.deposit_months IS NOT NULL) AS deposit_median,
         MIN(p.beds) FILTER (WHERE p.beds > 0) AS beds_min,
         MAX(p.beds) FILTER (WHERE p.beds > 0) AS beds_max
       ${FROM_JOINS} WHERE ${whereClause}`,
      params,
    ),
    pool.query(
      `SELECT p.quartier, COUNT(*) AS n
       ${FROM_JOINS} WHERE ${whereClause} AND COALESCE(TRIM(p.quartier), '') <> ''
       GROUP BY p.quartier ORDER BY n DESC, p.quartier ASC LIMIT 8`,
      params,
    ),
  ]);
  const r = rows[0] || {};
  const num = (v) => (v == null ? null : Number(v));
  return {
    total: Number(r.total || 0),
    pricedCount: Number(r.priced_count || 0),
    priceMin: num(r.price_min),
    priceMax: num(r.price_max),
    priceMedian: num(r.price_median),
    depositCount: Number(r.deposit_count || 0),
    depositMedian: num(r.deposit_median),
    bedsMin: num(r.beds_min),
    bedsMax: num(r.beds_max),
    quartiers: quartierRows.map((q) => ({ name: q.quartier, count: Number(q.n) })),
  };
}

/**
 * Every (commune, purpose, property type) combination that has approved
 * listings, with counts — the landing pages' link graph and the sitemap are
 * built from this, so neither ever points at an empty page. `commune` is NULL
 * for an untagged listing; `propertyType` is the lowercased category name,
 * the same value getListings filters on. Parcelle is a separate axis
 * (`parcelle_subtype`), counted in its own rows with propertyType 'parcelle'.
 */
/**
 * Per facet row, how many listings rent at or under each RENT_BUDGETS amount
 * a month (lib/rentBudget.js) — what the budget landing pages, their "Par
 * budget" links and the sitemap count. NULL monthly amounts (sale, short stay,
 * no price) count in no band.
 */
const BUDGET_COLUMNS = RENT_BUDGETS.map((amount) => `,
         COUNT(*) FILTER (WHERE ${monthlyRentSql('p')} <= ${Number(amount)}) AS b${Number(amount)}`).join('');

function budgetsOf(row) {
  return Object.fromEntries(RENT_BUDGETS.map((amount) => [amount, Number(row[`b${amount}`] || 0)]));
}

export async function getSeoFacets() {
  const pool = getPool();
  const communeExpr = `(
    SELECT ac.name FROM property_amenities pa
    JOIN amenity_contents ac ON ac.amenity_id = pa.amenity_id AND ac.language_id = ${CONTENT_LANGUAGE_ID}
    WHERE pa.property_id = p.id AND pa.amenity_id IN (SELECT amenity_id FROM location_communes)
    LIMIT 1
  )`;
  const [{ rows }, { rows: parcelleRows }, { rows: commercialRows }] = await Promise.all([
    pool.query(
      `SELECT ${communeExpr} AS commune, p.purpose, LOWER(catc.name) AS property_type, COUNT(*) AS n${BUDGET_COLUMNS}
       ${FROM_JOINS} WHERE ${APPROVED_FILTER}
       GROUP BY 1, 2, 3`,
    ),
    pool.query(
      `SELECT ${communeExpr} AS commune, p.purpose, COUNT(*) AS n${BUDGET_COLUMNS}
       ${FROM_JOINS} WHERE ${APPROVED_FILTER} AND p.parcelle_subtype IS NOT NULL
       GROUP BY 1, 2`,
    ),
    // "Locaux commerciaux" (/location/locaux-commerciaux): every commercial
    // category together, a second axis like parcelle.
    pool.query(
      `SELECT ${communeExpr} AS commune, p.purpose, COUNT(*) AS n${BUDGET_COLUMNS}
       ${FROM_JOINS} WHERE ${APPROVED_FILTER} AND LOWER(cat.type) = 'commercial'
       GROUP BY 1, 2`,
    ),
  ]);
  return [
    ...rows.map((r) => ({ commune: r.commune || null, purpose: r.purpose, propertyType: r.property_type, count: Number(r.n), budgets: budgetsOf(r) })),
    ...parcelleRows.map((r) => ({ commune: r.commune || null, purpose: r.purpose, propertyType: 'parcelle', count: Number(r.n), budgets: budgetsOf(r) })),
    ...commercialRows.map((r) => ({ commune: r.commune || null, purpose: r.purpose, propertyType: COMMERCIAL_FILTER_VALUE, count: Number(r.n), budgets: budgetsOf(r) })),
  ];
}
