'use client';

import { useState } from 'react';
import { Search } from 'lucide-react';
import Link from '@/components/LocaleLink';
import HomeMarketExplorer from '@/components/HomeMarketExplorer';
import QueryAlertButton from '@/components/QueryAlertButton';
import { useT } from '@/lib/i18n/client';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { communeAlertQuery, communeListingsHref } from '@/lib/appPriceDashboardRules';

/**
 * The rent dashboard (2026-12-04, owner: "much stronger than the static
 * table — put it on the home page"): the market block (HomeMarketExplorer:
 * commune chips, the median, the middle half, one bar per bedroom count),
 * then the chosen commune's rentals and an alert for new ones there. Used on
 * the app's price screen (AppPriceDashboard, which drives it from its
 * table), on the app home (AppHomeTop) and on the website's landing page
 * (HomeMarketBand). Every figure is a published price guide.
 *
 * `index` / `onIndexChange` let a parent drive the commune; without them the
 * card keeps its own choice. `entry` names where the alert was created.
 * `alert={false}` leaves the alert button out: the app home keeps one
 * button so the feed stays light (owner, 2026-12-05); the price screen and
 * the website's landing page keep both.
 */
export default function MarketDashboard({ communes, note, index = null, onIndexChange = null, entry = 'market_dashboard', alert = true }) {
  const t = useT();
  const [ownIndex, setOwnIndex] = useState(0);
  const current = communes[index ?? ownIndex] || communes[0];
  if (!current) return null;

  return (
    <div className="space-y-3">
      <HomeMarketExplorer communes={communes} note={note} index={index ?? ownIndex} onIndexChange={onIndexChange || setOwnIndex} />
      <div className={`grid gap-2.5 ${alert ? 'sm:grid-cols-2' : ''}`}>
        <Link
          href={communeListingsHref(current.commune)}
          className="u-press u-btn-primary flex h-12 items-center justify-center gap-2 rounded-xl bg-blue px-4 text-[0.9375rem] font-semibold text-white"
        >
          <Search strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" aria-hidden="true" />
          {t('home.prices.listingsInCommune', { commune: current.label })}
        </Link>
        {alert ? <QueryAlertButton query={communeAlertQuery(current.commune)} entry={entry} variant="secondary" fullWidth /> : null}
      </div>
    </div>
  );
}
