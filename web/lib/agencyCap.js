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
 * New agencies get a start (2026-12-01, owner: "during an agency's first 2
 * weeks, guarantee one of its listings a place on every page of results
 * where it matches"). A row carries `is_new` when its agency joined in the
 * last NEW_AGENCY_DAYS (lib/listings.js NEW_AGENCY_SQL, demo accounts never).
 * On each page, every new agency with a matching listing not already there
 * gets its best one, at most NEW_AGENCY_SLOTS per page (rotating, the agency
 * shown least so far first), placed at NEW_AGENCY_POSITIONS — never first,
 * so the best match still leads. The card it displaces leads the next page.
 */
export const NEW_AGENCY_DAYS = 14;
export const NEW_AGENCY_SLOTS = 3;
export const NEW_AGENCY_POSITIONS = [2, 6, 10];

/**
 * @param {{id: number|string, vendor_id?: any, agent_id?: any, is_new?: boolean}[]} rows in the default order
 * @returns {Array<number|string>} the same ids, capped page by page
 */
export function capPerAgency(rows, {
  pageSize = AGENCY_CAP_PAGE, perAgency = AGENCY_CAP_PER_PAGE,
  newSlots = NEW_AGENCY_SLOTS, newPositions = NEW_AGENCY_POSITIONS,
} = {}) {
  const rank = new Map();
  (Array.isArray(rows) ? rows : []).forEach((row, i) => rank.set(row, i));
  const byRank = (x, y) => rank.get(x) - rank.get(y);
  let pending = Array.isArray(rows) ? rows.slice() : [];
  const out = [];
  const newShown = new Map();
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
    const boosted = boostNewAgencies(page, left, { newSlots, newPositions, newShown, byRank });
    out.push(...boosted.page.map((row) => row.id));
    pending = boosted.left;
  }
  return out;
}

/** One page's new-agency slots (see NEW_AGENCY_* above). */
function boostNewAgencies(page, left, { newSlots, newPositions, newShown, byRank }) {
  if (newSlots <= 0 || page.length < 2) return { page, left };
  const onPage = new Set(page.filter((row) => row.is_new).map(agencyCapKey));
  // Each missing new agency's best remaining listing, least shown first.
  const firstOf = new Map();
  for (const row of left) {
    if (!row.is_new) continue;
    const key = agencyCapKey(row);
    if (!onPage.has(key) && !firstOf.has(key)) firstOf.set(key, row);
  }
  const chosen = [...firstOf.entries()]
    .sort(([ka, ra], [kb, rb]) => ((newShown.get(ka) || 0) - (newShown.get(kb) || 0)) || byRank(ra, rb))
    .slice(0, newSlots)
    .map(([, row]) => row);
  for (const row of page) if (row.is_new) newShown.set(agencyCapKey(row), (newShown.get(agencyCapKey(row)) || 0) + 1);
  if (chosen.length === 0) return { page, left };

  let nextLeft = left.filter((row) => !chosen.includes(row));
  let nextPage = page.slice();
  const injected = [];
  for (const row of chosen) {
    // Displace the lowest-ranked card that is neither the first nor new.
    let at = -1;
    for (let i = nextPage.length - 1; i >= 1; i--) {
      if (!nextPage[i].is_new && !injected.includes(nextPage[i])) { at = i; break; }
    }
    if (at === -1) break;
    nextLeft.push(nextPage[at]);
    nextPage.splice(at, 1);
    injected.push(row);
    newShown.set(agencyCapKey(row), (newShown.get(agencyCapKey(row)) || 0) + 1);
  }
  nextLeft = nextLeft.sort(byRank);
  // Place each injected listing at its slot; the rest keep their order.
  injected.forEach((row, i) => {
    const pos = Math.min(newPositions[i] ?? nextPage.length, nextPage.length);
    nextPage.splice(pos, 0, row);
  });
  return { page: nextPage, left: nextLeft };
}
