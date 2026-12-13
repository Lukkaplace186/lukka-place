import { RECENT_WEIGHT, RESIDENTIAL_KINDS } from './marketObservationRules';

/**
 * The median asking rent a rental is compared with — pure, unit tested
 * (tests/unit/rent-median.test.js). Owner, 2026-12-13: every price we hold,
 * ours and the outside adverts, like for like (commune, bedrooms, kind).
 *
 * A point is one advert: { id, src, commune, beds, kind, amount, recent }
 * (lib/rentMedian.js, under the price guide's filters).
 */

/** Below 20 adverts the median is ± 20 % of itself by chance alone (measured 2026-12-13). */
export const RENT_MEDIAN_MIN_SAMPLE = 20;

/**
 * The commune that bears the city's name is never compared: 32 of its 50 live
 * rentals name no quartier (2026-12-13), so the advert may have meant the city,
 * and "loyer médian à Kinshasa" would read as the city's.
 */
const CITY_NAMED_COMMUNE = 'Kinshasa';

/**
 * What one advert of each source counts for: 1, except on an outside site that
 * has more adverts than all the others together, where the site as a whole
 * counts as much as they do. SmartImmo was 61 % of Lingwala's 2-bedroom
 * adverts, a third below the rest. Our own listings are never reduced: each
 * one was approved and is still online.
 */
export function sourceShares(points) {
  const counts = new Map();
  for (const { src } of points) counts.set(src, (counts.get(src) || 0) + 1);
  return new Map([...counts].map(([src, n]) => {
    const others = points.length - n;
    return [src, src !== 'lukka' && n > others ? others / n : 1];
  }));
}

/**
 * One entry per price. As in the price guide (BLENDED_GUIDES_SQL), the same
 * rounded price at several sources is taken to be the same homes, so it counts
 * as often as the source showing it most. The share above is applied BEFORE
 * that: applied after, every price SmartImmo has in common with the others went
 * down with it, and Limete's 2-bedroom median fell to 420 $, under each
 * source's own. A recent advert weighs RECENT_WEIGHT.
 *
 * @returns {Array<{ price, count, sample, weight }>} count = adverts, sample =
 *   the same after the share, weight = what the median uses
 */
export function mergeAdverts(points) {
  const shares = sourceShares(points);
  const prices = new Map();
  for (const point of points) {
    const price = Math.round(point.amount);
    if (!prices.has(price)) prices.set(price, new Map());
    const sources = prices.get(price);
    const seen = sources.get(point.src) || { n: 0, recent: 0 };
    seen.n += 1;
    if (point.recent) seen.recent += 1;
    sources.set(point.src, seen);
  }
  return [...prices].map(([price, sources]) => {
    const seen = [...sources].map(([src, { n, recent }]) => ({ n, sample: n * shares.get(src), recent: recent * shares.get(src) }));
    const sample = Math.max(...seen.map((s) => s.sample));
    const recent = Math.min(sample, Math.max(...seen.map((s) => s.recent)));
    return { price, count: Math.max(...seen.map((s) => s.n)), sample, weight: (sample - recent) + recent * RECENT_WEIGHT };
  });
}

/** The price with half the weight on each side; the mean of two when it falls between them. */
export function weightedMedian(entries) {
  const sorted = entries.filter((entry) => entry.weight > 0).sort((a, b) => a.price - b.price);
  const half = sorted.reduce((total, entry) => total + entry.weight, 0) / 2;
  let seen = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    seen += sorted[i].weight;
    if (Math.abs(seen - half) < 1e-9 && sorted[i + 1]) return (sorted[i].price + sorted[i + 1].price) / 2;
    if (seen > half) return sorted[i].price;
  }
  return null;
}

/**
 * @param home { id, commune, beds, kind } — the listing, never its own comparable
 * @param amount its monthly rent
 * @returns {{ scope: 'market', n: number, sample: number, median: number, differencePct: number } | null}
 *   the shape of lib/listingPerformance.js pickMarketPosition; n = adverts
 *   behind it, sample = how many they are worth after sourceShares
 */
export function rentPosition(points, home, amount) {
  const price = Number(amount);
  if (!Number.isFinite(price) || price <= 0) return null;
  if (!home.commune || home.commune === CITY_NAMED_COMMUNE || !(home.beds >= 1 && home.beds <= 5) || !RESIDENTIAL_KINDS.includes(home.kind)) return null;
  const entries = mergeAdverts(points.filter((p) => p.commune === home.commune && p.beds === home.beds && p.kind === home.kind
    && !(p.src === 'lukka' && p.id === home.id)));
  const total = (key) => entries.reduce((sum, entry) => sum + entry[key], 0);
  const sample = Math.round(total('sample'));
  if (sample < RENT_MEDIAN_MIN_SAMPLE) return null;
  const median = Math.round(weightedMedian(entries));
  return { scope: 'market', n: total('count'), sample, median, differencePct: Math.round(((price - median) / median) * 100) };
}
