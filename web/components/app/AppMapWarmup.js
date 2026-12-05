'use client';

import { useEffect } from 'react';
import { prefersLightData } from '@/lib/useSaveData';

const MAPS_API_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;
// Long enough for the home's photo and first cards to have arrived first.
const WARM_AFTER_MS = 2500;

/**
 * Gets the map ready while the customer is still on the app home (2026-12-04,
 * owner: "loading into the map is a bit slow"): once the page has been idle
 * for a moment, the map's own code and the Google Maps script are fetched, so
 * opening the map no longer waits for them (two round trips from Kinshasa
 * plus ~250 KB). Nothing is drawn and no map is created, so Google bills
 * nothing; the browser keeps both files for the map screen.
 *
 * Not under Data Saver or on 2G (lib/useSaveData.js): there the map loads
 * when it is opened, as before. Renders nothing.
 */
export default function AppMapWarmup() {
  useEffect(() => {
    if (!MAPS_API_KEY || prefersLightData()) return undefined;
    let cancelled = false;
    let idleId = null;
    const warm = async () => {
      if (cancelled) return;
      try {
        await import('@/components/ListingsMap');
        const { setOptions, importLibrary } = await import('@googlemaps/js-api-loader');
        if (cancelled) return;
        // The same options ListingsMap sets, so the loader keeps one script.
        setOptions({ key: MAPS_API_KEY, v: 'weekly' });
        await Promise.all([importLibrary('maps'), importLibrary('marker')]);
      } catch {
        // A warm-up that fails changes nothing: the map loads on open.
      }
    };
    const timer = setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') idleId = window.requestIdleCallback(warm, { timeout: 4000 });
      else warm();
    }, WARM_AFTER_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId);
    };
  }, []);
  return null;
}
