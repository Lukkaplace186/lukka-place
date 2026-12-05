import { NextResponse } from 'next/server';
import { getMapExtent, getMapMarkers } from '@/lib/listings';
import { parseListingsSearchParams } from '@/lib/searchQuery';
import { publicVille } from '@/lib/publicCities';
import { parseBounds } from '@/lib/mapViewport';
import { BROWSER_CACHE_CONTROL, CDN_CACHE_CONTROL } from '@/lib/edgeCache';

/**
 * The same answer for everyone (no cookie or session is read here), so
 * Cloudflare may keep it for a minute, like the public pages (lib/edgeCache.js,
 * 2026-12-04, owner: the map is slow to load). Browsers keep nothing. The
 * cache rule must include /api/listings/map for this to take effect; until it
 * does, these headers change nothing. An error is never kept.
 */
function shareable(body) {
  const response = NextResponse.json(body);
  response.headers.set('Cache-Control', BROWSER_CACHE_CONTROL);
  response.headers.set('CDN-Cache-Control', CDN_CACHE_CONTROL);
  return response;
}

/**
 * GET /api/listings/map — the /listings map's own read path, decoupled from
 * the list pane's 12-per-page pagination.
 *
 *   ?<filters>&sw_lat=&sw_lng=&ne_lat=&ne_lng=
 *       → { markers, approximate, unlocated, unlocatedIds, truncated }
 *         Every approved listing matching the filters inside the box, as
 *         lightweight markers (lib/listings.js getMapMarkers). The location
 *         filters are replaced by the box; everything else still applies.
 *   ?<filters>&extent=1
 *       → { extent, total }
 *         The box around everything matching, for the map's opening view.
 *
 * Filters are the exact /listings query params, through the same
 * parseListingsSearchParams the page and /api/listings/count use, so the map
 * can never apply a filter differently from the list beside it.
 *
 * Public data behind the same APPROVED_FILTER as every other read, so this is
 * safe to call from the browser.
 */
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const filters = parseListingsSearchParams(searchParams);
  // Same rule as the page: a city that is not public yet is no city.
  filters.ville = await publicVille(filters.ville);

  if (searchParams.get('extent') === '1') {
    return shareable(await getMapExtent(filters));
  }

  const { bounds, error } = parseBounds(searchParams);
  if (error) return NextResponse.json({ error }, { status: 400 });

  return shareable(await getMapMarkers(filters, bounds));
}
