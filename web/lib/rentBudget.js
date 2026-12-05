/**
 * Budget landing pages (2026-12-05, owner: "Google pages for each commune and
 * price"): /location/moins-de-300-dollars, /location/limete/moins-de-300-dollars,
 * /location/maisons/limete/moins-de-300-dollars… — "maison à louer Kinshasa
 * 300 dollars" is how people search (Search Console: "maison à louer à
 * kinshasa 250", "… 100 par mois", "kintambo … 200$", "under $800").
 *
 * Rent only, by MONTHLY amount: a yearly rent counts as a twelfth, a day or
 * week rate (short stay) never counts, and "prix sur demande" (price 0) is
 * never "under $300" — the same reading as the price guide and the market
 * medians. p.price is the canonical USD figure.
 *
 * Pure and import-free: lib/listings.js (SQL), lib/seoPages.js (URLs) and
 * lib/localePaths.js all use it.
 */

/** The bands, in dollars a month. The "Par budget" line and the sitemap follow this list. */
export const RENT_BUDGETS = [200, 300, 500, 1000];

/**
 * A budget page (and its link and sitemap entry) needs this many listings:
 * the same floor as a type in one place (MIN_NARROW_LANDING_LISTINGS), so
 * Google is never sent to a near-empty page.
 */
export const MIN_BUDGET_LANDING_LISTINGS = 3;

/** 300 → "moins-de-300-dollars". */
export function budgetSlug(amount) {
  return `moins-de-${amount}-dollars`;
}

/** 300 → "under-300-dollars" (the /en twin). */
export function englishBudgetSlug(amount) {
  return `under-${amount}-dollars`;
}

/** "moins-de-300-dollars" → 300; anything that is not one of RENT_BUDGETS → null. */
export function budgetFromSlug(slug) {
  const m = /^moins-de-(\d{2,5})-dollars$/.exec(String(slug || '').toLowerCase());
  const amount = m ? Number(m[1]) : null;
  return RENT_BUDGETS.includes(amount) ? amount : null;
}

/** "under-300-dollars" → 300, or null. */
export function budgetFromEnglishSlug(slug) {
  const m = /^under-(\d{2,5})-dollars$/.exec(String(slug || '').toLowerCase());
  const amount = m ? Number(m[1]) : null;
  return RENT_BUDGETS.includes(amount) ? amount : null;
}

/**
 * A rental's monthly amount in USD, or NULL when it has none to compare: no
 * price, a short-stay rate, or not a rental. `alias` is the properties alias.
 */
export function monthlyRentSql(alias = 'p') {
  return `(CASE WHEN ${alias}.purpose = 'rent' AND ${alias}.price > 0
       AND COALESCE(${alias}.price_period, 'mois') NOT IN ('jour', 'semaine')
     THEN (CASE WHEN ${alias}.price_period = 'an' THEN ${alias}.price / 12.0 ELSE ${alias}.price END) END)`;
}
