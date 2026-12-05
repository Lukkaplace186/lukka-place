/**
 * The text that goes with "Statut du jour" images (2026-12-05).
 *
 * Until then the Status images were shared with no text at all, so a Status
 * carried no link: 2 agents shared ~11 listings a week and those shares
 * brought 1 visitor in 60 days (owner chose "only the link fix" over a weekly
 * agent reminder). Now:
 *
 *   - one image     → that listing's own caption (`kit.copies.image`, the same
 *                     text "Partager sur WhatsApp" sends with its image), its
 *                     link tagged utm_source=wa_status + the agent's code;
 *   - several images → one short text, one line per listing, each with its
 *                     own tagged link: WhatsApp keeps a single caption for a
 *                     multi-image share, so every listing's link has to be in it.
 *
 * Pure, so the browser component and the tests share it.
 */

/** Title, or failing that the place — never an invented label. */
function lineLabel(item) {
  const title = typeof item?.title === 'string' ? item.title.trim() : '';
  return title || null;
}

/**
 * @param {Array<{title?: string|null, statusUrl?: string|null}>} items
 * @returns {string} one "🏠 Title : link" line per listing that has a link ('' when none has)
 */
export function buildStatusBatchText(items) {
  const lines = [];
  for (const item of Array.isArray(items) ? items : []) {
    const url = typeof item?.statusUrl === 'string' ? item.statusUrl.trim() : '';
    if (!url) continue;
    const label = lineLabel(item);
    lines.push(label ? `🏠 ${label} : ${url}` : `🏠 ${url}`);
  }
  return lines.join('\n');
}

/**
 * The text for a share of `selection` (images prepared by Statut du jour).
 * @param {Array<{caption?: string|null, title?: string|null, statusUrl?: string|null}>} selection
 * @returns {string}
 */
export function statusShareText(selection) {
  const list = Array.isArray(selection) ? selection : [];
  if (list.length === 1) {
    const caption = typeof list[0]?.caption === 'string' ? list[0].caption.trim() : '';
    return caption || buildStatusBatchText(list);
  }
  return buildStatusBatchText(list);
}
