/**
 * At most 4 listings of one agency in each page of 12 results (2026-11-30,
 * owner: contacts were concentrated on a few agencies — Ligne 11 alone took
 * 46 % of a week's WhatsApp taps, and under $250 its cards often came several
 * in a row). Applied to the default order of /listings only (lib/listings.js
 * getListings); a sort the visitor chose (price, newest) is kept as asked.
 *
 * Pages are the feed's own (FEED_PAGE_SIZE 12, offsets in multiples of 12).
 * Each page takes the next listings in the default order, skipping an
 * agency's listing once that agency has 4 on the page; a skipped listing
 * keeps its place at the head of what is left, so it leads the next page.
 * When too few agencies remain to fill a page under the cap, the rest of
 * the page is filled in order — the cap never hides a listing, it only
 * moves it down.
 *
 * Pure: no database.
 */
export const AGENCY_CAP_PAGE = 12;
export const AGENCY_CAP_PER_PAGE = 4;
/** Above this many results the default order is served uncapped. */
export const AGENCY_CAP_MAX_ROWS = 5000;

/** The agency a row belongs to: its vendor, else its agent, else itself. */
export function agencyCapKey(row) {
  if (row.vendor_id != null) return `v:${row.vendor_id}`;
  if (row.agent_id != null) return `a:${row.agent_id}`;
  return `l:${row.id}`;
}

/**
 * @param {{id: number|string, vendor_id?: any, agent_id?: any}[]} rows in the default order
 * @returns {Array<number|string>} the same ids, capped page by page
 */
export function capPerAgency(rows, { pageSize = AGENCY_CAP_PAGE, perAgency = AGENCY_CAP_PER_PAGE } = {}) {
  let pending = Array.isArray(rows) ? rows.slice() : [];
  const out = [];
  while (pending.length > 0) {
    const counts = new Map();
    const page = [];
    const left = [];
    for (const row of pending) {
      if (page.length >= pageSize) { left.push(row); continue; }
      const key = agencyCapKey(row);
      const n = counts.get(key) || 0;
      if (n >= perAgency) { left.push(row); continue; }
      counts.set(key, n + 1);
      page.push(row);
    }
    // Not enough other agencies left to fill the page: fill it in order.
    while (page.length < pageSize && left.length > 0) page.push(left.shift());
    out.push(...page.map((row) => row.id));
    pending = left;
  }
  return out;
}
