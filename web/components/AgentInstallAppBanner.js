'use client';

import { useState, useSyncExternalStore } from 'react';
import { Smartphone, X } from 'lucide-react';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { useT } from '@/lib/i18n/client';
import { inNativeApp } from '@/lib/appBridge';

// Hidden for this many days after "Masquer"; then asked once more.
const DISMISS_DAYS = 30;
const DISMISS_KEY = 'lp_agent_app_banner_hidden_at';

const noSubscribe = () => () => {};

function dismissedRecently() {
  try {
    const at = Number(window.localStorage.getItem(DISMISS_KEY));
    return Number.isFinite(at) && at > 0 && Date.now() - at < DISMISS_DAYS * 24 * 60 * 60 * 1000;
  } catch {
    return false;
  }
}

/**
 * "Install the app" on the agent overview (2026-12-05, owner: agents carry
 * most of the paid WhatsApp alerts, which become the fallback once they have
 * the app). The page renders it only in a browser, only with a store link
 * configured (NEXT_PUBLIC_PLAY_STORE_URL / NEXT_PUBLIC_APP_STORE_URL) and only
 * while no phone receives this agent's alerts. Shown after hydration, so a
 * dismissed banner never flashes.
 */
export default function AgentInstallAppBanner({ playStoreUrl = null, appStoreUrl = null }) {
  const t = useT();
  const [hidden, setHidden] = useState(false);
  // False on the server and during hydration, the browser's answer after.
  const eligible = useSyncExternalStore(noSubscribe, () => !inNativeApp() && !dismissedRecently(), () => false);

  if (hidden || !eligible || (!playStoreUrl && !appStoreUrl)) return null;

  const hide = () => {
    try {
      window.localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch {
      // Private mode: hidden for this visit only.
    }
    setHidden(true);
  };

  return (
    <section className="relative flex flex-col gap-3 rounded-card bg-blue px-4 py-4 text-white sm:flex-row sm:items-center sm:gap-5 sm:px-6">
      <span aria-hidden="true" className="hidden h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/15 sm:flex">
        <Smartphone strokeWidth={ICON_STROKE_WIDTH} className="h-5 w-5" />
      </span>
      <div className="min-w-0 flex-1 pr-8 sm:pr-0">
        <h2 className="text-[0.9375rem] font-bold leading-snug">{t('agent.app.bannerTitle')}</h2>
        <p className="mt-1 text-[0.8125rem] leading-snug text-white/85">{t('agent.app.pitch')}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {playStoreUrl ? (
          <a href={playStoreUrl} target="_blank" rel="noopener noreferrer" className="u-press inline-flex h-11 items-center rounded-lg bg-white px-4 text-sm font-bold text-blue">
            {t('agent.app.googlePlay')}
          </a>
        ) : null}
        {appStoreUrl ? (
          <a href={appStoreUrl} target="_blank" rel="noopener noreferrer" className="u-press inline-flex h-11 items-center rounded-lg bg-white px-4 text-sm font-bold text-blue">
            {t('agent.app.appStore')}
          </a>
        ) : null}
      </div>
      <button
        type="button"
        onClick={hide}
        aria-label={t('agent.app.bannerDismiss')}
        className="u-hit absolute right-2 top-2 inline-flex h-9 w-9 items-center justify-center rounded-full text-white/80 hover:bg-white/10 sm:static sm:self-start"
      >
        <X strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" aria-hidden="true" />
      </button>
    </section>
  );
}
