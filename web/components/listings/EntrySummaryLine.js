import { Wallet } from 'lucide-react';
import { ICON_STROKE_WIDTH } from '@/lib/iconStyle';
import { formatPriceParts } from '@/lib/format';
import { entrySummary } from '@/lib/listingView';

/**
 * "2 250 $ à l'entrée · 4 + 1" — the move-in cost in one line (2026-12-03,
 * owner review): under the price on the listing page, and on the app card in
 * place of the agency line.
 *
 * No hooks, so the same file serves a server page (pass `getT()`'s t) and a
 * client card (pass `useT()`'s). A guarantee alone is said as a guarantee,
 * never as a total (lib/listingView.js entrySummary). Nothing renders when
 * the listing states no entry cost.
 *
 * `href` (the page's "#couts") makes the line a link to the breakdown.
 */
export default function EntrySummaryLine({ listing, t, href = null, className = '' }) {
  const summary = entrySummary(listing);
  if (!summary) return null;
  // One-off sums: formatPriceParts would add "/ mois" to a rental's figure.
  const money = (value) => formatPriceParts(value, 'oneOff').amount;
  const months = (count) => t('listings.facts.months', { count });

  const content = summary.kind === 'total' ? (
    <>
      <span className="u-tabular font-semibold text-ink">{summary.amount != null ? money(summary.amount) : months(summary.months)}</span>
      {' '}
      {t('listings.entrySummary.toMoveIn')}
      {summary.parts.length > 1 ? (
        <span className="u-tabular text-ink-45">{` · ${summary.parts.join(' + ')}`}</span>
      ) : null}
    </>
  ) : (
    <>
      {t('listings.entrySummary.deposit')}
      {' '}
      <span className="u-tabular font-semibold text-ink">{months(summary.months)}</span>
      {summary.amount != null ? <span className="u-tabular text-ink-45">{` · ${money(summary.amount)}`}</span> : null}
    </>
  );

  const classes = `flex min-w-0 items-center gap-1.5 text-[0.875rem] text-ink-70 ${className}`;
  const icon = <Wallet strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none text-ink-45" />;
  if (href) {
    return (
      <a href={href} className={`${classes} underline-offset-2 hover:underline`}>
        {icon}
        <span className="truncate">{content}</span>
      </a>
    );
  }
  return (
    <p className={classes}>
      {icon}
      <span className="truncate">{content}</span>
    </p>
  );
}
