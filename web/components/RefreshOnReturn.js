'use client';

import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { isReturnVisit } from '@/lib/prefetchRules';

/** Paths visited in this tab, so a return can be told from a first visit. */
const seen = new Set();

/**
 * Shows a page the router remembers at once, then asks for its latest
 * version (2026-12-04). The router keeps a page 3 minutes (staleTimes,
 * next.config.mjs) so going back and switching tabs is instant; where the
 * contents must never be minutes old — an agent's inbox and requests, a
 * customer's visits and messages — a return also refreshes it, quietly, a
 * moment later. A first visit is already fresh and is not asked twice.
 *
 * `when` limits it to some paths (the app's tab bar passes its own test);
 * without it, every path under the layout that renders it.
 */
export default function RefreshOnReturn({ when = null }) {
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    if (when && !when(pathname)) return;
    if (isReturnVisit(pathname, seen)) router.refresh();
  }, [pathname, router, when]);
  return null;
}
