'use client';

import QueryAlertButton from './QueryAlertButton';
import { similarAlertQuery } from '@/lib/similarSearch';
import { trackWhatsAppSheet } from '@/lib/analyticsClient';
import { useT } from '@/lib/i18n/client';

/**
 * « Recevoir sur WhatsApp les nouveaux biens comme celui-ci » on the return
 * card, after « Oui, c'est envoyé » (2026-12-01, owner: bring customers back
 * — every alert that later sends someone to a new listing is a repeat contact
 * that costs nothing in ads). The same search as the listing page's
 * "M'alerter des biens similaires" (lib/similarSearch.js similarAlertQuery)
 * and the same button (QueryAlertButton: a signed-in customer confirms the
 * criteria, a guest is asked to sign up and the alert is saved once the
 * account exists). Nothing when the listing states too little to search on.
 *
 * `compact` sits under the other agencies' list; otherwise it is the card's
 * whole body. A tap logs [wa-sheet] alert_tap.
 */
export function returnAlertQuery(listing) {
  return similarAlertQuery(listing);
}

export default function ReturnAlertOffer({ listing, placement, compact = false }) {
  const t = useT();
  const query = returnAlertQuery(listing);
  if (!query) return null;
  return (
    <div
      className={compact ? 'mt-3 border-t border-line pt-3' : 'mt-2'}
      onClickCapture={() => trackWhatsAppSheet('alert_tap', listing, placement)}
    >
      {compact ? null : <p className="mb-3 text-[0.8125rem] text-ink-45">{t('listings.waIntent.returnPrompt.alertLead')}</p>}
      <QueryAlertButton query={query} label={t('listings.waIntent.returnPrompt.alertButton')} fullWidth />
    </div>
  );
}
