'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { BarChart3, Landmark, Mail, BadgeCheck, SlidersHorizontal, Building2, MessageCircle, Bell, Home, CalendarDays, User } from 'lucide-react';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { Wordmark } from './Brand';
import { useT } from '@/lib/i18n/client';
import { useChatUnread, useUnreadTitle } from '@/lib/useChatUnread';
import { useAlertsUnread } from '@/lib/useAlertsUnread';
import { inNativeApp } from '@/lib/appBridge';
import LanguageToggle from './LanguageToggle';

/**
 * The design's 260px agent rail (web/Design "Espace agent"), cloned:
 * white column with a hairline right border, the logo lockup over an
 * "Espace agent" eyebrow, an icon nav whose active item takes a solid
 * royal-600 fill and whose counts ride in a pill, a "Profil complété"
 * progress card pinned to the bottom, and the account block under it.
 *
 * Deliberately NOT the admin console's solid blue-deep rail
 * (app/admin/AdminSidebar.js) — the design gives the agent surface a white
 * rail and the internal console a royal one, and that contrast is the point.
 *
 * Every number here is real: `listingsCount` is the agent's own listing
 * count, `newLeadsCount` is a real count of leads at status NEW, and
 * `completion` is computed by lib/agencies.js's agentProfileCompletion from
 * fields that actually exist and actually change what a visitor sees. The
 * design's own 82 % / "Ajoutez une photo de couverture" is sample data —
 * there is no cover-photo column on this schema, so that specific hint
 * never appears; the real next gap does.
 *
 * Below `lg` this renders as a mobile tab bar instead, one entry per NAV item.
 *
 * Visites is no longer its own section — it is a tab inside Demandes (a
 * viewing request is a stage of the same client conversation, not a second
 * inbox). Its pending count therefore rolls into the Demandes badge rather
 * than disappearing: the badge means "items in this section waiting on you",
 * which after the merge is genuinely new leads *plus* unanswered visit
 * requests. Both halves are real counts (see lib/agentDashboard.js).
 */
// Keys, not text — see components/navItems.js on why a module-level constant
// cannot hold translated copy. `shortKey` is the mobile tab-bar label, which
// is a genuinely different (shorter) word, not a truncation of the full one.
const NAV = [
  { href: '/compte/agent', labelKey: 'agent.nav.overview', shortKey: 'agent.nav.overviewShort', icon: BarChart3, exact: true },
  { href: '/compte/agent/biens', labelKey: 'agent.nav.listings', shortKey: 'agent.nav.listingsShort', icon: Landmark, countKey: 'listings' },
  { href: '/compte/agent/demandes', labelKey: 'agent.nav.leads', shortKey: 'agent.nav.leadsShort', icon: Mail, countKey: 'leads' },
  // Messagerie (web/CLAUDE.md): customers' conversations; the badge counts
  // conversations with an unread message.
  { href: '/compte/agent/messages', labelKey: 'agent.nav.messages', shortKey: 'agent.nav.messagesShort', icon: MessageCircle, countKey: 'messages' },
  // Alertes (lib/pushNotifications.js): what the app pushed. On a phone's tab
  // bar only inside the Lukka Place app, where it is the alerts' home; a
  // browser on a phone keeps the six tabs it had.
  { href: '/compte/agent/alertes', labelKey: 'agent.nav.alerts', shortKey: 'agent.nav.alertsShort', icon: Bell, countKey: 'alerts', mobileAppOnly: true },
  // Hidden until FlexPaie payments are live (/admin/settings, lib/siteSettings.js).
  { href: '/compte/agent/abonnement', labelKey: 'agent.nav.subscription', shortKey: 'agent.nav.subscriptionShort', icon: BadgeCheck, featureKey: 'agentSubscriptions' },
  { href: '/compte/agent/parametres', labelKey: 'agent.nav.settings', shortKey: 'agent.nav.settingsShort', icon: SlidersHorizontal },
];

// Inside the store app (app design, 2026-11-11): five tabs — the overview's
// to-do list, listings, requests, the visit agenda, and Compte, where
// everything else lives (app/compte/agent/menu). Unread messages show on
// Compte; the desktop rail is unchanged.
const APP_TABS = [
  { href: '/compte/agent', shortKey: 'agent.nav.homeShort', icon: Home, exact: true },
  { href: '/compte/agent/biens', shortKey: 'agent.nav.listingsShort', icon: Landmark, countKey: 'listings' },
  { href: '/compte/agent/demandes', shortKey: 'agent.nav.leadsShort', icon: Mail, countKey: 'leads' },
  { href: '/compte/agent/visites', shortKey: 'agent.nav.visitsShort', icon: CalendarDays },
  { href: '/compte/agent/menu', shortKey: 'agent.nav.accountShort', icon: User, countKey: 'messages', match: ['/compte/agent/menu', '/compte/agent/messages', '/compte/agent/alertes', '/compte/agent/parametres', '/compte/agent/abonnement', '/compte/agent/parrainage', '/compte/agent/projets'] },
];

function isActive(pathname, item) {
  if (item.match) return item.match.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  return item.exact ? pathname === item.href : pathname === item.href || pathname.startsWith(`${item.href}/`);
}

export default function AgentSidebar({
  agentName,
  agentInitials,
  listingsCount,
  waitingCount = 0,
  unreadMessages = 0,
  unreadAlerts = 0,
  completion,
  logoutAction,
  features = {},
  // The server's lib/appMode.js answer, so the app's tabs are right on the first paint.
  appMode = false,
}) {
  const t = useT();
  const pathname = usePathname();
  const nav = NAV.filter((item) => !item.featureKey || features[item.featureKey]);
  // The same number as every header bell (lib/agentDashboard.js waitingCount).
  // Unread chat MESSAGES: the server's count first, then live
  // (lib/useChatUnread.js) — it drops as soon as a conversation is read.
  const liveUnread = useChatUnread('agent', { initial: unreadMessages });
  useUnreadTitle(liveUnread);
  const liveAlerts = useAlertsUnread({ initial: unreadAlerts });
  const counts = { listings: listingsCount, leads: waitingCount, messages: liveUnread, alerts: liveAlerts };
  // Known only after hydration (window.Capacitor), so the server and the
  // first client render agree and the tab appears a moment later in the app.
  const [inApp, setInApp] = useState(false);
  useEffect(() => setInApp(inNativeApp()), []);
  const tabs = appMode ? APP_TABS : nav.filter((item) => !item.mobileAppOnly || inApp);

  return (
    <>
      <aside className="sticky top-0 hidden h-screen w-[260px] shrink-0 flex-col gap-7 border-r border-line bg-surface px-4 py-6 lg:flex">
        {/* px-3 everywhere in the rail: the logo, the tabs and the account share
            one left edge, and the active tab's fill sticks out past it. */}
        <div className="px-3">
          <Wordmark />
          <div className="mt-1 text-[0.6875rem] font-bold uppercase tracking-[0.16em] text-ink-35">{t('agent.nav.eyebrow')}</div>
        </div>

        <nav className="flex flex-col gap-1">
          {nav.map((item) => {
            const active = isActive(pathname, item);
            const count = item.countKey ? counts[item.countKey] : null;
            return (
              <Link
                key={item.href}
                href={item.href}
                // Full prefetch (2026-10-06 speed pass): every agent page is
                // dynamic, and the network — not the server (≤0.1 s) — is the
                // cost from Kinshasa (~0.6 s just to open a connection). The
                // tab's whole payload is fetched while the agent reads the
                // current one, so a tap shows it at once. next.config's
                // staleTimes.static bounds how old a prefetched tab may be.
                prefetch
                aria-current={active ? 'page' : undefined}
                className={`flex items-center gap-3 rounded-[10px] px-3 py-[0.6875rem] text-sm font-semibold transition-colors ${
                  active ? 'bg-blue text-white' : 'text-ink-70 hover:bg-canvas-alt'
                }`}
              >
                <item.icon strokeWidth={ICON_STROKE_WIDTH} className="h-5 w-5 shrink-0" />
                <span className="flex-1 text-left">{t(item.labelKey)}</span>
                {!!count && (
                  <span
                    className={`u-tabular rounded-full px-2 py-0.5 text-xs font-bold ${
                      active
                        ? 'bg-white/[0.22] text-white'
                        : item.countKey === 'messages' || item.countKey === 'alerts'
                          ? 'bg-blue text-white'
                          : 'bg-canvas-deep text-ink-70'
                    }`}
                  >
                    {count}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        {completion && (
          <Link
            href="/compte/agent/parametres"
            className="mt-auto flex flex-col gap-3 rounded-card bg-canvas-alt p-4 transition-colors hover:bg-canvas-deep"
          >
            <div className="flex items-center justify-between text-[0.8125rem] font-semibold text-ink-70">
              <span>{t('agent.nav.profileCompletion')}</span>
              <span className="u-tabular">{completion.percent} %</span>
            </div>
            <div
              className="h-1.5 overflow-hidden rounded-full bg-line"
              role="progressbar"
              aria-valuenow={completion.percent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={t('agent.nav.profileCompletion')}
            >
              <div className="h-full rounded-full bg-blue transition-all" style={{ width: `${completion.percent}%` }} />
            </div>
            {completion.nextHintKey && (
              <p className="text-xs leading-relaxed text-ink-45">{t(completion.nextHintKey)}</p>
            )}
          </Link>
        )}

        {/* Language control, above the account block rather than in it: it is
            a display preference, not part of the signed-in agent's identity.
            The rail is `hidden lg:flex` (see the doc comment), so on mobile
            the dashboard's toggle is the public header's — every
            /compte/agent route still renders inside the root layout. */}
        <div className={`flex items-center justify-between gap-3 px-3 ${completion ? '' : 'mt-auto'}`}>
          <span className="text-[0.8125rem] font-medium text-ink-45">{t('common.language.label')}</span>
          <LanguageToggle />
        </div>

        <div className="flex items-center gap-2.5 px-3">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-blue-tint text-[0.8125rem] font-extrabold text-blue-deep">
            {agentInitials || <Building2 strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[0.8125rem] font-bold text-ink">{agentName}</div>
            <form action={logoutAction}>
              <button type="submit" className="text-xs text-ink-45 transition-colors hover:text-ink">
                {t('common.actions.logout')}
              </button>
            </form>
          </div>
        </div>
      </aside>

      <nav
        aria-label={t('agent.nav.ariaLabel')}
        className="fixed inset-x-0 bottom-0 z-50 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden"
      >
        {/* Columns follow NAV's length (inline, since Tailwind cannot see a
            composed grid-cols-N) so adding an entry never needs this line. */}
        {/* 2026-12-09 (owner: "the corners in the agent space are weird"):
            the customer tab bar's spacing (components/AppTabBar.js) — a 72px
            bar, tabs kept off the phone's rounded corners (max-w-md px-4),
            22px icons, 6px to an 11px label. */}
        <div className="mx-auto grid h-[4.5rem] max-w-md px-4" style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
          {tabs.map((item) => {
            const active = isActive(pathname, item);
            const count = item.countKey ? counts[item.countKey] : null;
            return (
              <Link
                key={item.href}
                href={item.href}
                // Full prefetch: see the sidebar link above.
                prefetch
                aria-current={active ? 'page' : undefined}
                className={`u-press relative flex h-full flex-col items-center justify-center gap-1.5 text-[0.6875rem] leading-tight tracking-tight transition-colors ${
                  active ? 'font-semibold text-blue' : 'font-medium text-ink-45'
                }`}
              >
                {/* The active tab carries a short bar on its top edge; in the
                    store app, the logo's roofline (app design 2026-11-26,
                    same mark as the customer tab bar, components/AppTabBar.js). */}
                {active && !appMode && <span aria-hidden="true" className="absolute inset-x-[28%] top-0 h-[3px] rounded-b-[3px] bg-blue" />}
                {active && appMode && (
                  <svg aria-hidden="true" viewBox="0 0 30 10" fill="none" className="absolute left-1/2 top-1 h-2 w-7 -translate-x-1/2">
                    <path d="M2 9.5 15 1.5 28 9.5" stroke="currentColor" strokeWidth="2" strokeLinecap="square" />
                  </svg>
                )}
                <span className="relative">
                  <item.icon strokeWidth={ICON_STROKE_WIDTH} className="h-[22px] w-[22px]" />
                  {!!count && (
                    // Listings: a quiet grey total. Demandes: blue, because
                    // it counts what is waiting on the agent.
                    <span
                      className={`u-tabular absolute -right-3 -top-1.5 grid h-[1.125rem] min-w-[1.125rem] place-items-center rounded-full px-[5px] text-[0.65625rem] font-extrabold ring-2 ring-surface ${
                        item.countKey === 'leads' || item.countKey === 'messages' || item.countKey === 'alerts' ? 'bg-blue text-white' : 'bg-canvas-deep text-ink-70'
                      }`}
                    >
                      {count}
                    </span>
                  )}
                </span>
                {t(item.shortKey)}
              </Link>
            );
          })}
        </div>
      </nav>
    </>
  );
}
