import { SITE_URL } from '@/lib/constants';

/**
 * Crawlers that harvest content into datasets, image collections or SEO
 * databases anyone can buy or download, banned from the whole site
 * (2026-11-05, owner: no scraping — /conditions, article 7). robots.txt is a
 * request, not a lock: well-behaved bots obey it, and article 7.3 says that
 * obeying or ignoring it grants nobody any right.
 *
 * Deliberately NOT a "block everyone but Google and Bing" allow-list: the
 * link-preview bots (WhatsApp, Facebook, X, LinkedIn) read robots.txt too, and
 * blocking them would strip the photo card from every listing link agents
 * share — the main way listings travel. Add a name here when a new harvester
 * shows up in the logs.
 *
 * AI ASSISTANTS ARE DELIBERATELY NOT HERE (owner, 2026-11-05): someone asking
 * ChatGPT, Claude, Gemini, Perplexity, Meta AI, Apple or DuckDuckGo for an
 * apartment in Kinshasa should be pointed at Lukka Place. Their crawlers
 * (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-User,
 * Google-Extended, PerplexityBot, Perplexity-User, meta-externalagent,
 * FacebookBot, Applebot-Extended, DuckAssistBot, MistralAI-User, YouBot…)
 * fall under '*'. What stays banned is a dataset or harvester with no
 * assistant sending people back to us.
 */
const BLOCKED_CRAWLERS = [
  // Open datasets and image harvesters (copied wholesale, no visitors back)
  'CCBot', // Common Crawl: a public dump anyone downloads
  'cohere-training-data-crawler',
  'AI2Bot',
  'Ai2Bot-Dolma',
  'Diffbot', // sells extracted data
  'omgili',
  'omgilibot',
  'Timpibot',
  'ImagesiftBot', // image collections — the listing photos
  'img2dataset',
  'Bytespider', // ByteDance: known to crawl far harder than its share of visitors
  // Bulk SEO / data harvesters
  'AhrefsBot',
  'SemrushBot',
  'MJ12bot',
  'DotBot',
  'DataForSeoBot',
  'BLEXBot',
  'SeekportBot',
  'magpie-crawler',
];

/**
 * The agent directory's FILTERED pages (`/agents?communes=…&offre=…`) are an
 * endless set of URLs: every commune chip links to one more combination.
 * Crawlers walking them rendered /agents about twice a second on 2026-11-24
 * against 24 human visits a day (lib/directoryCrawlGuard.js). The directory
 * itself and its plain pages (`?page=N`, the only path to every agent
 * profile, which the sitemap does not list) stay open: the longer Allow wins
 * over the shorter Disallow, and a filtered page-2 URL starts with its filter
 * (lib/agentDirectoryRules.js directoryHref), so it stays disallowed.
 */
const DIRECTORY_FILTERED = ['/agents?', '/en/agents?'];
const DIRECTORY_PAGES = ['/agents?page=', '/en/agents?page='];

export default function robots() {
  const base = SITE_URL.replace(/\/+$/, '');
  return {
    rules: [
      {
        userAgent: '*',
        allow: ['/', ...DIRECTORY_PAGES],
        disallow: ['/admin', '/compte', '/api/', '/r/', '/messages', ...DIRECTORY_FILTERED],
      },
      { userAgent: BLOCKED_CRAWLERS, disallow: '/' },
    ],
    sitemap: `${base}/sitemap.xml`,
    host: base,
  };
}
