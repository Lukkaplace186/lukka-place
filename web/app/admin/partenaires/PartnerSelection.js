'use client';

import { createContext, useContext, useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Power, PowerOff } from 'lucide-react';
import { useToast } from '@/components/Toast';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { useT } from '@/lib/i18n/client';
import { bulkSetPartnerStatusAction } from './bulkActions';

/**
 * Switching partner codes on and off in bulk on the server-rendered
 * /admin/partenaires table (pattern: app/admin/agencies/AgencySelection.js).
 * The page stays a Server Component; the checkboxes, the bulk bar and the
 * "Tout désactiver / Tout activer" buttons are client islands sharing this
 * context. Rendered only for partners.manage (the owner); the action checks
 * it again.
 *
 * `rows` is the page's codes with their own switch ({id, status}); `scope` is
 * the tab and search ({kind, q}) the "Tout…" buttons act on, with `counts`
 * ({active, inactive}) over that whole scope, not just this page.
 */
const SelectionContext = createContext(null);

export function PartnerSelectionProvider({ rows, scope, counts, children }) {
  const t = useT();
  const router = useRouter();
  const { showToast } = useToast();
  const [selected, setSelected] = useState(() => new Set());
  const [pending, startTransition] = useTransition();
  // {status, ids|null, count}: what the open confirmation dialog will do.
  const [request, setRequest] = useState(null);

  const statusById = useMemo(() => new Map(rows.map((row) => [row.id, row.status])), [rows]);
  const pageIds = useMemo(() => rows.map((row) => row.id), [rows]);

  function confirm() {
    const job = request;
    startTransition(async () => {
      let result;
      try {
        result = await bulkSetPartnerStatusAction({ kind: scope.kind, q: scope.q, ids: job.ids }, job.status);
      } catch (err) {
        result = { ok: false, error: err.message };
      }
      setRequest(null);
      if (!result?.ok) {
        showToast({ type: 'error', message: result?.error || t('errors.actionFailed') });
        return;
      }
      setSelected(new Set());
      router.refresh();
      showToast({ type: 'success', message: result.message });
    });
  }

  const value = useMemo(
    () => ({ pageIds, statusById, selected, setSelected, counts, scope, pending, ask: setRequest }),
    [pageIds, statusById, selected, counts, scope, pending],
  );

  const deactivating = request?.status === 'inactive';
  const kindLabel = t(`admin.partners.types.${scope.kind}`);

  return (
    <SelectionContext.Provider value={value}>
      {children}
      <Dialog open={Boolean(request)} onOpenChange={(open) => { if (!open && !pending) setRequest(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {deactivating
                ? t('admin.partners.bulk.confirmDeactivateTitle', { count: request?.count || 0 })
                : t('admin.partners.bulk.confirmActivateTitle', { count: request?.count || 0 })}
            </DialogTitle>
            <DialogDescription>
              {request?.ids
                ? t('admin.partners.bulk.scopeSelection', { count: request?.count || 0 })
                : t(scope.q ? 'admin.partners.bulk.scopeAllSearch' : 'admin.partners.bulk.scopeAll', { kind: kindLabel, q: scope.q || '' })}
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm text-ink-70">
            {deactivating ? t('admin.partners.bulk.deactivateEffect') : t('admin.partners.bulk.activateEffect')}
          </p>
          <p className="text-sm text-ink-70">{t('admin.partners.bulk.nothingDeleted')}</p>
          {scope.kind === 'agency' ? <p className="text-sm text-ink-70">{t('admin.partners.bulk.agencyMarkKept')}</p> : null}
          {scope.kind === 'agent' && !deactivating ? <p className="text-sm text-ink-70">{t('admin.partners.bulk.campaignStillApplies')}</p> : null}
          <DialogFooter>
            <button
              type="button"
              disabled={pending}
              onClick={() => setRequest(null)}
              className="u-btn-secondary u-press inline-flex h-10 items-center justify-center rounded-lg px-4 text-sm font-semibold text-ink"
            >
              {t('common.actions.cancel')}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={confirm}
              className={`u-press inline-flex h-10 items-center justify-center gap-1.5 rounded-lg px-4 text-sm font-bold text-white hover:opacity-90 disabled:opacity-50 ${deactivating ? 'bg-danger' : 'bg-success'}`}
            >
              {deactivating ? <PowerOff strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" /> : <Power strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />}
              {deactivating
                ? t('admin.partners.bulk.confirmDeactivate', { count: request?.count || 0 })
                : t('admin.partners.bulk.confirmActivate', { count: request?.count || 0 })}
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SelectionContext.Provider>
  );
}

/** "Tout désactiver (N)" / "Tout activer (N)": every code of the tab (and search), not just this page. */
export function PartnerBulkAllButtons() {
  const t = useT();
  const { counts, pending, ask } = useContext(SelectionContext);
  if (!counts) return null;
  return (
    <div className="flex flex-wrap gap-2">
      <button
        type="button"
        disabled={pending || counts.active === 0}
        onClick={() => ask({ status: 'inactive', ids: null, count: counts.active })}
        className="u-press u-micro-strong inline-flex h-9 items-center gap-1.5 rounded-lg border border-danger/40 px-3 text-danger hover:bg-danger-tint disabled:opacity-40"
      >
        <PowerOff strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
        {t('admin.partners.bulk.deactivateAll', { count: counts.active })}
      </button>
      <button
        type="button"
        disabled={pending || counts.inactive === 0}
        onClick={() => ask({ status: 'active', ids: null, count: counts.inactive })}
        className="u-press u-micro-strong inline-flex h-9 items-center gap-1.5 rounded-lg border border-success/40 px-3 text-success hover:bg-success-tint disabled:opacity-40"
      >
        <Power strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
        {t('admin.partners.bulk.activateAll', { count: counts.inactive })}
      </button>
    </div>
  );
}

export function PartnerSelectAll() {
  const t = useT();
  const { pageIds, selected, setSelected } = useContext(SelectionContext);
  const all = pageIds.length > 0 && pageIds.every((id) => selected.has(id));
  return (
    <input
      type="checkbox"
      aria-label={t('admin.softDelete.selectPage')}
      checked={all}
      onChange={() => setSelected(all ? new Set() : new Set(pageIds))}
      className="h-4 w-4 accent-blue"
    />
  );
}

export function PartnerSelectBox({ id, name }) {
  const t = useT();
  const { selected, setSelected } = useContext(SelectionContext);
  return (
    <input
      type="checkbox"
      aria-label={t('admin.softDelete.selectRow', { name })}
      checked={selected.has(id)}
      onChange={() =>
        setSelected((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        })
      }
      className="h-4 w-4 accent-blue"
    />
  );
}

/** The bar over the table while codes are ticked: each button counts only the codes it would change. */
export function PartnerBulkBar() {
  const t = useT();
  const { selected, setSelected, statusById, pending, ask } = useContext(SelectionContext);
  if (selected.size === 0) return null;
  const ids = [...selected];
  const toDeactivate = ids.filter((id) => statusById.get(id) === 'active');
  const toActivate = ids.filter((id) => statusById.get(id) !== 'active');
  return (
    <div className="u-card sticky top-2 z-20 flex flex-wrap items-center gap-2 rounded-card bg-ink px-4 py-2 text-white">
      <span className="u-micro-strong">{t('admin.agents.selectedCount', { count: selected.size })}</span>
      <button
        type="button"
        disabled={pending || toDeactivate.length === 0}
        onClick={() => ask({ status: 'inactive', ids: toDeactivate, count: toDeactivate.length })}
        className="u-press u-micro-strong inline-flex h-8 items-center gap-1.5 rounded-md bg-danger/80 px-2.5 hover:bg-danger disabled:opacity-40"
      >
        <PowerOff strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
        {t('admin.partners.bulk.deactivateSelected', { count: toDeactivate.length })}
      </button>
      <button
        type="button"
        disabled={pending || toActivate.length === 0}
        onClick={() => ask({ status: 'active', ids: toActivate, count: toActivate.length })}
        className="u-press u-micro-strong inline-flex h-8 items-center gap-1.5 rounded-md bg-success/80 px-2.5 hover:bg-success disabled:opacity-40"
      >
        <Power strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
        {t('admin.partners.bulk.activateSelected', { count: toActivate.length })}
      </button>
      <button type="button" onClick={() => setSelected(new Set())} className="u-micro ml-auto text-white/75 hover:text-white">
        {t('admin.agents.clearSelection')}
      </button>
    </div>
  );
}
