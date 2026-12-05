/**
 * The "40 % sous le loyer médian" chip under a listing's price
 * (components/listings/MarketPriceChip.js), as a pure rule.
 *
 * Below MIN, a gap is noise inside one commune's spread of asks; above MAX it
 * is more likely a typo or a price in the wrong field than a bargain, so
 * nothing is said either way.
 */
export const MARKET_CHIP_MIN_BELOW_PCT = 10;
export const MARKET_CHIP_MAX_BELOW_PCT = 60;

/**
 * The percentage below the median to print, or null. Only like-for-like
 * medians (same type, or same type AND bedrooms — lib/listingPerformance.js
 * pickMarketPosition), never the whole-commune figure.
 */
export function marketChipPct(position) {
  if (!position || !['beds', 'type'].includes(position.scope) || position.differencePct == null) return null;
  const below = -Number(position.differencePct);
  if (!Number.isFinite(below) || below < MARKET_CHIP_MIN_BELOW_PCT || below > MARKET_CHIP_MAX_BELOW_PCT) return null;
  return Math.round(below);
}
