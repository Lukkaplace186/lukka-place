'use client';

import { useRef, useState } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import Link from '@/components/LocaleLink';
import HomeMarketExplorer from '@/components/HomeMarketExplorer';
import QueryAlertButton from '@/components/QueryAlertButton';
import { useT } from '@/lib/i18n/client';
import { frNumber } from '@/lib/format';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { communeListingsHref, communeAlertQuery } from '@/lib/appPriceDashboardRules';

/**
 * The app's "Prix des loyers" (2026-12-04, owner: the website's long list of
 * questions is tiring in the app; the website keeps it for search engines).
 *
 * The website's "Le marché locatif en chiffres" block (HomeMarketExplorer:
 * commune chips, the median in large type, one bar per bedroom count), then
 * the commune's listings and an alert, then every commune as a short table
 * (2-bedroom median, listings behind its guides). Tapping a row switches the
 * block to that commune and scrolls back to it. Every figure is a published
 * price guide (lib/browseFeatures.js); a commune with no 2-bedroom guide
 * shows a dash, never an estimate.
 *
 * @param {{ communes: Array<{commune: string, label: string, rows: object[]}>, table: Array<{commune: string, label: string, median2: number|null, listings: number}>, note: string }} props
 */
export default function AppPriceDashboard({ communes, table, note }) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const top = useRef(null);
  const current = communes[index] || communes[0];
  if (!current) return null;

  const pick = (commune) => {
    const next = communes.findIndex((c) => c.commune === commune);
    if (next < 0) return;
    setIndex(next);
    top.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="space-y-5">
      <div ref={top} className="scroll-mt-20">
        <HomeMarketExplorer communes={communes} note={note} index={index} onIndexChange={setIndex} />
      </div>

      <div className="grid gap-2.5">
        <Link
          href={communeListingsHref(current.commune)}
          className="u-press u-btn-primary flex h-12 items-center justify-center gap-2 rounded-xl bg-blue px-4 text-[0.9375rem] font-semibold text-white"
        >
          <Search strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" aria-hidden="true" />
          {t('home.prices.listingsInCommune', { commune: current.label })}
        </Link>
        <QueryAlertButton query={communeAlertQuery(current.commune)} entry="price_dashboard" variant="secondary" fullWidth />
      </div>

      {table.length > 1 ? (
        <section>
          <h2 className="mb-2 px-1 text-[0.8125rem] font-semibold text-ink-45">{t('appShell.prices.tableTitle')}</h2>
          <div className="overflow-hidden rounded-card bg-surface shadow-[var(--shadow-card)]">
            <div className="flex items-center gap-3 border-b border-line px-4 py-2 text-[0.75rem] font-semibold text-ink-45" aria-hidden="true">
              <span className="flex-1">{t('appShell.prices.commune')}</span>
              <span className="w-20 text-right">{t('appShell.prices.twoBeds')}</span>
              <span className="w-20 text-right">{t('appShell.prices.listings')}</span>
              <span className="w-4" />
            </div>
            <ul className="divide-y divide-line">
              {table.map((row) => {
                const on = row.commune === current.commune;
                return (
                  <li key={row.commune}>
                    <button
                      type="button"
                      aria-pressed={on}
                      onClick={() => pick(row.commune)}
                      className={`flex min-h-12 w-full items-center gap-3 px-4 py-2.5 text-left active:bg-canvas-alt ${on ? 'bg-blue-tint' : ''}`}
                    >
                      <span className={`min-w-0 flex-1 truncate text-[0.9375rem] ${on ? 'font-bold text-blue-deep' : 'font-medium text-ink'}`}>{row.label}</span>
                      <span className="u-tabular w-20 text-right text-[0.9375rem] font-semibold text-ink">
                        {row.median2 != null ? `${frNumber(row.median2)} $` : '—'}
                      </span>
                      <span className="u-tabular w-20 text-right text-[0.8125rem] text-ink-45">{frNumber(row.listings)}</span>
                      <ChevronRight strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4 flex-none text-ink-45" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
          <p className="mt-2 px-1 text-[0.75rem] leading-snug text-ink-45">{t('appShell.prices.tableNote')}</p>
        </section>
      ) : null}
    </div>
  );
}
