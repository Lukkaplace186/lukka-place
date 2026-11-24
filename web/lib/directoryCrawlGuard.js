/**
 * Crawlers on the agent directory's filter combinations (2026-11-24).
 *
 * Every commune chip on /agents is a link that adds one more commune (up to
 * five), and each result page offers the next set, so the filtered URLs
 * (`/agents?communes=A,B,C&offre=vente&verifies=1…`) never run out. Measured
 * on production that day: /agents was rendered about twice a second (two
 * directory queries each) while people opened it 24 times in 24 hours; 84 %
 * of all requests reaching the web app were crawlers walking those
 * combinations — GPTBot, Reflectionbot, a crawler from Meta's network, and a
 * scraper rotating Chrome user agents from 30 addresses. It was most of the
 * database's egress (~3 GB a day).
 *
 * Two layers, because the worst one does not read robots.txt:
 *  - app/robots.js disallows the filtered URLs (`/agents?`, `/en/agents?`)
 *    and keeps the plain pages (`?page=N`) open, the path to every profile.
 *    Search engines and AI assistants (GPTBot is welcome on the rest of the
 *    site, owner 2026-11-05) obey it.
 *  - middleware.js turns away a FILTERED directory request that claims to be
 *    desktop Chrome but carries no `Sec-Fetch-Mode`. Chrome has sent that
 *    header on every navigation and fetch since version 76 (2019), Android
 *    WebViews included; iOS Chrome says "CriOS" and is not matched. A person
 *    caught by mistake gets a short page with a link to the unfiltered
 *    directory — never a broken site, and nothing outside filtered /agents.
 */

/** Query keys that make a directory URL a filtered one (lib/agentDirectoryRules.js). */
export const DIRECTORY_FILTER_KEYS = ['q', 'nom', 'ville', 'communes', 'commune', 'pres', 'offre', 'verifies', 'tri'];

const DIRECTORY_PATHS = new Set(['/agents', '/en/agents']);

/** `/agents` or `/en/agents` with at least one filter in the query (page alone is not a filter). */
export function isFilteredDirectoryRequest(pathname, searchParams) {
  if (!DIRECTORY_PATHS.has(String(pathname || '').replace(/\/+$/, '') || '/')) return false;
  if (!searchParams || typeof searchParams.has !== 'function') return false;
  return DIRECTORY_FILTER_KEYS.some((key) => searchParams.has(key));
}

/**
 * A user agent that says desktop/Android Chrome but sent no Sec-Fetch-Mode:
 * a script wearing Chrome's name. `headers` is a Headers object (or anything
 * with get()).
 */
export function looksLikeImpersonatedChrome(headers) {
  const get = (name) => {
    try {
      return headers?.get?.(name) || '';
    } catch {
      return '';
    }
  };
  const ua = get('user-agent');
  if (!/\bChrome\/\d+/.test(ua) || /\bCriOS\//.test(ua)) return false;
  return !get('sec-fetch-mode');
}

/** The answer a turned-away request gets: small, not cached, not indexed. */
export const CRAWL_REFUSAL = {
  status: 403,
  body:
    '<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex">' +
    '<title>Lukka Place</title>' +
    '<p>Cette recherche dans l’annuaire n’est pas disponible pour les accès automatisés.</p>' +
    '<p><a href="/agents">Voir l’annuaire des agents</a></p>',
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex',
    'x-lukka-crawl-guard': 'directory-filters',
  },
};
