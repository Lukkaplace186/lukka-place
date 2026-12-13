'use client';

import { useEffect } from 'react';

// The same elements as the press rules in app/globals.css.
const PRESSABLE = ".u-press, .u-btn-primary, .u-btn-secondary, .u-chip, [data-slot='button'], .app-press-card > a";
/** A quick tap is over before the browser has drawn it: the press lasts at least this long. */
const MIN_PRESS_MS = 90;
/** A wide card waits a beat, so a list does not flinch each time a finger lands to scroll it. */
const CARD_DELAY_MS = 60;
/** Further than this the finger is scrolling, not pressing. */
const MOVE_PX = 10;

/**
 * Two things the store app's motion needs from the finger (2026-12-13,
 * app/globals.css "Motion inside the store app"):
 *
 * - where it landed, as --tap-x / --tap-y on <html>: a dialog grows from
 *   there. (Menus do not need it: Radix knows the button that opened them.)
 *   A tap inside an open dialog is ignored, so it closes back towards the
 *   place it came from and not into its own close button;
 * - that it landed, as data-pressed on the button or card under it. `:active`
 *   alone was never drawn on a quick tap.
 *
 * One listener on the document, nothing per button. App mode only.
 */
export default function AppTouch() {
  useEffect(() => {
    const root = document.documentElement;
    let press = null;

    const show = () => {
      clearTimeout(press.timer);
      press.el.setAttribute('data-pressed', '');
      press.shownAt = performance.now();
    };
    const cancel = () => {
      if (!press) return;
      clearTimeout(press.timer);
      press.el.removeAttribute('data-pressed');
      press = null;
    };

    const down = (event) => {
      const target = event.target;
      if (!target?.closest) return;
      if (!target.closest("[data-slot='dialog-content'], [data-slot='dialog-overlay']")) {
        root.style.setProperty('--tap-x', `${Math.round(event.clientX)}px`);
        root.style.setProperty('--tap-y', `${Math.round(event.clientY)}px`);
      }
      cancel();
      const hit = target.closest(PRESSABLE);
      if (!hit) return;
      const el = hit.matches('.app-press-card > a') ? hit.parentElement : hit;
      press = { el, x: event.clientX, y: event.clientY, timer: null, shownAt: null };
      if (el.matches('.app-press-card, .rounded-card, .w-full')) press.timer = setTimeout(show, CARD_DELAY_MS);
      else show();
    };
    const move = (event) => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOVE_PX) cancel();
    };
    const up = () => {
      if (!press) return;
      if (press.shownAt === null) show();
      const { el, shownAt } = press;
      press = null;
      setTimeout(() => el.removeAttribute('data-pressed'), Math.max(0, MIN_PRESS_MS - (performance.now() - shownAt)));
    };

    const options = { capture: true, passive: true };
    const listeners = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: cancel };
    for (const [type, fn] of Object.entries(listeners)) document.addEventListener(type, fn, options);
    return () => {
      cancel();
      for (const [type, fn] of Object.entries(listeners)) document.removeEventListener(type, fn, options);
    };
  }, []);
  return null;
}
