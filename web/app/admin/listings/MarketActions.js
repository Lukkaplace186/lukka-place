'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/components/Toast';
import { useT } from '@/lib/i18n/client';
import { adminSetMarketStatusAction } from './[id]/actions';

const BUTTON =
  'u-press u-micro-strong inline-flex h-9 items-center gap-1.5 rounded-lg border border-line bg-surface px-3 text-ink transition-colors hover:border-blue disabled:opacity-50';
const FIELD = 'u-focus-ring h-10 w-full rounded-lg border border-line bg-surface px-3 text-sm text-ink';

/** "Marquer loué" / "Marquer vendu" / "Marquer loué / vendu" (a mixed selection). */
export function closeLabelKey(purpose) {
  if (purpose === 'rent') return 'admin.listingMarket.markLet';
  if (purpose === 'sale') return 'admin.listingMarket.markSold';
  return 'admin.listingMarket.markLetOrSold';
}

/**
 * The team's market actions on listings (app/admin/listings/[id]/actions.js
 * adminSetMarketStatusAction), shared by the listing page's "Marché" card and
 * the queue's row menu and selection bar.
 *
 *   requestClose(ids, purpose)  opens the Loué / Vendu dialog: the date is
 *                               required and starts EMPTY (the team often learns
 *                               of a let weeks later; today would be a guess),
 *                               the final price is optional and offered for one
 *                               listing only
 *   run(ids, action)            Plus disponible / Remettre sur le marché, at once
 *
 * One toast per call: how many changed, and the first reason one was skipped.
 */
export function useMarketActions({ onDone } = {}) {
  const t = useT();
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [closing, setClosing] = useState(null); // { ids, purpose }
  const [soldAt, setSoldAt] = useState('');
  const [soldPrice, setSoldPrice] = useState('');

  function run(ids, action, extra = {}) {
    startTransition(async () => {
      let result;
      try {
        result = await adminSetMarketStatusAction({ ids, action, ...extra });
      } catch (err) {
        result = { ok: false, error: err.message };
      }
      if (!result?.ok) {
        showToast({ type: 'error', message: result?.error || t('errors.actionFailed') });
        return;
      }
      const skipped = result.skipped || [];
      const doneCount = (result.done || []).length;
      showToast({
        type: skipped.length && !doneCount ? 'error' : 'success',
        message: [
          doneCount ? t('admin.listingMarket.doneCount', { count: doneCount }) : null,
          skipped.length ? t('admin.listingMarket.skippedCount', { count: skipped.length, first: skipped[0].reason }) : null,
        ].filter(Boolean).join(' '),
      });
      if (doneCount) {
        setClosing(null);
        setSoldAt('');
        setSoldPrice('');
        onDone?.(result);
        router.refresh();
      }
    });
  }

  function requestClose(ids, purpose = null) {
    setSoldAt('');
    setSoldPrice('');
    setClosing({ ids, purpose });
  }

  const today = new Date().toISOString().slice(0, 10);
  const single = closing?.ids?.length === 1;
  const dialog = (
    <Dialog open={Boolean(closing)} onOpenChange={(open) => { if (!open) setClosing(null); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(closeLabelKey(closing?.purpose))}</DialogTitle>
          <DialogDescription>
            {single ? t('admin.listingMarket.closeBodyOne') : t('admin.listingMarket.closeBodyMany', { count: closing?.ids?.length || 0 })}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!soldAt) return;
            run(closing.ids, 'closed', { soldAt, soldPrice: single && soldPrice.trim() ? soldPrice.trim() : null });
          }}
        >
          <label className="flex flex-col gap-1.5">
            <span className="u-micro-strong text-ink-70">{t('common.shared.transactionDate')}</span>
            <input type="date" required max={today} value={soldAt} onChange={(e) => setSoldAt(e.target.value)} className={FIELD} />
          </label>
          {single ? (
            <label className="flex flex-col gap-1.5">
              <span className="u-micro-strong text-ink-70">{t('admin.listingMarket.finalPriceOptional')}</span>
              <input
                type="number"
                min="1"
                step="0.01"
                inputMode="decimal"
                value={soldPrice}
                onChange={(e) => setSoldPrice(e.target.value)}
                className={FIELD}
              />
            </label>
          ) : null}
          <p className="u-micro text-ink-45">
            {single ? t('admin.listingMarket.closeNote') : t('admin.listingMarket.closeNoteMany')}
          </p>
          <DialogFooter>
            <button type="button" className={BUTTON} onClick={() => setClosing(null)}>{t('common.actions.cancel')}</button>
            <button
              type="submit"
              disabled={pending || !soldAt}
              className="u-btn-primary u-press inline-flex h-9 items-center rounded-lg px-3 text-sm font-semibold disabled:opacity-50"
            >
              {t('admin.listingMarket.confirmClose')}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );

  return { run, requestClose, dialog, pending };
}
