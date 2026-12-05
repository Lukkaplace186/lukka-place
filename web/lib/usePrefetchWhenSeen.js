'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { prefersLightData } from './useSaveData';
import { useLocale } from './i18n/client';
import { localizeHref } from './localePaths';
import { mayPrefetch } from './prefetchRules';

// A card counts as seen once this much of it has been on screen this long.
const SEEN_RATIO = 0.6;
const SEEN_FOR_MS = 400;
/** href -> when it was fetched ahead. */
const done = new Map();

/**
 * Fetches a listing's page ahead once its card has sat on screen for a moment
 * and the phone is idle (2026-12-04, owner: "open listings instantly"), so
 * the tap opens it at once instead of waiting a round trip to Paris (~330 ms
 * from Kinshasa). A full prefetch: the page with its data, kept by the
 * router for staleTimes.static (next.config.mjs).
 *
 * Never under Data Saver or on 2G (lib/useSaveData.js), never twice for one
 * listing in the window, at most PREFETCH_PER_WINDOW in it (lib/prefetchRules.js). Used by the app's cards
 * (AppListingCard, AppRailCard) only.
 */
export function usePrefetchWhenSeen(ref, path) {
  const router = useRouter();
  // The address the card's link really opens (LocaleLink adds /en).
  const href = localizeHref(path, useLocale());
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return undefined;
    if (!mayPrefetch(href, done, { lightData: prefersLightData() })) return undefined;
    let timer = null;
    let idleId = null;
    const fire = () => {
      if (!mayPrefetch(href, done, { lightData: prefersLightData() })) return;
      done.set(href, Date.now());
      router.prefetch(href, { kind: 'full' });
      observer.disconnect();
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        clearTimeout(timer);
        if (!entry?.isIntersecting) return;
        timer = setTimeout(() => {
          if (typeof window.requestIdleCallback === 'function') idleId = window.requestIdleCallback(fire, { timeout: 2000 });
          else fire();
        }, SEEN_FOR_MS);
      },
      { threshold: SEEN_RATIO },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId);
    };
  }, [ref, href, router]);
}
