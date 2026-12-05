'use client';

import { CircleSlash, Handshake, RotateCcw } from 'lucide-react';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { useT } from '@/lib/i18n/client';
import { closeLabelKey, useMarketActions } from '../MarketActions';

const BUTTON =
  'u-press u-micro-strong inline-flex h-9 items-center gap-1.5 rounded-lg border border-line bg-surface px-3 text-ink transition-colors hover:border-blue disabled:opacity-50';

const STATE_LABEL_KEYS = {
  on_market: 'admin.listingMarket.state.onMarket',
  under_offer: 'admin.listingMarket.state.underOffer',
  let: 'admin.listingMarket.state.let',
  sold: 'admin.listingMarket.state.sold',
  closed: 'admin.listingMarket.state.closed',
  off_market: 'admin.listingMarket.state.offMarket',
};

/**
 * "Marché" — is this listing still to let / for sale? The team says it for
 * agents who never report it: Loué or Vendu (by the listing's purpose, with the
 * real date and, if known, the final price), Plus disponible (off the site, no
 * transaction), and Remettre sur le marché to undo either. Approved listings
 * only; moderation stays in the decision panel.
 *
 * `state` is lib/adminListings.js adminMarketState(listing).
 */
export default function ListingMarketPanel({ listingId, purpose, state, soldAt, soldPrice }) {
  const t = useT();
  const { run, requestClose, dialog, pending } = useMarketActions();
  const closed = state === 'let' || state === 'sold' || state === 'closed';
  const open = state === 'on_market' || state === 'under_offer';

  return (
    <section className="u-card flex flex-col gap-3 rounded-card bg-surface p-5">
      {dialog}
      <h2 className="u-title-card text-ink">{t('admin.listingMarket.title')}</h2>
      <p className="u-micro text-ink-70">
        <span className="u-micro-strong text-ink">{t(STATE_LABEL_KEYS[state] || STATE_LABEL_KEYS.on_market)}</span>
        {closed && soldAt ? ` · ${t('admin.listingMarket.closedOn', { date: soldAt })}` : ''}
        {closed ? ` · ${soldPrice != null ? t('admin.listingMarket.finalPrice', { price: Number(soldPrice).toLocaleString('fr-FR') }) : t('admin.listingMarket.noFinalPrice')}` : ''}
      </p>
      {state === 'off_market' ? <p className="u-micro text-ink-45">{t('admin.listingMarket.offMarketNote')}</p> : null}

      <div className="flex flex-wrap gap-2">
        {open ? (
          purpose === 'rent' || purpose === 'sale' ? (
            <button type="button" className={BUTTON} disabled={pending} onClick={() => requestClose([listingId], purpose)}>
              <Handshake strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
              {t(closeLabelKey(purpose))}
            </button>
          ) : (
            <p className="u-micro text-warning">{t('admin.listingMarket.errors.noPurpose', { id: listingId })}</p>
          )
        ) : null}
        {state === 'on_market' || state === 'under_offer' ? (
          <button type="button" className={BUTTON} disabled={pending} onClick={() => run([listingId], 'unavailable')}>
            <CircleSlash strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
            {t('admin.listingMarket.markUnavailable')}
          </button>
        ) : null}
        {!open ? (
          <button type="button" className={BUTTON} disabled={pending} onClick={() => run([listingId], 'back_on_market')}>
            <RotateCcw strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
            {t('admin.listingMarket.backOnMarket')}
          </button>
        ) : null}
      </div>
      {closed ? <p className="u-micro text-ink-45">{t('admin.listingMarket.reopenNote')}</p> : null}
    </section>
  );
}
