/**
 * The hero search's "Chambres" row (2026-11-25, owner request): Studio · 1 ·
 * 2 · 3 · 4+, between "Type de bien" and "Budget". Pure, so the unit tier
 * can pin it.
 *
 * - 1, 2 and 3 are EXACT (`beds_min = beds_max = n`): a renter who asks for
 *   "2 chambres" means two, and the live buckets partition cleanly (Kinshasa
 *   rents on 2026-11-25: 101 / 275 / 172 / 32 for 1 / 2 / 3 / 4+). 4+ is a
 *   minimum. /listings' own pill stays "N+" and shows a range it was handed
 *   (bedsRangeLabel).
 * - Studio is the Studio PROPERTY TYPE, not "0 chambres": every studio is
 *   stored with no bedroom count, and so are offices and plots, so a beds
 *   filter could never find studios alone. It is a shortcut for the type
 *   select's own "Studio" option, offered only when that type has listings.
 * - The row is hidden for land and commercial space, where a bedroom count
 *   means nothing, and its value is then not sent.
 */
import { COMMERCIAL_FILTER_VALUE } from './commercialSpaces';

/** '4' is the last step and means "4 or more". */
export const HERO_BED_STEPS = Object.freeze(['1', '2', '3', '4']);

export const STUDIO_TYPE = 'studio';

const NO_BEDROOM_TYPES = new Set(['terrain', 'ferme / terrain agricole', 'ferme']);

/** The URL params for a chosen step; '' for each when none is chosen. */
export function heroBedsParams(beds) {
  const step = String(beds ?? '');
  if (!HERO_BED_STEPS.includes(step)) return { beds_min: '', beds_max: '' };
  const top = step === HERO_BED_STEPS[HERO_BED_STEPS.length - 1];
  return { beds_min: step, beds_max: top ? '' : step };
}

/** Whether a bedroom count means something for the chosen type ('' = every type). */
export function typeHasBedrooms(type, facets = []) {
  if (!type) return true;
  if (type === COMMERCIAL_FILTER_VALUE || NO_BEDROOM_TYPES.has(type)) return false;
  return facets.find((f) => f.value === type)?.group !== 'commercial';
}

/** Studio is offered only when the type list (real counts) carries it. */
export function studioOffered(facets = []) {
  return facets.some((f) => f.value === STUDIO_TYPE && Number(f.count) > 0);
}
