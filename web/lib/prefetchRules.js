// When the app fetches a listing ahead (lib/usePrefetchWhenSeen.js). Pure,
// so the rule is tested without React.

// At most this many listings fetched ahead in any PREFETCH_WINDOW_MS:
// scrolling a long list never turns into a download of every listing in it.
// The window is how long the router keeps a fetched page (staleTimes.static).
export const PREFETCH_PER_WINDOW = 12;
export const PREFETCH_WINDOW_MS = 180_000;

/**
 * Whether one more listing may be fetched ahead. `fetched` maps href -> when
 * it was fetched; fetches older than the window are forgotten (their page has
 * left the router's cache).
 */
export function mayPrefetch(href, fetched, { lightData = false, now = Date.now(), max = PREFETCH_PER_WINDOW } = {}) {
  if (!href || lightData) return false;
  for (const [key, at] of fetched) if (now - at > PREFETCH_WINDOW_MS) fetched.delete(key);
  if (fetched.has(href)) return false;
  return fetched.size < max;
}

/** Whether this visit to `pathname` is a return (and records it). RefreshOnReturn. */
export function isReturnVisit(pathname, visited) {
  if (!pathname) return false;
  if (visited.has(pathname)) return true;
  visited.add(pathname);
  return false;
}
