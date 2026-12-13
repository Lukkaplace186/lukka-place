import Link from '@/components/LocaleLink';
import { BarChart3 } from 'lucide-react';
import { getT } from '@/lib/i18n/server';
import { getMarketPositionOnce } from '@/lib/listingPerformance';
import { getRentPosition, pricePositionOff } from '@/lib/rentMedian';
import { formatPrice } from '@/lib/format';
import { typeLabel } from '@/lib/listingView';
import { communeHref } from '@/lib/listingSeo';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { cachedLiveListingsCount } from '@/lib/listingsCached';
import { cachedPriceGuides, priceQuestion } from '@/lib/browseFeatures';
import { guideForListing } from '@/lib/priceGuideSeo';
import { communeLabel } from '@/lib/cities';

/**
 * Hidden until the whole site has this many live listings (owner decision,
 * 2026-11-03): with a few hundred, a commune's "median" rests on a handful
 * of asks and reads as a market figure it is not. It comes back by itself
 * once the catalogue reaches the threshold — nothing to deploy.
 */
export const MARKET_MEDIAN_MIN_LIVE_LISTINGS = 1000;

/**
 * "Loyer médian demandé à Limete (appartement, 2 chambres) : 1 200 $ / mois —
 * 7 annonces comparables en ligne." The public half of the market position the
 * agent sees on their listing page (lib/listingPerformance.js).
 *
 * Deliberately narrower than the agent's view:
 *  - only a like-for-like median (same type, or same type AND bedrooms) —
 *    never the whole-commune figure, which mixes studios with villas;
 *  - only at MARKET_MIN_SAMPLE (5) comparables or more, count printed beside it;
 *  - no "+8 %" against this listing here: how the price compares is said
 *    once, in the chip under it (MarketPriceChip, owner, 2026-12-12).
 * Since 2026-12-13 (owner) a rental with 20+ like-for-like adverts shows the
 * median over every source we hold (scope 'market', lib/rentMedian.js), the
 * one the chip uses. The levels above, our listings only, are the fallback.
 *
 * `PRICE_POSITION=off` hides the median with the chip, sales included (owner,
 * 2026-12-13, until there is more data): not a fallback to our own listings,
 * which would be the thinner figure. The price guide link stays.
 *
 * Nothing renders otherwise, and a failed read renders nothing.
 *
 * Since 2026-11-21 the line also links the price guide page for the listing's
 * commune × bedrooms when one is published (lib/priceGuideSeo.js
 * guideForListing: long-term rentals only). Below the threshold that link is
 * the whole line — the guide's question, no figure.
 */
export default async function MarketMedianLine({ listing }) {
  const [live, guides] = await Promise.all([
    cachedLiveListingsCount().catch(() => 0),
    cachedPriceGuides(),
  ]);
  // The price guide for this commune × bedrooms (2026-11-21, marketing plan),
  // when one is published: a link only, no figure, so it does not bring back
  // the median the owner hid below MARKET_MEDIAN_MIN_LIVE_LISTINGS.
  const guide = guideForListing(guides, listing);
  const position = live >= MARKET_MEDIAN_MIN_LIVE_LISTINGS && !pricePositionOff()
    ? (await getRentPosition(listing)) || await getMarketPositionOnce(listing).catch(() => null)
    : null;
  const showMedian = Boolean(position) && position.median != null && (position.scope === 'market' || ['beds', 'type'].includes(position.scope));
  if (!showMedian && !guide) return null;
  const t = await getT();
  const guideLink = guide ? (
    <Link href={`/combien-coute/${guide.slug}`} className="font-semibold text-blue-deep underline-offset-2 hover:underline">
      {priceQuestion(t, { beds: guide.beds, commune: communeLabel(guide.commune) })}
    </Link>
  ) : null;
  if (!showMedian) {
    return (
      <p className="u-micro flex items-start gap-2 text-ink-70">
        <BarChart3 size={16} strokeWidth={ICON_STROKE_WIDTH} className="mt-0.5 flex-none text-ink-45" aria-hidden="true" />
        <span>
          {t('listings.marketMedian.guide')}
          {' '}
          {guideLink}
        </span>
      </p>
    );
  }
  const kind = typeLabel(listing, t);
  const vars = {
    label: t(`listings.marketMedian.${listing.purpose === 'sale' ? 'sale' : 'rent'}`),
    commune: listing.commune,
    type: kind ? kind.charAt(0).toLowerCase() + kind.slice(1) : '',
    beds: t('seo.factBeds', { count: Number(listing.beds) }),
    median: formatPrice(position.median, listing.purpose, 'mois'),
    count: position.n,
  };
  const href = communeHref(listing);
  return (
    <p className="u-micro flex items-start gap-2 text-ink-70">
      <BarChart3 size={16} strokeWidth={ICON_STROKE_WIDTH} className="mt-0.5 flex-none text-ink-45" aria-hidden="true" />
      <span>
        {t(`listings.marketMedian.${position.scope}`, vars)}
        {href ? (
          <>
            {' · '}
            <Link href={href} className="font-semibold text-blue-deep underline-offset-2 hover:underline">
              {t('listings.marketMedian.more', { commune: listing.commune })}
            </Link>
          </>
        ) : null}
        {guideLink ? (
          <>
            {' · '}
            {guideLink}
          </>
        ) : null}
      </span>
    </p>
  );
}
