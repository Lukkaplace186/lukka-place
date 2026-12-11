import { getT } from '@/lib/i18n/server';
import { formatFreshness, formatUpdated, listingUpdatedAt } from '@/lib/listingView';

/**
 * "Publiée le 9 décembre 2026 · Mise à jour aujourd'hui" on the listing page
 * (owner request 2026-12-11: customers see whether the listing is current).
 *
 * Publiée = `created_at`, the same date the card prints. Mise à jour = the
 * agent's own last change or "Toujours disponible" (listingUpdatedAt), shown
 * only when it is a later day; nothing is printed for a listing the agent
 * never touched — no "jamais mise à jour".
 */
export default async function ListingDatesLine({ listing }) {
  const t = await getT();
  const published = formatFreshness(listing?.created_at, t);
  const updatedAt = listingUpdatedAt(listing);
  const updated = updatedAt ? formatUpdated(updatedAt, t) : null;
  if (!published && !updated) return null;
  return (
    <p className="text-[0.8125rem] font-normal leading-normal text-ink-45">
      {published}
      {published && updated ? ' · ' : null}
      {updated ? <span className="font-medium text-ink">{updated}</span> : null}
    </p>
  );
}
