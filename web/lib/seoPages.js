import { KINSHASA_COMMUNE_CENTROIDS } from './geocoding';
import { CITIES, DEFAULT_CITY, cityOfCommune, findCity } from './cities';
import { MIN_BUDGET_LANDING_LISTINGS, RENT_BUDGETS, budgetFromSlug, budgetSlug } from './rentBudget';

/**
 * The search-engine landing pages: /location, /vente and below them one page
 * per commune, per property type, and per type × commune —
 * "/location/appartements/gombe" is "Appartements à louer à Gombe".
 *
 * They exist because /listings?commune=Gombe cannot rank: a query-string
 * filter shared the homepage's title and had no canonical, so to Google it was
 * a copy of the homepage. Each page here has its own title, heading and
 * canonical, and /listings points its matching filter URLs at them
 * (`seoPathForParams`).
 *
 * Pure and client-safe (no DB, no server-only), so the slug rules are unit
 * tested directly — tests/unit/seo-pages.test.js.
 */

export const SEO_TRANSACTIONS = {
  location: { transactionType: 'location', purpose: 'rent', labelKey: 'seo.forRent' },
  vente: { transactionType: 'vente', purpose: 'sale', labelKey: 'seo.forSale' },
};

/**
 * URL slug → the `property_type` value getListings filters on (the category
 * name lowercased — "Entrepôt" keeps its accent there) and the plural label
 * key. Plural slugs, because that is what people type: "appartements à louer".
 */
export const SEO_PROPERTY_TYPES = {
  appartements: { propertyType: 'appartement', pluralKey: 'listings.typePlurals.appartement' },
  maisons: { propertyType: 'maison', pluralKey: 'listings.typePlurals.maison' },
  terrains: { propertyType: 'terrain', pluralKey: 'listings.typePlurals.terrain' },
  parcelles: { propertyType: 'parcelle', pluralKey: 'listings.typePlurals.parcelle' },
  villas: { propertyType: 'villa', pluralKey: 'listings.typePlurals.villa' },
  concessions: { propertyType: 'concession', pluralKey: 'listings.typePlurals.concession' },
  // propertyType is the facet value (lowercased category name), so facet
  // counts link to these pages.
  studios: { propertyType: 'studio', pluralKey: 'listings.typePlurals.studio' },
  chambres: { propertyType: 'chambre / annexe', pluralKey: 'listings.typePlurals.chambre' },
  fermes: { propertyType: 'ferme / terrain agricole', pluralKey: 'listings.typePlurals.ferme' },
  duplex: { propertyType: 'duplex', pluralKey: 'listings.typePlurals.duplex' },
  penthouses: { propertyType: 'penthouse', pluralKey: 'seo.penthouses' },
  boutiques: { propertyType: 'boutique', pluralKey: 'listings.typePlurals.boutique' },
  // Was /batiments until 2026-10-22 (category renamed); next.config.mjs redirects it.
  immeubles: { propertyType: 'immeuble', pluralKey: 'listings.typePlurals.immeuble' },
  entrepots: { propertyType: 'entrepôt', pluralKey: 'listings.typePlurals.entrepot' },
  bureaux: { propertyType: 'bureau', pluralKey: 'listings.typePlurals.bureau' },
  // Every commercial category at once (lib/commercialSpaces.js) — the page
  // for "local commercial à louer à Gombe", whichever kind it turns out to be.
  'locaux-commerciaux': { propertyType: 'commercial', pluralKey: 'listings.typePlurals.commercial' },
};

/**
 * Facet rows that re-count listings already counted under a category:
 * parcelle (a Maison or Terrain too) and commercial (the sum of the
 * commercial categories). getSeoFacets returns them; an all-types total
 * leaves them out.
 */
export const OVERLAY_PROPERTY_TYPES = new Set(['parcelle', 'commercial']);

const TYPE_SLUG_BY_VALUE = Object.fromEntries(
  Object.entries(SEO_PROPERTY_TYPES).map(([slug, { propertyType }]) => [propertyType, slug]),
);

/** The 24 communes, same list the map's centroids and the commune tags use. */
export const SEO_COMMUNES = Object.keys(KINSHASA_COMMUNE_CENTROIDS);

/**
 * "Kasa-Vubu" → "kasa-vubu". The commune literally named Kinshasa gets its own
 * slug: "/location/kinshasa" would read as the whole city, and the city is
 * what "/location" already is.
 */
export function communeSlug(commune) {
  if (commune === 'Kinshasa') return 'commune-de-kinshasa';
  return String(commune)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const COMMUNE_BY_SLUG = Object.fromEntries(SEO_COMMUNES.map((c) => [communeSlug(c), c]));

/**
 * The other cities, one landing page each: /location/lubumbashi,
 * /vente/terrains/goma. Kinshasa has none of its own — /location and /vente
 * already ARE Kinshasa (a feed with no city runs there, lib/cities.js
 * searchCityOf). City slugs come from lib/data/cities.json and cannot collide
 * with a type or a Kinshasa commune slug (tests/unit/seo-pages.test.js).
 */
export const SEO_CITIES = CITIES.filter((c) => c.name !== DEFAULT_CITY).map((c) => c.name);
const CITY_BY_SLUG = Object.fromEntries(CITIES.filter((c) => c.name !== DEFAULT_CITY).map((c) => [c.slug, c.name]));
const SLUG_BY_CITY = Object.fromEntries(Object.entries(CITY_BY_SLUG).map(([slug, name]) => [name, slug]));

/** Canonical city name for a landing slug ("mbuji-mayi" → "Mbuji-Mayi"), or null. Never Kinshasa. */
export function cityFromSlug(slug) {
  return CITY_BY_SLUG[String(slug || '').toLowerCase()] || null;
}

/**
 * The city a getSeoFacets row counts in: its commune's city, else Kinshasa —
 * the same default a feed with no city uses.
 */
export function facetCity(facet) {
  return cityOfCommune(facet?.commune) || DEFAULT_CITY;
}

/** Canonical commune name for a slug, or null. */
export function communeFromSlug(slug) {
  return COMMUNE_BY_SLUG[String(slug || '').toLowerCase()] || null;
}

/** Plural type slug for a `property_type` value ("appartement" → "appartements"), or null. */
export function typeSlugFor(propertyType) {
  return TYPE_SLUG_BY_VALUE[String(propertyType || '').toLowerCase()] || null;
}

/**
 * Route segments under /location or /vente → the page they name, or null for
 * a URL that is not one (the caller 404s). Accepted shapes:
 *   []                → the whole city
 *   [commune]         → one commune
 *   [type]            → one type, city-wide
 *   [type, commune]   → one type in one commune
 *   [city]            → another city (SEO_CITIES), all types
 *   [type, city]      → one type in another city
 * Type and commune slugs cannot collide: no commune is named like a type.
 */
export function parseSeoSegments(transaction, segments = []) {
  const tx = SEO_TRANSACTIONS[transaction];
  if (!tx) return null;
  const parts = (segments || []).map((s) => decodeURIComponent(String(s)).toLowerCase());
  // A budget is the LAST segment of a rent page, after any shape below
  // (lib/rentBudget.js): /location/moins-de-300-dollars,
  // /location/maisons/limete/moins-de-300-dollars. Never under /vente.
  const budget = parts.length ? budgetFromSlug(parts[parts.length - 1]) : null;
  if (budget) {
    if (transaction !== 'location') return null;
    const rest = parseSeoSegments(transaction, parts.slice(0, -1));
    return rest ? { ...rest, budget } : null;
  }
  if (parts.length > 2) return null;

  const base = { transaction, transactionType: tx.transactionType, purpose: tx.purpose, typeSlug: null, propertyType: null, commune: null, city: null, budget: null };
  if (parts.length === 0) return base;

  if (parts.length === 1) {
    const [only] = parts;
    if (SEO_PROPERTY_TYPES[only]) return { ...base, typeSlug: only, propertyType: SEO_PROPERTY_TYPES[only].propertyType };
    const commune = communeFromSlug(only);
    if (commune) return { ...base, commune };
    const city = cityFromSlug(only);
    return city ? { ...base, city } : null;
  }

  const [typeSlug, placePart] = parts;
  const type = SEO_PROPERTY_TYPES[typeSlug];
  if (!type) return null;
  const typed = { ...base, typeSlug, propertyType: type.propertyType };
  const commune = communeFromSlug(placePart);
  if (commune) return { ...typed, commune };
  const city = cityFromSlug(placePart);
  return city ? { ...typed, city } : null;
}

/**
 * The path for a transaction + optional type + optional commune or city, or
 * null when there is no such landing page. A commune wins over a city (only
 * Kinshasa's communes have pages); Kinshasa as a city is the root itself.
 */
export function seoPath({ transaction, propertyType = null, commune = null, city = null, budget = null }) {
  if (!SEO_TRANSACTIONS[transaction]) return null;
  if (budget) {
    if (transaction !== 'location' || !RENT_BUDGETS.includes(budget)) return null;
    const rest = seoPath({ transaction, propertyType, commune, city });
    if (!rest) return null;
    return `${rest}/${budgetSlug(budget)}`;
  }
  const parts = [`/${transaction}`];
  if (propertyType) {
    const slug = typeSlugFor(propertyType);
    if (!slug) return null;
    parts.push(slug);
  }
  if (commune) {
    if (!COMMUNE_BY_SLUG[communeSlug(commune)]) return null;
    parts.push(communeSlug(commune));
  } else if (city && city !== DEFAULT_CITY) {
    if (!SLUG_BY_CITY[city]) return null;
    parts.push(SLUG_BY_CITY[city]);
  }
  return parts.join('/');
}

/** /listings params that may be present and still map onto a landing page. */
const LANDING_KEYS = new Set(['transaction_type', 'commune', 'property_type', 'ville']);
/** Params that never change which listings a page shows. */
const NEUTRAL_KEYS = new Set(['sort', 'view', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'fbclid', 'gclid']);

/**
 * The landing page a /listings URL is equivalent to, or null.
 *
 * `?transaction_type=location&commune=Gombe&property_type=appartement` shows
 * exactly what /location/appartements/gombe shows, so that is its canonical.
 * Anything narrower (a budget, a quartier, a map box, page 2…) has no landing
 * page and returns null; the caller decides what that means (noindex).
 */
export function seoPathForParams(params = {}) {
  const keys = Object.keys(params).filter((k) => {
    const v = params[k];
    return v != null && v !== '' && !NEUTRAL_KEYS.has(k);
  });
  if (keys.some((k) => !LANDING_KEYS.has(k))) return null;
  const pick = (k) => (Array.isArray(params[k]) ? params[k][0] : params[k]);
  const transaction = pick('transaction_type');
  if (!SEO_TRANSACTIONS[transaction]) return null;
  const commune = pick('commune') ? SEO_COMMUNES.find((c) => c === pick('commune')) : null;
  if (pick('commune') && !commune) return null;
  // ?ville=Lubumbashi is the Lubumbashi page; ?ville=Kinshasa adds nothing
  // (the root is Kinshasa). A Kinshasa commune under another city matches no page.
  const city = pick('ville') ? findCity(pick('ville'))?.name || null : null;
  if (pick('ville') && !city) return null;
  if (commune && city && city !== DEFAULT_CITY) return null;
  return seoPath({ transaction, propertyType: pick('property_type') || null, commune, city: commune ? null : city });
}

/**
 * Landing paths with at least one approved listing, from getSeoFacets rows —
 * the sitemap lists these and nothing else, so Google is never sent to an
 * empty page. The two Kinshasa roots are always included; another city's pages
 * (whole city, and per type) only once that city has a listing of that kind.
 */
export function landingPathsFromFacets(facets) {
  const paths = new Set();
  // A type in one place (Bureaux à Limete, Immeubles à Lubumbashi) is listed
  // only once it has MIN_NARROW_LANDING_LISTINGS — the same rule that keeps
  // the page itself out of the index (landingIndexable).
  const narrow = new Map();
  const addNarrow = (path, count) => {
    if (path) narrow.set(path, (narrow.get(path) || 0) + count);
  };
  for (const [transaction, { purpose }] of Object.entries(SEO_TRANSACTIONS)) {
    paths.add(seoPath({ transaction }));
    for (const f of facets) {
      if (f.purpose !== purpose || f.count <= 0) continue;
      const typed = typeSlugFor(f.propertyType) ? f.propertyType : null;
      const city = facetCity(f);
      if (city !== DEFAULT_CITY) {
        paths.add(seoPath({ transaction, city }));
        if (typed) addNarrow(seoPath({ transaction, propertyType: typed, city }), f.count);
        continue;
      }
      if (typed) paths.add(seoPath({ transaction, propertyType: typed }));
      if (f.commune) {
        paths.add(seoPath({ transaction, commune: f.commune }));
        if (typed) addNarrow(seoPath({ transaction, propertyType: typed, commune: f.commune }), f.count);
      }
    }
  }
  for (const [path, count] of narrow) {
    if (count >= MIN_NARROW_LANDING_LISTINGS) paths.add(path);
  }
  paths.delete(null);
  // Each rent page's budget pages that have MIN_BUDGET_LANDING_LISTINGS
  // (lib/rentBudget.js) — the same pages its "Par budget" line links.
  for (const path of [...paths]) {
    const segments = path.split('/').filter(Boolean);
    if (segments[0] !== 'location') continue;
    const page = parseSeoSegments('location', segments.slice(1));
    for (const link of budgetLinks(page, facets)) paths.add(link.path);
  }
  return [...paths];
}

/**
 * How many listings a rent landing page (parseSeoSegments' shape, any budget
 * ignored) has at or under `amount` dollars a month, from getSeoFacets rows'
 * `budgets` — summed the way the page counts: its city, its commune, its type,
 * and for an all-types page without the overlay rows (parcelle, commercial),
 * which re-count listings already in a category.
 */
export function budgetCount(facets, page, amount) {
  return sumRentFacets(facets, page, (f) => Number(f.budgets?.[amount]) || 0);
}

/** Sum `value(row)` over the rent facet rows a page counts (see budgetCount). */
function sumRentFacets(facets, page, value) {
  if (!page || SEO_TRANSACTIONS[page.transaction]?.purpose !== 'rent') return 0;
  const pageCity = page.city || DEFAULT_CITY;
  let n = 0;
  for (const f of facets || []) {
    if (f.purpose !== 'rent' || facetCity(f) !== pageCity) continue;
    if (page.commune && f.commune !== page.commune) continue;
    if (page.propertyType ? f.propertyType !== page.propertyType : OVERLAY_PROPERTY_TYPES.has(f.propertyType)) continue;
    n += value(f);
  }
  return n;
}

/**
 * The budget pages under a rent landing page that have enough listings to
 * exist for Google (MIN_BUDGET_LANDING_LISTINGS): the "Par budget" line at the
 * bottom of the page, and the sitemap. Cheapest band first.
 *
 * A band is left out when it would be a copy of another page: when it holds
 * every listing of the page itself (it narrows nothing), or the same listings
 * as a cheaper band ("moins de 1 000 $" in a place where everything is under
 * 500). Duplicate pages pull a site down in Google; the cheaper band is the
 * more specific answer.
 *
 * @returns {Array<{amount: number, count: number, path: string}>}
 */
export function budgetLinks(page, facets) {
  if (!page || page.transaction !== 'location') return [];
  const where = { transaction: page.transaction, propertyType: page.propertyType, commune: page.commune, city: page.city };
  const total = sumRentFacets(facets, page, (f) => Number(f.count) || 0);
  const out = [];
  let previous = 0;
  for (const amount of RENT_BUDGETS) {
    const count = budgetCount(facets, page, amount);
    const path = seoPath({ ...where, budget: amount });
    if (path && count >= MIN_BUDGET_LANDING_LISTINGS && count > previous && count < total) {
      out.push({ amount, count, path });
      previous = count;
    }
  }
  return out;
}

/**
 * A type in one place — a commune, or a city other than Kinshasa — needs this
 * many listings to be indexed and listed in the sitemap (2026-11-21, marketing
 * plan: 78 of 199 indexed landing pages had 2 listings or fewer, e.g.
 * /vente/fermes/masina; thin pages pull the whole site down in Google). The
 * page still works and is still followed; communes, cities and Kinshasa-wide
 * type pages keep the old rule (indexed from one listing).
 */
export const MIN_NARROW_LANDING_LISTINGS = 3;

/** Whether a landing page (parseSeoSegments' shape) with `total` listings is indexed. */
export function landingIndexable(page, total) {
  const n = Number(total) || 0;
  if (n <= 0) return false;
  if (page?.budget) return n >= MIN_BUDGET_LANDING_LISTINGS;
  const narrow = Boolean(page?.propertyType) && Boolean(page?.commune || (page?.city && page.city !== DEFAULT_CITY));
  return narrow ? n >= MIN_NARROW_LANDING_LISTINGS : true;
}

/**
 * How many links of each kind the homepage's "Recherches populaires" block
 * shows, in this order: the most specific searches first ("appartements à
 * louer à Gombe"), then whole communes, types across Kinshasa, other cities.
 */
const POPULAR_SEARCH_QUOTAS = { typeCommune: 14, commune: 8, type: 6, city: 4, cityType: 4 };

/**
 * The homepage's "Recherches populaires" links (owner, 2026-11-19: as many
 * links to our search pages as Google will follow). Every link is a landing
 * page that has listings right now — the sitemap's own rule
 * (landingPathsFromFacets), never an empty page — ranked by how many it has.
 * `excludeCities` leaves a whole city out (Goma, owner: there is a war there).
 *
 * @returns {Array<{kind: string, href: string, transaction: string, propertyType: string|null, commune: string|null, city: string|null, count: number}>}
 */
export function popularSearchLinks(facets, { excludeCities = [] } = {}) {
  const rows = new Map();
  const add = (key, entry, count) => {
    const row = rows.get(key) || { propertyType: null, commune: null, city: null, ...entry, count: 0 };
    row.count += count;
    rows.set(key, row);
  };
  for (const f of facets || []) {
    if (!(f.count > 0)) continue;
    const transaction = Object.keys(SEO_TRANSACTIONS).find((k) => SEO_TRANSACTIONS[k].purpose === f.purpose);
    if (!transaction) continue;
    const city = facetCity(f);
    if (excludeCities.includes(city)) continue;
    const typed = typeSlugFor(f.propertyType) ? f.propertyType : null;
    // Parcelle and commercial re-count listings already counted under a
    // category: fine as a page of their own, not in an all-types total.
    const overlay = OVERLAY_PROPERTY_TYPES.has(f.propertyType);
    if (city !== DEFAULT_CITY) {
      if (!overlay) add(`${transaction}|city|${city}`, { kind: 'city', transaction, city }, f.count);
      if (typed) add(`${transaction}|${typed}|city|${city}`, { kind: 'cityType', transaction, propertyType: typed, city }, f.count);
      continue;
    }
    if (typed) {
      add(`${transaction}|${typed}`, { kind: 'type', transaction, propertyType: typed }, f.count);
      if (f.commune) add(`${transaction}|${typed}|${f.commune}`, { kind: 'typeCommune', transaction, propertyType: typed, commune: f.commune }, f.count);
    }
    if (f.commune && !overlay) add(`${transaction}|c|${f.commune}`, { kind: 'commune', transaction, commune: f.commune }, f.count);
  }
  const byCount = (a, b) => b.count - a.count || a.href.localeCompare(b.href);
  const out = [];
  const seen = new Set();
  for (const [kind, quota] of Object.entries(POPULAR_SEARCH_QUOTAS)) {
    const picked = [...rows.values()]
      .filter((r) => r.kind === kind)
      .map((r) => ({ ...r, href: seoPath(r) }))
      .filter((r) => r.href && !seen.has(r.href))
      .sort(byCount)
      .slice(0, quota);
    for (const r of picked) {
      seen.add(r.href);
      out.push(r);
    }
  }
  return out;
}

/**
 * The property types an all-types landing page names in its title, from the
 * listings it really holds (SEO plan 2026-11-26): "Maisons et appartements à
 * louer à Limete" is what people type; "Biens immobiliers…" is not. The two
 * kinds with the most listings in that place and transaction, each with at
 * least MIN_TITLE_TYPE_LISTINGS, so a title never names a kind the page shows
 * one stray listing of. Empty for a typed page or when nothing qualifies —
 * the caller keeps the generic wording then.
 *
 * @returns {string[]} property_type values, most listings first (0–2)
 */
export const MIN_TITLE_TYPE_LISTINGS = 2;
export function landingTitleTypes(page, facets) {
  if (!page || page.propertyType) return [];
  const purpose = SEO_TRANSACTIONS[page.transaction]?.purpose;
  const pageCity = page.city || DEFAULT_CITY;
  const counts = new Map();
  for (const f of facets || []) {
    if (f.purpose !== purpose || !(f.count > 0)) continue;
    if (OVERLAY_PROPERTY_TYPES.has(f.propertyType) || !typeSlugFor(f.propertyType)) continue;
    if (facetCity(f) !== pageCity) continue;
    if (page.commune && f.commune !== page.commune) continue;
    counts.set(f.propertyType, (counts.get(f.propertyType) || 0) + f.count);
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= MIN_TITLE_TYPE_LISTINGS)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([type]) => type);
}

/** Cards per landing page; page 2+ is `?page=N` (crawlable, self-canonical). */
export const LANDING_PAGE_SIZE = 24;

/**
 * `?page=` of a landing page: 1 when absent, null when it is not a whole
 * number ≥ 1 (the caller 404s rather than serving page 1 under a second URL).
 */
export function landingPageNumber(raw) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value == null || value === '') return 1;
  if (!/^[1-9][0-9]{0,3}$/.test(String(value))) return null;
  return Number(value);
}

/** The URL of page `n` of a landing page: page 1 is the bare path. */
export function landingPageHref(path, n) {
  return n > 1 ? `${path}?page=${n}` : path;
}

/** The /listings URL with the same filters — "affiner / voir sur la carte". */
export function listingsHrefFor({ transactionType, propertyType, commune, ville = null, priceMax = null }) {
  const qs = new URLSearchParams();
  if (transactionType) qs.set('transaction_type', transactionType);
  if (ville) qs.set('ville', ville);
  if (commune) qs.set('commune', commune);
  if (propertyType) qs.set('property_type', propertyType);
  // A budget page's "voir sur la carte": the search's own price ceiling.
  if (priceMax) qs.set('price_max', String(priceMax));
  const s = qs.toString();
  return s ? `/listings?${s}` : '/listings';
}

/**
 * Serialise structured data for a <script type="application/ld+json">.
 * `<` is escaped so an agent-written "</script>" in a title cannot close the
 * tag early and inject markup.
 */
export function jsonLdString(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
