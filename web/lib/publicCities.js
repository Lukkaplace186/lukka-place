import 'server-only';
import { getPool } from './db';
import { memo } from './memo';
import { ALL_CITIES, CITIES, DEFAULT_CITY, MIN_PUBLIC_CITY_LISTINGS, findCity, isAllCities } from './cities';

/**
 * Which cities the storefront shows: Kinshasa always, and any other city with
 * at least MIN_PUBLIC_CITY_LISTINGS live listings — 0 today (owner decision,
 * 2026-10-20), so every city is offered, empty ones included.
 * Counted under the public gate, cached 60 s (lib/memo.js); a failed count
 * shows Kinshasa alone rather than failing the page.
 *
 * @returns {Promise<Array<{name: string, slug: string, count: number}>>}
 */
export async function getPublicCities() {
  return memo('public-cities', 60_000, async () => {
    try {
      const { rows } = await getPool().query(
        `SELECT pcc.name, COUNT(DISTINCT p.id)::int AS count
           FROM properties p
           JOIN property_city_contents pcc ON pcc.city_id = p.city_id
          WHERE p.status = 1 AND p.approve_status = 1
          GROUP BY pcc.name`,
      );
      const counts = new Map();
      for (const row of rows) {
        const city = findCity(row.name);
        if (city) counts.set(city.name, Math.max(counts.get(city.name) || 0, row.count));
      }
      return CITIES
        .filter((c) => c.name === DEFAULT_CITY || (counts.get(c.name) || 0) >= MIN_PUBLIC_CITY_LISTINGS)
        .map((c) => ({ name: c.name, slug: c.slug, count: counts.get(c.name) || 0 }));
    } catch (err) {
      console.warn('[public-cities] count failed, Kinshasa only:', err.message);
      return [{ name: DEFAULT_CITY, slug: 'kinshasa', count: 0 }];
    }
  });
}

/**
 * Live listings per city, counted the way the search filters them
 * (lib/listings.js cityClause): a row with no city_id is Kinshasa's, and
 * `total` is every live listing (what `ville=toutes` shows). For the
 * hero's Ville select and typed city suggestions (2026-12-01), scoped to the
 * tab (`location` / `vente`, lib/listings.js's mapping) so "Kinshasa (871)"
 * and "Voir 871 biens à Kinshasa" agree. Cached 60 s per scope; null when the
 * count fails.
 *
 * @param {string} [transactionType] 'location' | 'vente' | '' (both)
 * @returns {Promise<{total: number, cities: Record<string, number>}|null>}
 */
export async function getCityListingCounts(transactionType = '') {
  const purpose = { location: 'rent', vente: 'sale' }[transactionType] || null;
  return memo(`city-listing-counts:${purpose || 'all'}`, 60_000, async () => {
    try {
      const pool = getPool();
      const [{ rows: byId }, { rows: names }] = await Promise.all([
        pool.query(
          `SELECT p.city_id, COUNT(*)::int AS count
             FROM properties p
            WHERE p.status = 1 AND p.approve_status = 1${purpose ? ' AND p.purpose = $1' : ''}
            GROUP BY p.city_id`,
          purpose ? [purpose] : [],
        ),
        pool.query('SELECT DISTINCT city_id, name FROM property_city_contents'),
      ]);
      const cityOfId = new Map();
      for (const row of names) {
        const city = findCity(row.name);
        if (city && !cityOfId.has(row.city_id)) cityOfId.set(row.city_id, city.name);
      }
      const cities = {};
      let total = 0;
      for (const row of byId) {
        total += row.count;
        const name = row.city_id == null ? DEFAULT_CITY : cityOfId.get(row.city_id);
        if (name) cities[name] = (cities[name] || 0) + row.count;
      }
      return { total, cities };
    } catch (err) {
      console.warn('[city-listing-counts] count failed:', err.message);
      return null;
    }
  });
}

/**
 * `?ville=` only when it names a public city, or `toutes` (every city);
 * anything else is no city (= Kinshasa).
 */
export async function publicVille(ville) {
  if (isAllCities(ville)) return ALL_CITIES;
  const city = findCity(ville);
  if (!city || city.name === DEFAULT_CITY) return null;
  const visible = await getPublicCities();
  return visible.some((c) => c.name === city.name) ? city.name : null;
}
