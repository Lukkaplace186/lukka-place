import { Equal, TrendingDown, TrendingUp } from 'lucide-react';
import { getT } from '@/lib/i18n/server';
import { getRentPosition } from '@/lib/rentMedian';
import { cachedLiveListingsCount } from '@/lib/listingsCached';
import { communeLabel } from '@/lib/cities';
import { ICON_STROKE_WIDTH } from '@/lib/iconStyle';
import { marketChip } from '@/lib/marketChip';
import { MARKET_MEDIAN_MIN_LIVE_LISTINGS } from './MarketMedianLine';

/** Green for a lower price only; "above" is a fact, not a warning. */
const LOOK = {
  below: { Icon: TrendingDown, className: 'bg-green-tint text-green-ink' },
  level: { Icon: Equal, className: 'bg-blue-tint text-blue-deep' },
  above: { Icon: TrendingUp, className: 'bg-blue-tint text-blue-deep' },
};

/**
 * "40 % sous le loyer médian à Ngaliema" / "Au niveau du loyer médian…" /
 * "25 % au-dessus du loyer médian…" under the price (owner, 2026-12-03 and
 * 2026-12-12: say it whichever side the price falls on). Rentals only: no
 * group of sales has enough adverts with a stated type and bedrooms. The
 * median is the one MarketMedianLine prints further down (lib/rentMedian.js);
 * same gate as that line: nothing until the site has
 * MARKET_MEDIAN_MIN_LIVE_LISTINGS live listings.
 */
export default async function MarketPriceChip({ listing }) {
  if (listing?.purpose !== 'rent' || !listing.commune) return null;
  const live = await cachedLiveListingsCount().catch(() => 0);
  if (live < MARKET_MEDIAN_MIN_LIVE_LISTINGS) return null;
  const position = await getRentPosition(listing);
  const chip = marketChip(position, { furnished: listing.furnished === true });
  if (!chip) return null;
  const t = await getT();
  const { Icon, className } = LOOK[chip.kind];
  return (
    <p
      className={`inline-flex max-w-full items-center gap-1.5 self-start rounded-full px-3 py-1 text-[0.8125rem] font-semibold ${className}`}
      title={t('listings.marketChip.basis', { count: position.n })}
    >
      <Icon strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none" />
      <span>
        {t(`listings.marketChip.${chip.kind}`, { pct: chip.pct, commune: communeLabel(listing.commune) })}
      </span>
    </p>
  );
}
