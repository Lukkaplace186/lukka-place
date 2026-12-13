'use client';

import Link from '@/components/IntentLink';
import { useEffect } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Activity, Search, Heart, User } from 'lucide-react';
import { appHaptic } from '@/lib/appBridge';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { useLocale, useT } from '@/lib/i18n/client';
import { frenchPathOf, localizeHref } from '@/lib/localePaths';
import { useChatUnread } from '@/lib/useChatUnread';
import { useAlertsUnread } from '@/lib/useAlertsUnread';
import { APP_TABS, activeAppTab, hidesAppTabs } from '@/lib/appModeRules';
import UnreadBadge from './chat/UnreadBadge';
import { useIsLoggedIn } from '@/lib/customerClient';
import { prefersLightData } from '@/lib/useSaveData';
import RefreshOnReturn from './RefreshOnReturn';

// Tabs are pre-loaded this long after the app opens, once the phone is idle.
const TAB_PREFETCH_AFTER_MS = 3000;

const ICONS = { search: Search, saved: Heart, activity: Activity, account: User };

// The customer's own screens (visits, requests, messages, account): a return
// within the router's 3 minutes shows them at once, then their latest state.
const PERSONAL_SCREEN = /^\/(activite|compte|messages)(\/|$)/;
function personalScreen(pathname) {
  return PERSONAL_SCREEN.test(frenchPathOf(pathname || '') || pathname || '');
}

/**
 * The app's bottom tab bar (app mode only, app/(site)/layout.js): Search,
 * Saved, Account, as in the app design (2026-11-11); notifications are the
 * bell in AppTopBar. The site itself has no bottom bar on purpose (see that
 * layout's comment). The spacer keeps the last line of every page above it.
 *
 * Motion: the short blue bar above the active tab slides to the tab tapped
 * (a shared layoutId), which is what tells the eye where it went; the icon
 * dips on press. Nothing moves on its own.
 *
 * Hidden on a listing page and on the results' full-screen map, which both
 * have their own bottom bar. Rendered inside <Suspense> (useSearchParams).
 *
 * Badges: unread chat messages on Account, where Messages lives, and unread
 * app alerts on Activity (signed-in customers only).
 */
export default function AppTabBar() {
  const rawPathname = usePathname() || '/';
  const pathname = frenchPathOf(rawPathname) || rawPathname;
  const locale = useLocale();
  const loggedIn = useIsLoggedIn();
  const t = useT();
  // Hooks before the early return: the listing page hides the bar, not the counts.
  const unreadMessages = useChatUnread('customer', { enabled: loggedIn });
  const unreadAlerts = useAlertsUnread({ side: 'customer', loadNow: true, enabled: loggedIn });
  // The results' full-screen map (?view=map) has its own bottom control ("Liste").
  const mapView = useSearchParams()?.get('view') === 'map';
  // Each tab's screen is pre-loaded once the app has been idle a moment
  // (2026-12-04, owner: the app should feel snappy): a tap then shows the
  // screen's frame at once instead of after a round trip to Paris (~330 ms
  // from Kinshasa), its own data following. Not under Data Saver or on 2G.
  const router = useRouter();
  useEffect(() => {
    if (prefersLightData()) return undefined;
    let idleId = null;
    const prefetchTabs = () => {
      for (const tab of APP_TABS) router.prefetch(localizeHref(tab.href, locale));
    };
    const timer = setTimeout(() => {
      if (typeof window.requestIdleCallback === 'function') idleId = window.requestIdleCallback(prefetchTabs, { timeout: 4000 });
      else prefetchTabs();
    }, TAB_PREFETCH_AFTER_MS);
    return () => {
      clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId);
    };
  }, [router, locale]);
  if (hidesAppTabs(pathname) || mapView) return null;
  const active = activeAppTab(pathname);
  const activeIndex = APP_TABS.findIndex((tab) => tab.key === active);

  return (
    <>
      <RefreshOnReturn when={personalScreen} />
      <div aria-hidden="true" className="h-[calc(4.5rem+env(safe-area-inset-bottom))]" />
      <nav
        aria-label={t('nav.appTabs')}
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)]"
      >
        {/* The logo's roofline over the active tab (app design 2026-11-26):
            one indicator that slides to the tab tapped (.app-tab-roof, a CSS
            transition — it was a motion shared-layout animation, 2026-12-03). */}
        {activeIndex >= 0 ? (
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 mx-auto h-0 max-w-md px-4">
            <div className="relative h-0">
            <span
              className="app-tab-roof absolute left-0 top-1 flex justify-center text-blue"
              style={{ width: `${100 / APP_TABS.length}%`, translate: `${activeIndex * 100}% 0` }}
            >
              <svg viewBox="0 0 30 10" className="h-2.5 w-8" fill="none">
                <path d="M2 9.5 15 1.5 28 9.5" stroke="currentColor" strokeWidth="2" strokeLinecap="square" />
              </svg>
            </span>
            </div>
          </div>
        ) : null}
        {/* px-4 (2026-12-05, owner): "Rechercher" and "Compte" sat in the
            phone's rounded bottom corners. The roofline above uses the same
            inset, so it still lands over the tab. */}
        {/* 2026-12-05 (owner, beside Zoopla's: "ours feels stuck and
            squeezed"): a 72px bar, 22px icons a little lighter, 6px between
            icon and label, 11px labels (medium, semibold when active) so the
            French words sit easy; max-w-md keeps the tabs together on large
            phones. */}
        <ul className="mx-auto grid h-[4.5rem] max-w-md grid-cols-4 px-4">
          {APP_TABS.map((tab) => {
            const Icon = ICONS[tab.key];
            const isActive = active === tab.key;
            const badge = tab.key === 'account' ? unreadMessages : tab.key === 'activity' ? unreadAlerts : 0;
            return (
              <li key={tab.key} className="relative">
                <Link
                  href={localizeHref(tab.href, locale)}
                  aria-current={isActive ? 'page' : undefined}
                  // The open tab, tapped again, goes back to the top of its screen, as
                  // in every phone app; another tab gives a selection tick.
                  onClick={
                    isActive
                      ? (event) => {
                          if (window.scrollY > 0) {
                            event.preventDefault();
                            window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
                          }
                        }
                      : () => appHaptic('selection')
                  }
                  className={`u-press flex h-full flex-col items-center justify-center gap-1.5 text-[0.6875rem] leading-tight tracking-tight transition-colors duration-150 ${
                    isActive ? 'font-semibold text-blue' : 'font-medium text-ink-45'
                  }`}
                >
                  <span className="relative">
                    <Icon
                      strokeWidth={isActive ? 2 : ICON_STROKE_WIDTH}
                      className="h-[22px] w-[22px]"
                      fill={isActive && (tab.key === 'saved' || tab.key === 'account') ? 'currentColor' : 'none'}
                    />
                    {badge ? (
                      <UnreadBadge
                        count={badge}
                        label={t('chat.inbox.unreadLabel', { count: badge })}
                        className="absolute left-[calc(100%-0.625rem)] -top-1.5 bg-danger ring-2 ring-surface"
                      />
                    ) : null}
                  </span>
                  <span>{t(tab.labelKey)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </>
  );
}
