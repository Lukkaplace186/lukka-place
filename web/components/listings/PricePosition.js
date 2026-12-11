import { Fragment } from 'react';
import { getT } from '@/lib/i18n/server';
import { getPricePosition } from '@/lib/pricePosition';
import { formatPrice } from '@/lib/format';
import { typeLabel } from '@/lib/listingView';
import { cachedPriceGuides } from '@/lib/browseFeatures';
import { guideForListing } from '@/lib/priceGuideSeo';
import MarketMedianLine, { marketLinks } from './MarketMedianLine';

const LABELS = ['below', 'usual', 'above'];

/**
 * "Loyer dans la fourchette habituelle" — a rental's asking price against
 * comparable adverts, with the range and the count it rests on (owner,
 * 2026-12-11; this reverses "no judgement on the agent's own page").
 *
 * With no label the plain median line takes the slot, and its links stay here
 * when there is one. The green chip under the price (MarketPriceChip) stays
 * silent unless the label is "below", so the page gives one answer.
 * One colour for the three answers: cheap is not "good" and dear is not "bad".
 */
export default async function PricePosition({ listing }) {
  const position = await getPricePosition(listing);
  if (!position) return <MarketMedianLine listing={listing} />;
  const t = await getT();
  const guides = await cachedPriceGuides();
  const links = marketLinks({ listing, guide: guideForListing(guides, listing), t });
  return (
    <div className="flex flex-col gap-2">
      <p className="text-base font-semibold text-ink">{t(`listings.pricePosition.${position.label}`)}</p>
      <div className="flex max-w-xs gap-1" aria-hidden="true">
        {LABELS.map((label) => (
          <span key={label} className={`h-1.5 flex-1 rounded-full ${label === position.label ? 'bg-blue' : 'bg-line'}`} />
        ))}
      </div>
      <p className="u-micro text-ink-70">
        {t('listings.pricePosition.range', {
          type: typeLabel(listing, t),
          beds: t('seo.factBeds', { count: Number(listing.beds) }),
          commune: listing.commune,
          low: formatPrice(position.low, 'sale'),
          high: formatPrice(position.high, 'sale'),
        })}
      </p>
      <p className="u-micro text-ink-45">{t('listings.pricePosition.basis', { count: position.count })}</p>
      {links.length ? (
        <p className="u-micro">{links.map((link, i) => <Fragment key={link.key}>{i ? ' · ' : null}{link}</Fragment>)}</p>
      ) : null}
    </div>
  );
}
