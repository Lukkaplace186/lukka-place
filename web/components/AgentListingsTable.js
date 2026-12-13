'use client';

import { useEffect, useMemo, useOptimistic, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { AlertTriangle, Archive, ArchiveRestore, CheckSquare, Eye, ExternalLink, Image as ImageIcon, MousePointerClick, Pencil, RotateCcw, Trash2 } from 'lucide-react';
import SafeImage from './SafeImage';
import AgentListingActionsMenu from './AgentListingActionsMenu';
import AgentListingWhatsAppButton from './AgentListingWhatsAppButton';
import { agentListingState } from '@/lib/agentListingFilters';
import { formatPrice, formatPriceCdf } from '@/lib/format';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { usableImageSrc } from '@/lib/listingView';
import {
  updateListingStatusAction,
  updateListingPriceAction,
  bulkMarkUnderOfferAction,
  bulkSetArchivedAction,
  bulkDeleteListingsAction,
} from '@/app/compte/agent/actions';
import { getWhatsAppCaptionsAction } from '@/app/compte/agent/shareActions';
import { shareBlocker } from '@/lib/listingShareCopy';
import { useToast } from './Toast';
import { actionFailureToast } from '@/lib/actionFailure';
import { useT } from '@/lib/i18n/client';
import { LISTING_TIME_ZONE } from '@/lib/listingView';
import { announceListingQuota } from '@/lib/listingQuotaRules';
import { gapLabelKey, listingGapHref, MIN_PHOTOS } from '@/lib/completenessRules';

/**
 * ONE status per card (2026-09-28). The state itself comes from
 * lib/agentListingFilters.js, the same rule the filter chips and the
 * overview's "Biens en ligne" count with. Colours (2026-10-05): En ligne
 * green, En revue amber, Sous offre royal, Refusée red, the rest grey. The
 * grey "Brouillon" belongs to a form saved on the phone and not yet sent
 * (CreateListingDialog), never to a listing waiting for moderation.
 */
const LISTING_STATE = {
  closed: { labelKey: null, className: 'bg-canvas-deep text-ink-70' },
  archived: { labelKey: 'agent.listings.state.archived', className: 'bg-canvas-deep text-ink-70' },
  rejected: { labelKey: 'agent.listings.state.rejected', className: 'bg-danger-tint text-danger' },
  pending: { labelKey: 'agent.listings.state.pending', className: 'bg-warning-tint text-warning-ink' },
  under_offer: { labelKey: 'agent.listings.state.underOffer', className: 'bg-blue-tint text-blue-deep' },
  live: { labelKey: 'agent.listings.state.live', className: 'bg-success-tint text-success' },
};

const listingState = agentListingState;

const LONG_PRESS_MS = 500;

function shortDate(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  // Kinshasa calendar on both server and client, or hydration mismatches (lib/listingView.js).
  return new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: LISTING_TIME_ZONE }).format(date);
}

// Written out as a full literal (not composed or .replace()-d at runtime):
// Tailwind scans source text, so an arbitrary-value class it never sees
// spelled out simply doesn't get generated (see web/CLAUDE.md). One extra
// column versus the previous grid — a checkbox — for bulk selection.
const GRID_COLS =
  'lg:grid-cols-[2.25rem_minmax(0,2fr)_minmax(0,1fr)_minmax(0,0.7fr)_minmax(0,0.7fr)_minmax(0,1.2fr)_minmax(0,0.85fr)]';

/**
 * The Mes biens row list — a client component (unlike the surrounding
 * server-rendered page) because bulk selection, inline price editing and
 * optimistic status changes are all genuinely per-visit UI state that has
 * no business living in a URL or a database round trip.
 *
 * Three things worth knowing about the choices made here:
 *
 *  - **No bulk "Marquer comme loué / vendu".** That status can only be
 *    reached with a real final sale price (markListingSoldAction) — there is
 *    no honest single price to apply across a batch of different listings.
 *    The bulk bar offers "Marquer sous compromis" instead, which carries no
 *    such requirement. See actions.js's bulkMarkUnderOfferAction doc
 *    comment for the same reasoning at the server boundary.
 *  - **Optimistic updates via `useOptimistic`.** A status change or a saved
 *    price appears instantly; the real server action still runs underneath
 *    and `router.refresh()` reconciles the list with what actually got
 *    written. A failure reverts (React re-renders from the last committed
 *    `listings` prop) and shows a toast — it never leaves the row silently
 *    lying about its own state.
 *  - **The listing title links to the public detail page** (`/listings/id`,
 *    new tab) — the actual live route (there is no `/biens/id` on the
 *    public site). Editing still lives behind the row's own actions menu,
 *    so the title's click target is unambiguous: "see it live", not "edit
 *    it".
 */
// `gapsByListing`: { [listingId]: { gaps, photoCount } } from lib/completeness.js
// getAgentListingGaps — only listings with at least one gap. Absent means the
// listing is complete (or the read failed) and the card shows no hint.
//
// On a phone (2026-09-23): the status is a small tag beside the price and
// changes from the row's "…" menu — the full-width "Actif" select took a
// whole row per card. Checkboxes appear only in selection mode ("Sélectionner"
// in the card header, or a long press on a card), since bulk actions are the
// exception and the boxes cost every card a column. From `lg` up the table is
// unchanged: checkbox and status columns are always there.
export default function AgentListingsTable({ listings, perListingStats, gapsByListing = {}, title, action, emptyMessage }) {
  const t = useT();
  const router = useRouter();
  const { showToast } = useToast();
  const [pending, startTransition] = useTransition();
  const [selected, setSelected] = useState(() => new Set());
  const [bulkPending, setBulkPending] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const pressTimer = useRef(null);
  const pressAt = useRef(null);
  const longPressed = useRef(false);

  // Each live listing's WhatsApp caption, read once for the whole page so the
  // card's direct share button is a ready link at tap time
  // (AgentListingWhatsAppButton explains why it cannot be fetched on tap).
  const [captions, setCaptions] = useState({});
  const captionIdsKey = listings
    .filter((l) => !shareBlocker(l))
    .map((l) => l.id)
    .join(',');
  useEffect(() => {
    if (!captionIdsKey) return undefined;
    let cancelled = false;
    getWhatsAppCaptionsAction(captionIdsKey.split(',').map(Number))
      .then((result) => {
        if (!cancelled && result?.ok) setCaptions(result.captions);
      })
      .catch(() => {}); // the button falls back to the short message
    return () => {
      cancelled = true;
    };
  }, [captionIdsKey]);

  const [optimisticListings, applyOptimistic] = useOptimistic(listings, (state, patch) => {
    if (patch.type === 'update') {
      return state.map((l) => (l.id === patch.id ? { ...l, ...patch.changes } : l));
    }
    if (patch.type === 'remove') {
      const ids = new Set(patch.ids);
      return state.filter((l) => !ids.has(l.id));
    }
    return state;
  });

  const selectableIds = useMemo(
    () => optimisticListings.filter((l) => l.listing_status !== 'closed').map((l) => l.id),
    [optimisticListings],
  );
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));

  // Drives whether the bulk bar offers Archiver or Remettre en ligne. Only
  // flips to "restore" when EVERY selected row is already archived — a mixed
  // selection archives, which is the non-destructive read of an ambiguous
  // intent (nothing leaves the public site by surprise on the way back).
  const allSelectedArchived = useMemo(() => {
    if (selected.size === 0) return false;
    return optimisticListings
      .filter((l) => selected.has(l.id))
      .every((l) => Number(l.status) === 0);
  }, [optimisticListings, selected]);

  function toggleOne(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected((prev) => (allSelected ? new Set() : new Set(selectableIds)));
  }

  function clearSelection() {
    setSelected(new Set());
    setSelecting(false);
  }

  // Long press on a card (touch only) enters selection mode with that card
  // selected — the gesture phones already use for "select" in every list.
  function pressStart(event, listing) {
    if (event.pointerType !== 'touch' || listing.listing_status === 'closed') return;
    longPressed.current = false;
    pressAt.current = { x: event.clientX, y: event.clientY };
    clearTimeout(pressTimer.current);
    pressTimer.current = setTimeout(() => {
      longPressed.current = true;
      setSelecting(true);
      setSelected((prev) => new Set(prev).add(listing.id));
      navigator.vibrate?.(10);
    }, LONG_PRESS_MS);
  }

  function pressEnd() {
    clearTimeout(pressTimer.current);
  }

  // A finger never holds perfectly still; only a real scroll cancels.
  function pressMove(event) {
    const from = pressAt.current;
    if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > 10) pressEnd();
  }

  // `undoable`: the badge tap (Sous compromis → disponible) is one touch on a
  // phone, so its toast carries "Annuler" to put it straight back.
  function handleStatusChange(listing, status, { undoable = false } = {}) {
    const previous = listing.listing_status;
    startTransition(async () => {
      applyOptimistic({ type: 'update', id: listing.id, changes: { listing_status: status, sold_price: null } });
      try {
        const formData = new FormData();
        formData.set('listing_status', status);
        await updateListingStatusAction(listing.id, formData);
        showToast({
          type: 'success',
          message: status === 'active' ? t('agent.listings.madeAvailable') : t('agent.listings.madeUnderOffer'),
          action: undoable && previous && previous !== status
            ? { label: t('agent.listings.undo'), onClick: () => handleStatusChange({ ...listing, listing_status: status }, previous) }
            : undefined,
        });
        router.refresh();
      } catch (err) {
        showToast(actionFailureToast(t, err));
        router.refresh();
      }
    });
  }

  function handlePriceSave(listing, rawValue) {
    const value = Number.parseFloat(rawValue);
    if (!Number.isFinite(value) || value <= 0) {
      showToast({ type: 'error', message: t('agent.listings.invalidPrice') });
      return;
    }
    startTransition(async () => {
      // The row displays price_original in the listing's own currency (see
      // PriceCell below), so patching that field optimistically is enough
      // for a USD listing — the display and the write are the same number.
      // For an FC listing the real canonical `price` (USD) also changes
      // server-side (converted at the current dated rate), but that
      // conversion needs the live admin-editable rate this client component
      // doesn't hold; the display isn't affected in the meantime since it
      // reads price_original, not price, and router.refresh() below picks
      // up the real converted figure once the write completes.
      applyOptimistic({ type: 'update', id: listing.id, changes: { price_original: value } });
      const formData = new FormData();
      formData.set('price', String(value));
      formData.set('currency', listing.currency || 'USD');
      try {
        const result = await updateListingPriceAction(listing.id, formData);
        if (!result.ok) {
          showToast({ type: 'error', message: result.error });
        }
      } catch (err) {
        // The optimistic price reverts on its own when the transition ends.
        showToast(actionFailureToast(t, err));
      }
      router.refresh();
    });
  }

  function handleBulkUnderOffer() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkPending(true);
    startTransition(async () => {
      // useOptimistic's reducer patches one id per dispatch — applied once
      // per selected row, all synchronously before the first `await` below,
      // so React batches them into one optimistic render.
      for (const id of ids) {
        applyOptimistic({ type: 'update', id, changes: { listing_status: 'under_offer', sold_price: null } });
      }
      try {
        const result = await bulkMarkUnderOfferAction(ids);
        showToast({
          type: 'success',
          message: t('agent.listings.markedUnderOffer', { count: result.updated }),
        });
      } catch (err) {
        showToast(actionFailureToast(t, err));
      }
      clearSelection();
      setBulkPending(false);
      router.refresh();
    });
  }

  function handleBulkArchive(archived) {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkPending(true);
    startTransition(async () => {
      for (const id of ids) {
        applyOptimistic({ type: 'update', id, changes: { status: archived ? 0 : 1 } });
      }
      try {
        const result = await bulkSetArchivedAction(ids, archived);
        if (result?.quota) {
          announceListingQuota(result.quota);
          clearSelection();
          setBulkPending(false);
          router.refresh();
          return;
        }
        showToast({
          type: 'success',
          message: archived
            ? t('agent.listings.bulkArchived', { count: result.updated })
            : t('agent.listings.bulkUnarchived', { count: result.updated }),
        });
      } catch (err) {
        showToast(actionFailureToast(t, err));
      }
      clearSelection();
      setBulkPending(false);
      router.refresh();
    });
  }

  function handleBulkDelete() {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkPending(true);
    startTransition(async () => {
      applyOptimistic({ type: 'remove', ids });
      try {
        const result = await bulkDeleteListingsAction(ids);
        showToast({
          type: result.failed > 0 ? 'error' : 'success',
          message:
            result.failed > 0
              ? t('agent.listings.bulkDeletedWithFailures', { deleted: result.deleted, failed: result.failed })
              : t('agent.listings.bulkDeleted', { count: result.deleted }),
        });
      } catch (err) {
        showToast(actionFailureToast(t, err));
      }
      clearSelection();
      setConfirmBulkDelete(false);
      setBulkPending(false);
      router.refresh();
    });
  }

  return (
    <>
      <div className="flex items-center justify-end gap-3 border-b border-line px-3 py-3 sm:justify-between sm:px-6 sm:py-5">
        {/* The "Tous 19" chip already says it on a phone, where the two buttons need the row. */}
        <div className="u-title-card min-w-0 truncate text-ink max-sm:sr-only">{title}</div>
        <div className="flex shrink-0 items-center gap-2">
          {optimisticListings.length > 0 && (
            <button
              type="button"
              onClick={() => (selecting ? clearSelection() : setSelecting(true))}
              aria-pressed={selecting}
              className="u-press inline-flex h-10 items-center gap-1.5 rounded-lg px-2.5 text-[0.8125rem] font-bold text-ink-70 hover:bg-canvas-alt lg:hidden"
            >
              <CheckSquare strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
              {selecting ? t('agent.listings.doneSelecting') : t('agent.listings.select')}
            </button>
          )}
          {action}
        </div>
      </div>

      {optimisticListings.length === 0 && (
        <div className="px-4 py-12 text-center text-sm text-ink-45 sm:px-6 sm:py-16">{emptyMessage}</div>
      )}

      <div
        // lg:gap-3 must match the data rows below exactly — without it the
        // header's columns are each slightly wider than the rows spend on
        // gaps, so every column label sits off its own column.
        // GRID_COLS must stay identical to `.agent-listing-row`'s lg columns
        // in app/globals.css, or every label sits off its own column.
        className={`hidden ${optimisticListings.length === 0 ? '' : `${GRID_COLS} lg:grid`} items-center gap-3 bg-canvas-alt px-6 py-3 text-[0.6875rem] font-bold uppercase tracking-[0.14em] text-ink-35`}
      >
        <input
          type="checkbox"
          checked={allSelected}
          onChange={toggleAll}
          aria-label={t('agent.listings.selectAll')}
          disabled={selectableIds.length === 0}
          className="h-4 w-4 rounded-sm accent-[var(--blue)]"
        />
        <div>{t('agent.listings.columns.property')}</div>
        <div>{t('agent.listings.columns.price')}</div>
        <div>{t('agent.listings.columns.views')}</div>
        <div>{t('agent.listings.columns.clicks')}</div>
        <div>{t('agent.listings.columns.status')}</div>
        <div className="text-right">{t('agent.listings.columns.actions')}</div>
      </div>

      {/* No box of its own; in the store app the rows enter one after the other (app/globals.css). */}
      <div className="app-stagger contents">
      {optimisticListings.map((listing) => {
        const isClosed = listing.listing_status === 'closed';
        const state = listingState(listing);
        // The public page exists only for a live (or under-offer) listing;
        // anything else would open a 404, so the title opens the editor then.
        const isPublic = state === 'live' || state === 'under_offer';
        const editHref = `/compte/agent/biens/${listing.id}/edit`;
        const badge = (
          <ListingStateBadge
            listing={listing}
            state={state}
            onMakeAvailable={() => handleStatusChange(listing, 'active', { undoable: true })}
          />
        );
        const isSelected = selected.has(listing.id);

        return (
          // `agent-listing-row` (app/globals.css) owns the layout: named grid
          // areas on a phone, the seven-column table row at lg. It replaced a
          // single flex-wrap line, which on a 375px screen squeezed the title
          // block to nothing and left the price sitting against the photo.
          <div
            key={listing.id}
            className={`agent-listing-row border-t border-line px-3 py-3 sm:px-6 lg:py-4 ${selecting ? 'is-selecting' : ''} ${
              isSelected ? 'bg-blue-tint/40' : ''
            }`}
            onPointerDown={(event) => pressStart(event, listing)}
            onPointerUp={pressEnd}
            onPointerCancel={pressEnd}
            onPointerMove={pressMove}
            onContextMenu={(event) => {
              if (longPressed.current) event.preventDefault();
            }}
          >
            <input
              type="checkbox"
              checked={isSelected}
              onChange={() => toggleOne(listing.id)}
              disabled={isClosed}
              aria-label={t('agent.listings.selectOne', { title: listing.title })}
              className="alr-check h-4 w-4 shrink-0 rounded-sm accent-[var(--blue)] disabled:opacity-30"
            />

            <div className="alr-main">
              {/* Photo → the editor; title → the live page (new tab). Two
                  targets, two meanings, the way agents asked for them. */}
              <Link
                href={editHref}
                aria-label={`${t('agent.listings.edit')} — ${listing.title}`}
                className="alr-thumb grid h-[5.5rem] w-[5.5rem] shrink-0 place-items-center overflow-hidden rounded-[10px] bg-canvas-deep text-ink-25 lg:h-12 lg:w-16"
              >
                {usableImageSrc(listing.featured_image) ? (
                  <SafeImage
                    src={listing.featured_image}
                    alt=""
                    width={88}
                    height={88}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <ImageIcon strokeWidth={ICON_STROKE_WIDTH} className="h-[1.125rem] w-[1.125rem]" />
                )}
              </Link>
              <div className="alr-info">
                <Link
                  href={isPublic ? `/listings/${listing.id}` : editHref}
                  {...(isPublic ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                  className="group flex max-w-full items-start gap-1 text-sm font-bold text-ink hover:text-blue-deep hover:underline"
                  title={isPublic ? t('agent.listings.viewPublic') : t('agent.listings.notPublishedYet')}
                >
                  {/* Two lines on a phone, one truncated line in the table. */}
                  <span className="line-clamp-2 lg:truncate">{listing.title}</span>
                  {isPublic && (
                    <ExternalLink
                      strokeWidth={ICON_STROKE_WIDTH}
                      aria-hidden="true"
                      className="mt-1 h-3 w-3 shrink-0 text-ink-35 group-hover:text-blue-deep"
                    />
                  )}
                </Link>
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-45">
                  {listing.reference && (
                    <span className="u-ref max-w-full truncate rounded bg-canvas-alt px-1.5 py-0.5 text-[0.6875rem] font-semibold text-ink-70">
                      Réf. {listing.reference}
                    </span>
                  )}
                  <span className="max-w-full truncate">{listing.quartier || 'Localisation non précisée'}</span>
                </div>
                {gapsByListing[String(listing.id)] && (
                  <ListingGapHint listingId={listing.id} {...gapsByListing[String(listing.id)]} />
                )}
              </div>
            </div>

            <div className="alr-price flex flex-wrap items-center gap-x-2 gap-y-1">
              <PriceCell listing={listing} isClosed={isClosed} onSave={(value) => handlePriceSave(listing, value)} />
              <span className="lg:hidden">{badge}</span>
            </div>

            {/* One line on a phone; `display: contents` at lg puts these two
                back in their own table columns. */}
            <div className="alr-stats">
              {/* The count opens the listing's own page — the full funnel and
                  the owner's report link (app/compte/agent/biens/[id]). */}
              <Link
                href={`/compte/agent/biens/${listing.id}`}
                title={t('agent.listings.viewsInline')}
                className="u-tabular inline-flex items-center gap-1 text-xs text-ink-45 underline-offset-2 hover:text-blue hover:underline lg:text-sm lg:text-ink-70"
              >
                <Eye strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5 lg:hidden" aria-hidden="true" />
                {(perListingStats.views[listing.id] || 0).toLocaleString('fr-FR')}
                <span className="lg:hidden"> {t('agent.listings.viewsUnit', { count: perListingStats.views[listing.id] || 0 })}</span>
              </Link>

              <div className="u-tabular inline-flex items-center gap-1 text-xs text-ink-45 lg:text-sm lg:text-ink-70" title={t('agent.listings.clicksInline')}>
                <MousePointerClick strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5 lg:hidden" aria-hidden="true" />
                {(perListingStats.clicks[listing.id] || 0).toLocaleString('fr-FR')}
                <span className="lg:hidden"> {t('agent.listings.clicksUnit', { count: perListingStats.clicks[listing.id] || 0 })}</span>
              </div>
            </div>

            <div className="alr-status">{badge}</div>

            <div className="alr-actions">
              <Link
                href={editHref}
                className="u-press inline-flex h-11 items-center justify-center gap-1.5 rounded-lg text-sm font-bold text-ink ring-1 ring-inset ring-ink-25 hover:bg-canvas-alt lg:hidden"
              >
                <Pencil strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" aria-hidden="true" />
                {t('agent.listings.edit')}
              </Link>
              {isPublic && !shareBlocker(listing) ? (
                <AgentListingWhatsAppButton
                  listing={listing}
                  caption={captions[String(listing.id)]}
                  className="u-press inline-flex h-11 items-center justify-center gap-1.5 rounded-lg text-sm font-bold text-green-ink ring-1 ring-inset ring-ink-25 hover:bg-canvas-alt lg:hidden"
                >
                  {t('agent.listings.share')}
                </AgentListingWhatsAppButton>
              ) : (
                <span
                  aria-disabled="true"
                  title={t('agent.listings.notPublishedYet')}
                  className="inline-flex h-11 items-center justify-center rounded-lg text-sm font-bold text-ink-35 ring-1 ring-inset ring-line lg:hidden"
                >
                  {t('agent.listings.share')}
                </span>
              )}
              <AgentListingActionsMenu
                listing={listing}
                isClosed={isClosed}
                caption={captions[String(listing.id)]}
                onStatusChange={(status) => handleStatusChange(listing, status)}
              />
            </div>
          </div>
        );
      })}
      </div>

      {selected.size > 0 && (
        // Clears the phone's fixed bottom nav (AgentSidebar, 4.5rem + the home
        // indicator's safe area, 2026-12-09); at
        // bottom-5 the bulk bar sat on top of it.
        <div className="pointer-events-none fixed inset-x-0 bottom-[calc(5.25rem+env(safe-area-inset-bottom))] z-40 flex justify-center px-3 lg:bottom-8 lg:pl-[260px]">
          <div className="u-lift pointer-events-auto flex flex-wrap items-center gap-2 rounded-2xl bg-ink px-4 py-3 text-white sm:gap-3 sm:rounded-full sm:px-5">
            <span className="u-tabular text-[0.8125rem] font-bold">
              {selected.size} sélectionné{selected.size === 1 ? '' : 's'}
            </span>
            <span className="h-4 w-px bg-white/25" aria-hidden="true" />
            <button
              type="button"
              onClick={handleBulkUnderOffer}
              disabled={pending || bulkPending}
              className="u-press rounded-full bg-white/15 px-3.5 py-1.5 text-[0.8125rem] font-bold text-white transition-colors hover:bg-white/25 disabled:opacity-50"
            >
              {t('agent.listings.markUnderOffer')}
            </button>
            <button
              type="button"
              onClick={() => handleBulkArchive(!allSelectedArchived)}
              disabled={pending || bulkPending}
              className="u-press inline-flex items-center gap-1.5 rounded-full bg-white/15 px-3.5 py-1.5 text-[0.8125rem] font-bold text-white transition-colors hover:bg-white/25 disabled:opacity-50"
            >
              {allSelectedArchived ? (
                <ArchiveRestore strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" />
              ) : (
                <Archive strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" />
              )}
              {allSelectedArchived ? 'Remettre en ligne' : 'Archiver'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmBulkDelete(true)}
              disabled={pending || bulkPending}
              className="u-press inline-flex items-center gap-1.5 rounded-full bg-danger/90 px-3.5 py-1.5 text-[0.8125rem] font-bold text-white transition-colors hover:bg-danger disabled:opacity-50"
            >
              <Trash2 strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" />
              {t('common.actions.delete')}
            </button>
            <button
              type="button"
              onClick={clearSelection}
              className="u-press rounded-full px-3 py-1.5 text-[0.8125rem] font-semibold text-white/70 hover:text-white"
            >
              {t('common.actions.cancel')}
            </button>
          </div>
        </div>
      )}

      {confirmBulkDelete && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 px-4"
        >
          <div className="u-card w-full max-w-sm rounded-card bg-surface p-4 sm:p-6">
            <h2 className="u-title-card text-ink">
              {t('agent.listings.deleteBulkTitle', { count: selected.size })}
            </h2>
            <p className="mt-2 text-sm text-ink-45">{t('agent.listings.deleteConfirm')}</p>
            <div className="mt-6 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setConfirmBulkDelete(false)}
                className="u-press inline-flex h-11 items-center rounded-lg px-4 text-sm font-semibold text-ink-45 hover:bg-canvas-alt hover:text-ink"
              >
                {t('common.actions.cancel')}
              </button>
              <button
                type="button"
                onClick={handleBulkDelete}
                disabled={bulkPending}
                className="u-press h-11 rounded-lg bg-danger px-5 text-sm font-bold text-white disabled:opacity-60"
              >
                {bulkPending ? t('agent.listings.deleting') : t('agent.listings.deletePermanently')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * The card's one status. "Sous compromis" is a button: tapping it puts the
 * listing back on the market (with an "Annuler" on the toast), because agents
 * reported no way back from it — the menu item existed but nobody found it.
 */
function ListingStateBadge({ listing, state, onMakeAvailable }) {
  const t = useT();
  const style = LISTING_STATE[state];
  const label =
    state === 'closed'
      ? listing.purpose === 'rent'
        ? t('agent.listings.let')
        : t('agent.listings.state.sold')
      : t(style.labelKey);
  const base = `inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[0.6875rem] font-bold ${style.className}`;

  if (state === 'under_offer') {
    return (
      <button
        type="button"
        onClick={onMakeAvailable}
        title={t('agent.listings.markActive')}
        aria-label={`${label} — ${t('agent.listings.markActive')}`}
        className={`${base} u-press relative u-hit hover:brightness-95`}
      >
        {label}
        <RotateCcw strokeWidth={2.5} className="h-3 w-3" aria-hidden="true" />
      </button>
    );
  }
  return <span className={base}>{label}</span>;
}

/**
 * What is missing, on the card it belongs to: one amber pill per gap, each
 * opening the editor on that field (2026-10-05 — it was one "À compléter : a,
 * b" link that only reached the first field).
 */
function ListingGapHint({ listingId, gaps, photoCount }) {
  const t = useT();
  if (!gaps?.length) return null;
  const labelOf = (code) => (code === 'thin_photos' ? `${t(gapLabelKey(code))} (${photoCount}/${MIN_PHOTOS})` : t(gapLabelKey(code)));
  return (
    <>
      {/* Phone: one pill per gap. Desktop table: one compact line, so a row
          stays one row tall. */}
      <div className="mt-2 flex flex-wrap gap-1.5 lg:hidden">
        {gaps.map((code) => (
          <Link
            key={code}
            href={listingGapHref(listingId, code)}
            className="u-press inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-lg bg-warning-tint px-2.5 text-xs font-semibold text-warning-ink hover:brightness-95"
          >
            <AlertTriangle strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">{labelOf(code)}</span>
          </Link>
        ))}
      </div>
      <Link
        href={listingGapHref(listingId, gaps[0])}
        className="u-press mt-1.5 hidden max-w-full items-center gap-1.5 rounded-full bg-warning-tint px-2.5 py-1 text-[0.6875rem] font-semibold text-warning-ink hover:brightness-95 lg:inline-flex"
      >
        <AlertTriangle strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {t('agent.completeness.toComplete')} {gaps.map(labelOf).join(', ')}
        </span>
      </Link>
    </>
  );
}

/**
 * Click-to-edit price cell — displays and edits the listing's own authored
 * figure (price_original, in its real currency), the same figure the public
 * <Price> component and the full native editor treat as the exact one.
 * Stays in that same currency on edit (a switch between USD and FC is a
 * bigger decision than a quick inline edit should make — that stays in the
 * full editor, which shows both figures and explains the conversion).
 * Enter/blur saves, Escape cancels.
 */
function PriceCell({ listing, isClosed, onSave }) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');

  const isCdf = listing.currency === 'CDF';
  const authored = listing.price_original ?? listing.price;
  const currencyLabel = isCdf ? 'FC' : '$';

  function startEdit() {
    if (isClosed) return;
    setValue(authored != null ? String(authored) : '');
    setEditing(true);
  }

  function commit() {
    setEditing(false);
    if (value === '' || Number(value) === Number(authored)) return;
    onSave(value);
  }

  if (editing) {
    return (
      <div className="flex items-center gap-1">
        <input
          type="number"
          min="1"
          step="1"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') setEditing(false);
          }}
          className="u-focus-ring u-tabular h-11 w-24 rounded-md border border-line bg-surface px-2 text-sm font-bold text-ink"
        />
        <span className="text-xs font-semibold text-ink-45">{currencyLabel}</span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={startEdit}
      disabled={isClosed}
      title={isClosed ? undefined : t('agent.listings.editPrice')}
      className={`u-tabular -ml-1.5 rounded-md px-1.5 py-0.5 text-left text-sm font-bold text-ink lg:ml-0 ${
        isClosed ? 'cursor-default' : 'cursor-text hover:bg-canvas-alt'
      }`}
    >
      {isCdf ? formatPriceCdf(authored, listing.purpose) : formatPrice(authored, listing.purpose)}
      {isClosed && listing.sold_price != null && (
        <div className="mt-0.5 text-xs font-semibold text-ink-45">
          {/* sold_price is always written in USD (markListingSoldAction has
              no currency field), unlike the listing's own authored price
              above — so this one line intentionally never uses formatPriceCdf. */}
          Prix final : {formatPrice(listing.sold_price, listing.purpose)}
          {shortDate(listing.sold_at) ? ` · ${shortDate(listing.sold_at)}` : ''}
        </div>
      )}
    </button>
  );
}
