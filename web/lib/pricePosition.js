import 'server-only';
import { getPool } from './db';
import { memo } from './memo';
import { LUKKA_RENTS_SQL, MARKET_RENTS_SQL } from './marketGuide';
import { RESIDENTIAL_KINDS } from './marketObservationRules';
import { comparableAmount } from './listingPerformance';
import { pricePosition } from './pricePositionRules';

/**
 * Every asking rent the price guide counts, one row each, under the guide's
 * own filters (public gate, long-term, unfurnished, 1–5 bedrooms, no test
 * account, adverts still online). $1 residential kinds. ~3 400 small rows.
 */
export const RENT_POINTS_SQL = `
  SELECT ref_id, src, commune, beds, kind, amount::float AS amount, recent
    FROM (
      ${LUKKA_RENTS_SQL}
      UNION ALL
      ${MARKET_RENTS_SQL.replace('$2::text[]', '$1::text[]')}
    ) rents
   WHERE commune IS NOT NULL AND kind IS NOT NULL
`;

/** Five minutes, like cachedPriceGuides: one read serves every listing page. */
const rentPoints = () => memo('rent-points', 5 * 60_000, async () => {
  const { rows } = await getPool().query(RENT_POINTS_SQL, [RESIDENTIAL_KINDS]);
  return rows.map(({ ref_id: id, ...row }) => ({ ...row, id: Number(id), amount: Number(row.amount) }));
});

/**
 * Where this rental's price sits (lib/pricePositionRules.js), or null. The
 * listing's scope is its own row among the points; its price is the page's,
 * so a price change shows at once. `PRICE_POSITION=off` hides it everywhere.
 * Never throws.
 */
export async function getPricePosition(listing) {
  if (process.env.PRICE_POSITION === 'off' || listing?.purpose !== 'rent') return null;
  const amount = comparableAmount(listing);
  if (amount == null) return null;
  try {
    return pricePosition(await rentPoints(), listing.id, amount);
  } catch (err) {
    console.error(`[price-position] #${listing.id}: ${err.message}`);
    return null;
  }
}
