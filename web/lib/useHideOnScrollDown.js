'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * True while the page is being scrolled DOWN past `after` px, false the
 * moment it scrolls up or comes back near the top (2026-12-03). For the
 * app's floating controls (FloatingControlBar's Carte | Alerte pill), which
 * otherwise sit over the next listing's photo all the way down the list —
 * the same rule as FilterBar's own top bar. Phones only; `enabled` false
 * keeps it shown.
 */
export function useHideOnScrollDown({ enabled = true, after = 160, step = 6 } = {}) {
  const [hidden, setHidden] = useState(false);
  const last = useRef(0);
  useEffect(() => {
    if (!enabled) return undefined;
    let ticking = false;
    function onScroll() {
      if (ticking) return;
      ticking = true;
      window.requestAnimationFrame(() => {
        const y = window.scrollY;
        const phone = window.matchMedia('(max-width: 1023.98px)').matches;
        if (!phone || y < after) setHidden(false);
        else if (y > last.current + step) setHidden(true);
        else if (y < last.current - step) setHidden(false);
        last.current = y;
        ticking = false;
      });
    }
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [enabled, after, step]);
  return enabled && hidden;
}
