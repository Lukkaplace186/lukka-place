import 'server-only';
import { getPool } from './db';
import { memo } from './memo';
import { LUKKA_RENTS_SQL, MARKET_RENTS_SQL } from './marketGuide';
import { RESIDENTIAL_KINDS } from './marketObservationRules';
import { comparableAmount } from './listingPerformance';
import { rentPosition } from './rentMedianRules';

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

/** Read at call time: an .env line and a restart, no build. */
export const pricePositionOff = () => process.env.PRICE_POSITION === 'off';

/** Five minutes, like cachedPriceGuides: one read serves every listing page. */
const rentPoints = () => memo('rent-points', 5 * 60_000, async () => {
  const { rows } = await getPool().query(RENT_POINTS_SQL, [RESIDENTIAL_KINDS]);
  return rows.map(({ ref_id: id, ...row }) => ({ ...row, id: Number(id), amount: Number(row.amount) }));
});

/**
 * How this rental sits against the market median (lib/rentMedianRules.js), or
 * null. A Maison Type Locataire has no kind here: an outside advert never says
 * whether its "maison" is one. `PRICE_POSITION=off` switches it off: the chip
 * and the median line both go (2026-12-13). Never throws.
 */
export async function getRentPosition(listing) {
  if (pricePositionOff() || listing?.purpose !== 'rent') return null;
  if (['jour', 'semaine'].includes(listing.price_period)) return null;
  const amount = comparableAmount(listing);
  const home = {
    id: Number(listing.id),
    commune: listing.commune,
    beds: Number(listing.beds),
    kind: listing.parcelle_subtype === 'maison_type_locataire' ? null : String(listing.category_name || '').toLowerCase(),
  };
  if (amount == null || !home.commune || !RESIDENTIAL_KINDS.includes(home.kind)) return null;
  try {
    return rentPosition(await rentPoints(), home, amount);
  } catch (err) {
    console.error(`[rent-median] #${listing.id}: ${err.message}`);
    return null;
  }
}
