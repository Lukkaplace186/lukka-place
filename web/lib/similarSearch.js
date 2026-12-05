/**
 * What "similar to this listing" means, in one place, for the two things
 * that use it: the "Biens similaires" rail (lib/listings.js
 * getSimilarListings and the listing page's fallbacks) and the
 * "M'alerter des biens similaires" button (components/SimilarAlertButton.js).
 *
 * Same rent / sale, same rent period, and a price within a band around the
 * listing's own. Before this the rail was ranked by text similarity alone,
 * so an $800 / month flat showed a $1,000,000 building for sale beside it
 * (listing 653, 2026-11-04).
 *
 * Pure: no database, no React.
 */

/** The rail's price band: 70 % to 130 % of the listing's price. */
export const SIMILAR_PRICE_LOW = 0.7;
export const SIMILAR_PRICE_HIGH = 1.3;

/** The alert's band is the same; kept as one pair so the two never differ. */
export function similarPriceRange(price) {
  const value = Number(price);
  if (!Number.isFinite(value) || value <= 0) return null;
  return {
    min: Math.floor(value * SIMILAR_PRICE_LOW),
    max: Math.ceil(value * SIMILAR_PRICE_HIGH),
  };
}

const PURPOSE_TO_TRANSACTION = { rent: 'location', sale: 'vente' };

/** /listings' transaction_type for a listing's purpose ('rent' → 'location'), else null. */
export function transactionTypeOfPurpose(purpose) {
  return PURPOSE_TO_TRANSACTION[purpose] || null;
}

/**
 * The /listings query an alert for listings like this one saves.
 *
 * Only criteria the listing actually states: no commune → no commune, no
 * bedrooms → no bedroom floor. A rent quoted per day / week / year gets no
 * price band (the alert sweep compares monthly figures) but keeps the lease
 * term for a short stay. Returns null when there is nothing to search on
 * beyond "everything", since an alert on the whole catalogue is not an alert
 * for similar listings.
 *
 * @param {{purpose?: string, commune?: string, city_name?: string, category_name?: string,
 *   beds?: number|string, price?: number|string, price_period?: string}} listing
 *   a row from lib/listings.js (SELECT_FIELDS).
 * @returns {string|null} a query string without the leading "?"
 */
export function similarAlertQuery(listing) {
  if (!listing) return null;
  const params = new URLSearchParams();
  const transaction = PURPOSE_TO_TRANSACTION[listing.purpose];
  if (!transaction) return null;
  params.set('transaction_type', transaction);

  const city = String(listing.city_name || '').trim();
  if (city && city.toLowerCase() !== 'kinshasa') params.set('ville', city);

  const commune = String(listing.commune || '').trim();
  if (commune) params.set('commune', commune);

  // /listings' property_type is the lowercased category name (FilterBar's
  // facets, lib/listings.js buildFilters).
  const type = String(listing.category_name || '').trim().toLowerCase();
  if (type) params.set('property_type', type);

  const beds = Number.parseInt(listing.beds, 10);
  if (Number.isFinite(beds) && beds > 0) params.set('beds_min', String(beds));

  const period = String(listing.price_period || '').trim();
  const shortStay = period === 'jour' || period === 'semaine';
  const monthlyOrSale = listing.purpose === 'sale' || !period || period === 'mois';
  if (shortStay) params.set('lease_term', 'short');
  if (monthlyOrSale) {
    const range = similarPriceRange(listing.price);
    if (range) {
      params.set('price_min', String(range.min));
      params.set('price_max', String(range.max));
    }
  }

  // transaction_type alone is the whole rent (or sale) catalogue.
  if ([...params.keys()].length <= 1) return null;
  return params.toString();
}

/**
 * How many close matches the rail draws from before spreading them across
 * agencies (2026-11-29). The rail shows 6; 30 leaves room for one card per
 * agency without reaching listings that are no longer similar.
 */
export const SIMILAR_CANDIDATE_POOL = 30;

/** The agency a candidate belongs to: its vendor, else its agent, else itself. */
function agencyKey(row) {
  if (row.similar_vendor_id != null) return `v:${row.similar_vendor_id}`;
  if (row.agent_id != null) return `a:${row.agent_id}`;
  return `l:${row.id}`;
}

/**
 * "Biens similaires" spread across agencies (2026-11-29, owner: contacts
 * were concentrated on a few agencies). On the ten most-contacted listings
 * the rail showed only five agencies, and up to 4 of its 6 cards came from
 * the agency whose page it was, so a customer who kept browsing only ever
 * met those agencies.
 *
 * `candidates` arrive closest first and have already passed the similarity
 * rules (purpose, rent period, price band). The pick keeps that order and
 * never adds a listing that failed them:
 *   1. the closest listing of each OTHER agency, one per agency;
 *   2. if that leaves the rail short, the remaining candidates closest first
 *      (an agency's second listing, then the page's own agency's).
 * So the page's own agency still shows when nobody else has a match.
 *
 * Pure: no database, no React.
 */
export function pickDiverseSimilar(candidates, { sourceVendorId = null, sourceAgentId = null, limit = 6 } = {}) {
  const rows = Array.isArray(candidates) ? candidates : [];
  const sourceKey = sourceVendorId != null ? `v:${sourceVendorId}`
    : sourceAgentId != null ? `a:${sourceAgentId}` : null;
  const picked = [];
  const used = new Set();
  const seenAgencies = new Set();
  rows.forEach((row, i) => {
    if (picked.length >= limit) return;
    const key = agencyKey(row);
    if (key === sourceKey || seenAgencies.has(key)) return;
    seenAgencies.add(key);
    used.add(i);
    picked.push(row);
  });
  const others = [];
  const own = [];
  rows.forEach((row, i) => {
    if (used.has(i)) return;
    (agencyKey(row) === sourceKey ? own : others).push(row);
  });
  for (const row of [...others, ...own]) {
    if (picked.length >= limit) break;
    picked.push(row);
  }
  return picked;
}

/**
 * Listings from OTHER agencies, for « Votre message est parti ? » (2026-11-29,
 * components/WhatsAppIntentSheet.js): after a customer has written to one
 * agency, two or three close matches from different agencies. The same
 * similarity rules as the rail (getSimilarListings' candidates); the page's
 * own agency is left out entirely here, never used to fill.
 *
 * Pure: takes the rows getSimilarListings returned (each carries
 * similar_source_vendor_id / similar_source_agent_id).
 */
export function otherAgencyListings(rows, limit = 3) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return [];
  const first = list[0];
  const sourceKey = first.similar_source_vendor_id != null ? `v:${first.similar_source_vendor_id}`
    : first.similar_source_agent_id != null ? `a:${first.similar_source_agent_id}` : null;
  const seen = new Set();
  const out = [];
  for (const row of list) {
    if (out.length >= limit) break;
    const key = agencyKey(row);
    if (key === sourceKey || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}

/** What the suggestion card needs from a listing row, and nothing else. */
export function otherAgencyCard(row) {
  const gallery = Array.isArray(row.gallery) ? row.gallery : [];
  return {
    id: row.id,
    title: row.title || null,
    price: row.price ?? null,
    currency: row.currency || 'USD',
    price_original: row.price_original ?? null,
    purpose: row.purpose || null,
    price_period: row.price_period || null,
    featured_image: row.featured_image || null,
    gallery: gallery.slice(0, 1),
    commune: row.commune || null,
    quartier: row.quartier || null,
    city_name: row.city_name || null,
    // Named only when we route to them (WhatsAppIntentSheet's rule).
    agency_name: row.agent_phone && row.agency_name ? row.agency_name : null,
  };
}
