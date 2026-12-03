import 'server-only';
import { getPool } from './db';
import { memo } from './memo';
import { getListings, getListingsByIds } from './listings';
import { NOT_TEST_LISTING_SQL } from './marketExclusions';
import { VIDEO_COUNT_SQL } from './listingVideos';
import { communeSlug } from './seoPages';
import { BLENDED_GUIDES_SQL, queryPriceGuides } from './marketGuide';
import { ALL_CITIES } from './cities';
import { memo } from './memo';

/**
 * Things to browse for fun (growth plan items 27–31): the listing of the day,
 * "Combien coûte… ?" price pages, themed collections, the video feed and the
 * monthly Lukka Index. Every figure is computed from public listings (the
 * `status = 1 AND approve_status = 1` gate) or from the monthly market
 * snapshots; a page with too little behind it does not exist rather than
 * printing a thin number. Reads never throw: an empty answer hides the
 * section.
 */

const MISSING = new Set(['42P01', '42703']);
/** Below this, no median is published — the market-data rule (lib/marketBenchmarks.js). */
export const MIN_PRICE_SAMPLE = 5;

const kinshasaDay = (now = new Date()) => new Date(now.getTime() + 60 * 60 * 1000).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// 27. Bien du jour
// ---------------------------------------------------------------------------

/**
 * A live listing with at least 3 photos, chosen the same way all day: the
 * team's pick for the day when there is one and it is still public, else a
 * deterministic draw (md5 of the day and the id) among listings published in
 * the last 120 days, else among all.
 */
export const AUTO_PICK_SQL = `
  SELECT p.id
    FROM properties p
   WHERE p.status = 1 AND p.approve_status = 1
     AND COALESCE(p.listing_status, 'active') = 'active'
     AND p.development_id IS NULL
     AND (SELECT COUNT(*) FROM property_slider_images psi WHERE psi.property_id = p.id) >= 3
     AND ${NOT_TEST_LISTING_SQL}
     AND ($2::boolean = false OR p.created_at >= NOW() - INTERVAL '120 days')
   ORDER BY md5($1 || ':' || p.id::text)
   LIMIT 1
`;

/** @returns {Promise<{day: string, listing: object, picked: boolean}|null>} */
export async function getListingOfTheDay({ now = new Date() } = {}) {
  const day = kinshasaDay(now);
  const pool = getPool();
  try {
    let picked = null;
    try {
      const { rows } = await pool.query('SELECT property_id FROM featured_listing_days WHERE day = $1::date', [day]);
      picked = rows[0]?.property_id ?? null;
    } catch (err) {
      if (!MISSING.has(err?.code)) throw err;
    }
    if (picked) {
      const [listing] = await getListingsByIds([picked]);
      if (listing) return { day, listing, picked: true };
    }
    for (const recent of [true, false]) {
      const { rows } = await pool.query(AUTO_PICK_SQL, [day, recent]);
      if (rows[0]) {
        const [listing] = await getListingsByIds([rows[0].id]);
        if (listing) return { day, listing, picked: false };
      }
    }
    return null;
  } catch (err) {
    console.error(`[bien-du-jour] ${err.message}`);
    return null;
  }
}

/** The team's pick for a day (replaces any earlier pick for that day). */
export async function setListingOfTheDay({ day, propertyId, by }) {
  const [listing] = await getListingsByIds([propertyId]);
  if (!listing) return false;
  await getPool().query(
    `INSERT INTO featured_listing_days (day, property_id, picked_by) VALUES ($1::date, $2, $3)
     ON CONFLICT (day) DO UPDATE SET property_id = EXCLUDED.property_id, picked_by = EXCLUDED.picked_by, created_at = NOW()`,
    [day, propertyId, by],
  );
  return true;
}

// ---------------------------------------------------------------------------
// 28. "Combien coûte un 2 chambres à Gombe ?"
// ---------------------------------------------------------------------------

/**
 * Monthly asking rents of LONG-TERM rentals per commune and bedroom count
 * (1–5), with the quartiles: Lukka Place's public listings blended with the
 * asking prices seen elsewhere in 2026 (lib/marketGuide.js has the rules and
 * the de-duplication). Yearly rents ÷ 12, short-term rents and furnished
 * homes left out, `price > 0` only, test agencies out. Only groups with
 * MIN_PRICE_SAMPLE listings after de-duplication are returned.
 */
export const PRICE_GUIDES_SQL = BLENDED_GUIDES_SQL;

/** `2-chambres-gombe` ↔ { beds: 2, commune: 'Gombe' }. */
export function priceGuideSlug({ beds, commune }) {
  return `${beds}-chambre${beds > 1 ? 's' : ''}-${communeSlug(commune)}`;
}

/** The page's question: one bedroom reads in the singular. */
export function priceQuestion(t, { beds, commune }) {
  return beds === 1
    ? t('home.prices.questionOne', { commune })
    : t('home.prices.question', { beds, commune });
}

async function loadPriceGuides() {
  const rows = await queryPriceGuides(MIN_PRICE_SAMPLE);
  return rows.map((row) => ({
    commune: row.commune,
    beds: row.beds,
    listings: row.listings,
    // Of `listings`, how many are Lukka Place's own (the "see the
    // listings" link shows only those); the rest were seen elsewhere.
    lukkaListings: row.lukka_listings ?? row.listings,
    sources: row.sources || {},
    median: Math.round(row.median),
    p25: Math.round(row.p25),
    p75: Math.round(row.p75),
    // 'YYYY-MM-DD', the newest data behind the figure (lib/marketGuide.js
    // UPDATED_ON_SQL) — the page's "Mis à jour le"; null when unknown.
    updatedOn: typeof row.updated_on === 'string' ? row.updated_on : null,
    slug: priceGuideSlug(row),
  }));
}

export async function getPriceGuides() {
  try {
    return await loadPriceGuides();
  } catch (err) {
    console.error(`[price-guides] ${err.message}`);
    return [];
  }
}

/**
 * The guides, five minutes old at most (lib/memo.js), for the pages that
 * only LINK to them on every view: the listing page, the landing pages and
 * the guide pages themselves. The blended query is not free, and the data
 * behind it moves nightly and on approvals. A failed read is not kept.
 */
export const PRICE_GUIDES_TTL_MS = 5 * 60_000;

export async function cachedPriceGuides() {
  try {
    return await memo('price-guides', PRICE_GUIDES_TTL_MS, loadPriceGuides);
  } catch (err) {
    console.error(`[price-guides] ${err.message}`);
    return [];
  }
}

/**
 * getPriceGuides, five minutes old at most: every listing page links to its
 * price page (components/listings/ListingExploreLinks.js) and each price page
 * links to its neighbours, so the read would otherwise run per page view. The
 * medians move with the monthly snapshots and new listings, not by the minute.
 */
export const cachedPriceGuides = () => memo('price-guides', 5 * 60_000, getPriceGuides);

export async function getPriceGuide(slug) {
  const guides = await cachedPriceGuides();
  return guides.find((guide) => guide.slug === slug) || null;
}

// ---------------------------------------------------------------------------
// 29. Themed collections
// ---------------------------------------------------------------------------

/**
 * Each collection is a real search (the same getListings every page uses),
 * so a collection and its "voir tout" link agree. Nationwide. A collection
 * with fewer than MIN_COLLECTION listings is not shown.
 */
export const MIN_COLLECTION = 3;

export const COLLECTIONS = [
  { slug: 'villas', titleKey: 'home.collections.villas', filters: { propertyType: 'villa' }, href: '/listings?property_type=villa&ville=toutes' },
  { slug: 'moins-de-300', titleKey: 'home.collections.under300', filters: { transactionType: 'location', priceMax: 300, leaseTerm: 'long' }, href: '/listings?transaction_type=location&price_max=300&lease_term=long&ville=toutes' },
  { slug: 'avec-piscine', titleKey: 'home.collections.pool', filters: { amenities: ['pool'] }, href: '/listings?amenities=pool&ville=toutes' },
  { slug: 'courte-duree', titleKey: 'home.collections.shortStay', filters: { leaseTerm: 'short' }, href: '/listings?lease_term=short&ville=toutes' },
  { slug: 'nouveaux', titleKey: 'home.collections.fresh', filters: { sort: 'newest' }, freshOnly: true, href: '/listings?sort=newest&ville=toutes' },
];

export function findCollection(slug) {
  return COLLECTIONS.find((collection) => collection.slug === slug) || null;
}

/** @returns {Promise<{total: number, listings: object[]}>} */
export async function getCollectionListings(collection, { limit = 24 } = {}) {
  try {
    const result = await getListings({ ...collection.filters, ville: ALL_CITIES, limit: collection.freshOnly ? 48 : limit });
    let listings = result.data || [];
    if (collection.freshOnly) listings = listings.filter((listing) => listing.is_fresh).slice(0, limit);
    return { total: collection.freshOnly ? listings.length : Number(result.total || 0), listings };
  } catch (err) {
    console.error(`[collections] ${collection.slug}: ${err.message}`);
    return { total: 0, listings: [] };
  }
}

/** Every collection with its count and cover photo, those with enough listings only. */
export async function getCollectionTiles() {
  const results = await Promise.all(COLLECTIONS.map(async (collection) => {
    const { total, listings } = await getCollectionListings(collection, { limit: 1 });
    return { ...collection, total, cover: listings[0] || null };
  }));
  return results.filter((tile) => tile.total >= MIN_COLLECTION);
}

// ---------------------------------------------------------------------------
// 30. Video feed
// ---------------------------------------------------------------------------

/** The feed exists only from this many listings with a video. */
export const MIN_VIDEO_LISTINGS = 3;

export const VIDEO_LISTINGS_SQL = `
  SELECT p.id, p.videos AS videos
    FROM properties p
   WHERE p.status = 1 AND p.approve_status = 1
     AND COALESCE(p.listing_status, 'active') = 'active'
     AND ${VIDEO_COUNT_SQL} > 0
     AND ${NOT_TEST_LISTING_SQL}
   ORDER BY p.created_at DESC
   LIMIT $1
`;

/** @returns {Promise<object[]>} public listings with a video, newest first (full rows). */
export async function getVideoListings({ limit = 30 } = {}) {
  try {
    const { rows } = await getPool().query(VIDEO_LISTINGS_SQL, [limit]);
    if (rows.length < MIN_VIDEO_LISTINGS) return [];
    const listings = await getListingsByIds(rows.map((row) => row.id));
    const byId = new Map(rows.map((row, index) => [Number(row.id), { index, videos: row.videos }]));
    // The card readers do not select `videos`; this query did.
    return listings
      .map((listing) => ({ ...listing, videos: byId.get(Number(listing.id))?.videos ?? null }))
      .sort((a, b) => byId.get(Number(a.id)).index - byId.get(Number(b.id)).index);
  } catch (err) {
    console.error(`[video-feed] ${err.message}`);
    return [];
  }
}

// ---------------------------------------------------------------------------
// 31. Lukka Index
// ---------------------------------------------------------------------------

/**
 * Median asking rent per commune for the latest snapshot month and the one
 * before (market_snapshots_monthly, written once a month by the engine and
 * never rewritten). A commune is listed only when the latest month has
 * MIN_PRICE_SAMPLE asks; a change is only computed when the earlier month had
 * as many too.
 */
export const LUKKA_INDEX_SQL = `
  WITH months AS (
    SELECT DISTINCT month FROM market_snapshots_monthly
     WHERE purpose = 'rent' AND category_id = -1 AND beds_bucket = 'all'
     ORDER BY month DESC LIMIT 2
  )
  SELECT to_char(s.month, 'YYYY-MM-DD') AS month, s.commune, s.median_ask::float AS median, s.ask_sample, s.active_count
    FROM market_snapshots_monthly s
    JOIN months m ON m.month = s.month
   WHERE s.purpose = 'rent' AND s.category_id = -1 AND s.beds_bucket = 'all'
`;

export async function getLukkaIndex() {
  try {
    const { rows } = await getPool().query(LUKKA_INDEX_SQL);
    const months = [...new Set(rows.map((row) => row.month))].sort().reverse();
    if (!months.length) return null;
    const [latest, previous] = months;
    const before = new Map(rows.filter((row) => row.month === previous).map((row) => [row.commune, row]));
    const communes = rows
      .filter((row) => row.month === latest && row.ask_sample >= MIN_PRICE_SAMPLE && row.median != null)
      .map((row) => {
        const old = before.get(row.commune);
        const comparable = old && old.ask_sample >= MIN_PRICE_SAMPLE && old.median > 0;
        return {
          commune: row.commune,
          median: Math.round(row.median),
          sample: row.ask_sample,
          previous: comparable ? Math.round(old.median) : null,
          changePct: comparable ? Math.round(((row.median - old.median) / old.median) * 1000) / 10 : null,
        };
      })
      .sort((a, b) => b.median - a.median);
    return { month: latest, previousMonth: previous || null, communes };
  } catch (err) {
    if (!MISSING.has(err?.code)) console.error(`[lukka-index] ${err.message}`);
    return null;
  }
}

export { kinshasaDay };
