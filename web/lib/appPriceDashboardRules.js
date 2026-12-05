// The app's price dashboard (components/app/AppPriceDashboard.js,
// 2026-12-04). Pure: built from the published price guides, tested.
import { communeResultsHref } from './placeSuggestions';
import { feedAlertQuery } from './feedAlertRules';
import { cityOfCommune, DEFAULT_CITY } from './cities';

/** The bedroom count the table quotes for every commune. */
export const TABLE_BEDS = 2;

/**
 * One row per commune of the dashboard: its 2-bedroom median when a guide
 * exists for it (null otherwise, drawn as a dash — never estimated) and the
 * listings behind all its guides. Same order as the block's chips.
 *
 * @param {Array<{commune: string, label: string, rows: Array<{beds: number, median: number, listings: number}>}>} communes
 */
export function priceTable(communes) {
  return (communes || []).map((entry) => {
    const two = entry.rows.find((row) => row.beds === TABLE_BEDS && Number(row.median) > 0);
    return {
      commune: entry.commune,
      label: entry.label,
      median2: two ? Number(two.median) : null,
      listings: entry.rows.reduce((sum, row) => sum + (Number(row.listings) || 0), 0),
    };
  });
}

/** The commune's rentals (the guides are rents). */
export function communeListingsHref(commune) {
  return `${communeResultsHref(commune)}&transaction_type=location`;
}

/** The alert the dashboard offers: new rentals in that commune. */
export function communeAlertQuery(commune) {
  const city = cityOfCommune(commune);
  return feedAlertQuery({
    transaction_type: 'location',
    commune,
    ...(city && city !== DEFAULT_CITY ? { ville: city } : {}),
  });
}
