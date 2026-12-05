'use client';

import { useRef } from 'react';
import { animate, m, useDragControls, useMotionValue } from 'motion/react';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { useT } from '@/lib/i18n/client';
import { useBackToClose } from '@/lib/useBackToClose';
import { appHaptic } from '@/lib/appBridge';
import AppMotion from './AppMotion';

/**
 * The app design's "Filters" bottom sheet, around FilterModal's own fields
 * (passed as children, so the app and the website can never offer different
 * filters) and FilterBar's live count. As tall as its content, 88% of the
 * screen at most; the grab handle drags it down to close (only the handle
 * starts a drag, so the fields still scroll); "Réinitialiser" beside the
 * title; one full-width "Voir N biens".
 *
 * The visible panel is a motion element inside a transparent Radix sheet:
 * Radix keeps the focus trap, Escape and the overlay; motion moves the panel.
 * Loaded through next/dynamic from FilterModal, in app mode only.
 */
function AppFilterSheetScreen({ open, onClose, onApply: applyFilters, onReset, applyLabel, resultPending, children }) {
  const t = useT();
  const dragControls = useDragControls();
  // The panel's own offset: the finger moves it, release animates it.
  const y = useMotionValue(0);
  const panel = useRef(null);
  // Android's back button / the iPhone edge swipe close the sheet, not the page.
  const releaseBack = useBackToClose(open, onClose);
  const onApply = () => {
    appHaptic('light');
    releaseBack();
    applyFilters?.();
  };

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent side="bottom" showCloseButton={false} className="gap-0 border-0 bg-transparent p-0 shadow-none data-[side=bottom]:h-auto lg:hidden">
        <m.div
          ref={panel}
          style={{ y }}
          drag="y"
          dragControls={dragControls}
          dragListener={false}
          // Down is free and 1:1 with the finger; up resists a little.
          dragConstraints={{ top: 0 }}
          dragElastic={{ top: 0.15, bottom: 0 }}
          dragMomentum={false}
          onDragEnd={(event, info) => {
            // Where a flick would carry the panel (offset + velocity x 0.2s).
            const projected = info.offset.y + info.velocity.y * 0.2;
            const height = panel.current?.offsetHeight || 600;
            if (projected > Math.min(160, height * 0.4)) {
              animate(y, height, { type: 'spring', bounce: 0, duration: 0.3, velocity: info.velocity.y }).then(() => {
                onClose();
                y.set(0);
              });
            } else {
              animate(y, 0, { type: 'spring', bounce: 0.15, duration: 0.4, velocity: info.velocity.y });
            }
          }}
          className="flex max-h-[88dvh] flex-col rounded-t-3xl bg-surface"
        >
          <div
            onPointerDown={(event) => {
              // A tap on Réinitialiser is a tap, not the start of a drag.
              if (event.target instanceof Element && event.target.closest('button')) return;
              dragControls.start(event);
            }}
            className="shrink-0 cursor-grab touch-none px-5 pb-3 pt-2.5"
          >
            <span aria-hidden="true" className="mx-auto mb-3 block h-1.5 w-10 rounded-full bg-line" />
            <div className="flex items-center justify-between">
              <SheetTitle className="text-[1.375rem] font-bold text-ink">{t('listings.filters.title')}</SheetTitle>
              <button type="button" onClick={onReset} className="u-press min-h-11 px-1 text-[0.9375rem] font-semibold text-ink-70">
                {t('appShell.filters.reset')}
              </button>
            </div>
          </div>
          {children}
          <div className="shrink-0 border-t border-line px-4 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
            <button
              type="button"
              onClick={() => {
                onClose();
                onApply?.();
              }}
              aria-busy={resultPending || undefined}
              className={`u-press h-12 w-full rounded-xl bg-blue text-[0.9375rem] font-semibold text-white`}
            >
              {applyLabel}
            </button>
          </div>
        </m.div>
      </SheetContent>
    </Sheet>
  );
}

/**
 * The motion library's features wrap only the app screens that animate with
 * it (2026-12-03): the provider used to wrap every app page, which put the
 * library in every first load. This screen loads it when it opens.
 */
export default function AppFilterSheet(props) {
  return (
    <AppMotion>
      <AppFilterSheetScreen {...props} />
    </AppMotion>
  );
}
