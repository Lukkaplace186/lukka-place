'use client';

import { ChevronRight } from 'lucide-react';
import Price from '@/components/Price';
import SafeImage from '@/components/SafeImage';
import { feedLocationLine, listingImages } from '@/lib/listingView';
import { trackWhatsAppSheet } from '@/lib/analyticsClient';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { useT } from '@/lib/i18n/client';
import ReturnAlertOffer from './ReturnAlertOffer';

/**
 * Close matches from OTHER agencies, shown in the « Votre message est parti ? »
 * card after « Oui, c'est envoyé » (components/WhatsAppIntentSheet.js,
 * 2026-11-29). Its own chunk, loaded only when the card shows it, so the
 * listing-card button stays light. Each row is a plain link to the listing.
 *
 * @param {{listings: Object[], source: Object, placement?: string}} props
 *   `listings` from GET /api/listings/:id/other-agencies (otherAgencyCard).
 */
export default function OtherAgenciesList({ listings, source, placement }) {
  const t = useT();
  return (
    <>
      <p className="mt-1 text-[0.8125rem] text-ink-45">{t('listings.waIntent.returnPrompt.othersLead')}</p>
      <ul className="mt-3 flex flex-col gap-2">
        {listings.map((other) => {
          const photo = listingImages(other)[0] || null;
          const place = feedLocationLine(other);
          return (
            <li key={other.id}>
              <a
                href={`/listings/${other.id}`}
                onClick={() => trackWhatsAppSheet('others_open', source, placement)}
                className="u-press u-focus-ring flex min-h-16 items-center gap-3 rounded-xl border border-line p-2 transition-colors hover:border-blue"
              >
                <span className="relative h-14 w-16 shrink-0 overflow-hidden rounded-lg bg-canvas">
                  {photo ? <SafeImage src={photo} alt="" fill sizes="64px" className="object-cover" /> : null}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="u-tabular text-sm font-semibold text-ink">
                    <Price
                      amount={other.price}
                      purpose={other.purpose}
                      pricePeriod={other.price_period}
                      currency={other.currency}
                      priceOriginal={other.price_original}
                      periodClassName="ml-1 text-xs font-normal text-ink-45"
                    />
                  </span>
                  {other.title ? <span className="truncate text-[0.8125rem] text-ink-70">{other.title}</span> : null}
                  {place || other.agency_name ? (
                    <span className="truncate text-xs text-ink-45">{[place, other.agency_name].filter(Boolean).join(' · ')}</span>
                  ) : null}
                </span>
                <ChevronRight strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 shrink-0 text-ink-45" aria-hidden="true" />
              </a>
            </li>
          );
        })}
      </ul>
      {/* The alert for listings like the one just contacted, under the list. */}
      <ReturnAlertOffer listing={source} placement={placement} compact />
    </>
  );
}
