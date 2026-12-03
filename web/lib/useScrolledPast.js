'use client';

import { useSyncExternalStore } from 'react';

/**
 * True once the page has scrolled past `threshold` px (2026-12-03). The app's
 * top bars only need this one yes/no; reading it through the motion library's
 * useScroll put that library's core (~35 KB compressed) in every app screen's
 * first load. One passive listener, read once per frame, and false on the
 * server (the bars render their unscrolled look first, as before).
 */
const listeners = new Set();
let frame = 0;

function onScroll() {
  if (frame) return;
  frame = window.requestAnimationFrame(() => {
    frame = 0;
    for (const listener of listeners) listener();
  });
}

function subscribe(listener) {
  if (listeners.size === 0) window.addEventListener('scroll', onScroll, { passive: true });
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('scroll', onScroll);
  };
}

export function useScrolledPast(threshold) {
  return useSyncExternalStore(
    subscribe,
    () => window.scrollY > threshold,
    () => false,
  );
}
