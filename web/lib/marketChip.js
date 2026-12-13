/**
 * How a rent sits against the median, for the chip under the price
 * (components/listings/MarketPriceChip.js), as a pure rule.
 *
 * One comparison (owner, 2026-12-12 and 13): adverts of the same type with the
 * same bedrooms in the same commune, on Lukka Place and elsewhere, 20 or more
 * (lib/rentMedianRules.js). Never a median over every size: #2565, a 2-bedroom
 * house at 320 $, was "39 % below" six houses of 1 to 4 bedrooms while the two
 * other 2-bedroom ones asked 300 $ and 350 $.
 *
 * "At the median" is as wide as the median is uncertain: ± 15 % under 40
 * adverts, ± 10 % from there. Past MAX_BELOW the price is more likely a typo
 * than a bargain, past MAX_ABOVE the home is of another class: nothing is said.
 */
export const MARKET_CHIP_LARGE_SAMPLE = 40;
export const MARKET_CHIP_MAX_BELOW_PCT = 60;
export const MARKET_CHIP_MAX_ABOVE_PCT = 100;

/**
 * @param position what lib/rentMedianRules.js rentPosition returns
 * @param options.furnished a furnished home is never called dear: the median
 *   holds unfurnished ones only
 * @returns {{ kind: 'below'|'level'|'above', pct: number } | null}
 */
export function marketChip(position, { furnished = false } = {}) {
  if (position?.scope !== 'market' || position.differencePct == null) return null;
  const diff = Number(position.differencePct);
  if (!Number.isFinite(diff) || diff < -MARKET_CHIP_MAX_BELOW_PCT || diff > MARKET_CHIP_MAX_ABOVE_PCT) return null;
  const level = position.sample >= MARKET_CHIP_LARGE_SAMPLE ? 10 : 15;
  if (Math.abs(diff) < level) return { kind: 'level', pct: 0 };
  if (diff < 0) return { kind: 'below', pct: -diff };
  return furnished ? null : { kind: 'above', pct: diff };
}
