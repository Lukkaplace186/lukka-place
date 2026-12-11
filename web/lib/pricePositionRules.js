import { RECENT_WEIGHT } from './marketObservationRules';

/**
 * Where a rental's asking price sits against comparable adverts — pure, unit
 * tested (tests/unit/price-position.test.js). Owner, 2026-12-11.
 *
 * Comparable = same commune, same bedrooms, same kind of home. A point is one
 * row of lib/pricePosition.js: { id, src, commune, beds, kind, amount, recent }.
 *
 * Quartiles, not "±10 % of the median": inside a commune × bedrooms the top
 * quartile is ~1.8× the bottom one, so a distance to the median is mostly noise.
 *
 * Our listings and the outside adverts are judged SEPARATELY and must agree.
 * Some cells rest on one outside site that runs far from our own prices
 * (Lingwala 2 chambres, 2026-12-11: ours 1 000 $, outside 750 $); there the
 * answer depends on whom you believe, so there is no answer.
 */

/** Each side needs this many prices, the listing itself left out. */
export const POSITION_MIN_SAMPLE = 10;

/** What both sides can name. Not `maison_type_locataire`: outside adverts never say it. */
export const COMPARABLE_KINDS = ['appartement', 'maison', 'villa', 'studio', 'duplex', 'penthouse'];

/** Linear interpolation, like Postgres' PERCENTILE_CONT. */
export function quantile(values, q) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (sorted.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (at - low);
}

function labelFor(amount, values) {
  if (amount < quantile(values, 0.25)) return 'below';
  if (amount > quantile(values, 0.75)) return 'above';
  return 'usual';
}

/**
 * The price guide's de-duplication and weighting (BLENDED_GUIDES_SQL in
 * lib/marketGuide.js): one rounded price seen at several sources counts as
 * often as the source showing it most; a recent advert weighs RECENT_WEIGHT.
 */
export function blendPoints(points) {
  const prices = new Map();
  for (const point of points) {
    const price = Math.round(point.amount);
    const sources = prices.get(price) || new Map();
    const seen = sources.get(point.src) || { n: 0, recent: 0 };
    seen.n += 1;
    if (point.recent) seen.recent += 1;
    sources.set(point.src, seen);
    prices.set(price, sources);
  }
  const values = [];
  let count = 0;
  for (const [price, sources] of prices) {
    const seen = [...sources.values()];
    const n = Math.max(...seen.map((s) => s.n));
    const recent = Math.min(n, Math.max(...seen.map((s) => s.recent)));
    count += n;
    const weight = (n - recent) + recent * RECENT_WEIGHT;
    for (let i = 0; i < weight; i += 1) values.push(price);
  }
  return { count, values };
}

/**
 * @returns {{ label: 'below'|'usual'|'above', low: number, high: number, count: number } | null}
 * null = no label: the listing is out of scope (not among the points), a side
 * is too thin, or the two sides disagree.
 */
export function pricePosition(points, listingId, amount) {
  const price = Number(amount);
  if (!Number.isFinite(price) || price <= 0) return null;
  const self = points.find((p) => p.src === 'lukka' && p.id === Number(listingId));
  if (!self || !COMPARABLE_KINDS.includes(self.kind)) return null;

  const others = points.filter((p) => p !== self
    && p.commune === self.commune && p.beds === self.beds && p.kind === self.kind);
  const ours = others.filter((p) => p.src === 'lukka').map((p) => p.amount);
  const outside = others.filter((p) => p.src !== 'lukka').map((p) => p.amount);
  if (ours.length < POSITION_MIN_SAMPLE || outside.length < POSITION_MIN_SAMPLE) return null;

  const { count, values } = blendPoints(others);
  const label = labelFor(price, values);
  if (labelFor(price, ours) !== label || labelFor(price, outside) !== label) return null;

  const low = Math.round(quantile(values, 0.25));
  const high = Math.round(quantile(values, 0.75));
  return low < high ? { label, low, high, count } : null;
}
