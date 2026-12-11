import { TrendingDown } from 'lucide-react';
import { getT } from '@/lib/i18n/server';
import { getMarketPositionOnce } from '@/lib/listingPerformance';
import { cachedLiveListingsCount } from '@/lib/listingsCached';
import { ICON_STROKE_WIDTH } from '@/lib/iconStyle';
import { marketChipPct } from '@/lib/marketChip';
import { getPricePosition } from '@/lib/pricePosition';
import { MARKET_MEDIAN_MIN_LIVE_LISTINGS } from './MarketMedianLine';

/**
 * "40 % sous le loyer médian à Ngaliema" under the price (2026-12-03, owner
 * review: the comparison was a grey footnote far down the page).
 *
 * Only ever the good news, and only when it is real: a listing priced above
 * the median gets nothing here — that is the agent's conversation with their
 * landlord, not a judgement to print on their page (MarketMedianLine keeps
 * the neutral median further down for everyone). Same gate as that line:
 * nothing until the site has MARKET_MEDIAN_MIN_LIVE_LISTINGS live listings.
 *
 * Silent where PricePosition says the rent is in the usual range (owner,
 * 2026-12-11): "23 % sous le loyer médian" over "fourchette habituelle" are
 * two answers to one question.
 */
export default async function MarketPriceChip({ listing }) {
  if (!['rent', 'sale'].includes(listing?.purpose) || !listing.commune) return null;
  const live = await cachedLiveListingsCount().catch(() => 0);
  if (live < MARKET_MEDIAN_MIN_LIVE_LISTINGS) return null;
  const position = await getMarketPositionOnce(listing).catch(() => null);
  const pct = marketChipPct(position);
  if (pct == null) return null;
  const label = (await getPricePosition(listing))?.label;
  if (label && label !== 'below') return null;
  const t = await getT();
  return (
    <p
      className="inline-flex max-w-full items-center gap-1.5 self-start rounded-full bg-green-tint px-3 py-1 text-[0.8125rem] font-semibold text-green-ink"
      title={t('listings.marketChip.basis', { count: position.n })}
    >
      <TrendingDown strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none" />
      <span className="truncate">
        {t(`listings.marketChip.${listing.purpose === 'sale' ? 'sale' : 'rent'}`, { pct, commune: listing.commune })}
      </span>
    </p>
  );
}
