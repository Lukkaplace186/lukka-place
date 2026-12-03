'use client';

import { useEffect } from 'react';
import { hideLaunchScreen } from '@/lib/appBridge';

/**
 * Inside the store app, takes the launch screen away once the first page has
 * drawn and can be used (2026-12-03). The splash used to hide after a fixed
 * 1.2 s, while lukkaplace.com could still be loading from Paris: a white page
 * between the two. Now it stays until this runs, with a 6 s fallback in
 * mobile/capacitor.config.json. In a browser it does nothing; renders nothing.
 */
export default function AppLaunchReady() {
  useEffect(() => {
    // After the next frame, so what the splash reveals is painted.
    const frame = window.requestAnimationFrame(() => hideLaunchScreen());
    return () => window.cancelAnimationFrame(frame);
  }, []);
  return null;
}
