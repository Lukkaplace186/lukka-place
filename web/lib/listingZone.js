import { COMMUNE_CENTROIDS, inferListingCommune, quartierPoint } from './geocoding';
import { scatterRadiusMeters } from './communeScatter';

// Server-side (app/(site)/listings/[id]/page.js passes the result as a prop):
// the quartier table and city data stay out of the listing page's browser
// bundle (tests/unit/navigation-speed.test.js).
/** Radius of the zone drawn around a quartier's checked point (no stored coordinate). */
export const QUARTIER_ZONE_M = 800;

/**
 * The zone a listing WITHOUT stored coordinates is shown in, from our own
 * data only — never a Geocoding call (2026-12-02). Until then the detail page
 * geocoded these listings in the visitor's browser (PropertyMap) on every
 * view: ~1,100 billable Geocoding requests a day once ads brought traffic,
 * for listings the engine's name-checked cascade had already failed to place.
 *
 * Same sources /listings uses for them: the quartier's checked point
 * (lib/data/quartier-points.json, QUARTIER_ZONE_M), else the commune's centre
 * with the radius its listings are spread over on the map
 * (lib/communeScatter.js). Null when neither is known — the page then says
 * the place is not stated rather than drawing a guess.
 */
export function approximateZone(listing) {
  const quartier = quartierPoint(listing);
  if (quartier) return { lat: quartier.lat, lng: quartier.lng, radius: QUARTIER_ZONE_M, level: 'quartier' };
  const commune = inferListingCommune(listing);
  const centre = commune ? COMMUNE_CENTROIDS[commune] : null;
  if (centre) return { lat: centre.lat, lng: centre.lng, radius: scatterRadiusMeters(commune), level: 'commune' };
  return null;
}
