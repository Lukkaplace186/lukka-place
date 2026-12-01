/**
 * The WhatsApp sheet's own funnel, as log lines (2026-11-21). From
 * 2026-11-19 15:17 UTC to 11-21 05:56 UTC the listing page's bottom-bar
 * WhatsApp recorded no tap while listing visitors were at a record and no
 * deploy, setting or rate limit explained it. What we recorded could not say
 * whether people stopped tapping or their taps were lost in the browser:
 * nothing marked the sheet opening. Now each step is one line —
 *   [wa-sheet] {"step":"open","placement":"listing_mobile_bar","listingId":1272,"ua":"fb_inapp"}
 * and /api/telemetry/lead-click logs one [lead-click] line per request it
 * answers. open → choose → lead-click separates "nobody taps" from "taps are
 * lost" within a day. Read on the VPS with
 *   pm2 logs lukka-place-web --lines 20000 --nostream | grep -E '\[(wa-sheet|lead-click)\]'
 * No table, no free text, no visitor identifier.
 */
// others_shown / others_open (2026-11-29): the other agencies' listings after
// « Oui, c'est envoyé » (components/WhatsAppIntentSheet.js) were shown / one opened.
export const WA_SHEET_STEPS = ['open', 'choose', 'others_shown', 'others_open'];
const PLACEMENTS = ['card', 'listing_desktop', 'listing_mobile_bar', 'map_card'];

/** The browser kind from a User-Agent: in-app browsers are where a tap can be swallowed. */
export function userAgentKind(ua) {
  const text = String(ua || '');
  if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(text)) return 'fb_inapp';
  if (/Instagram/i.test(text)) return 'ig_inapp';
  if (/TikTok|musical_ly|BytedanceWebview/i.test(text)) return 'tiktok_inapp';
  if (/; wv\)|WebView/i.test(text)) return 'webview';
  return 'browser';
}

export function sanitizeWaSheetEvent(body) {
  if (!body || !WA_SHEET_STEPS.includes(body.step)) return null;
  const listingId = Number.parseInt(body.listingId, 10);
  return {
    step: body.step,
    placement: PLACEMENTS.includes(body.placement) ? body.placement : null,
    listingId: Number.isInteger(listingId) && listingId > 0 ? listingId : null,
  };
}

/**
 * Which app an Android "webview" visitor is inside (2026-12-01). From
 * 2026-11-27 a third of the WhatsApp sheet's opens came from plain Android
 * web views — 28 of their 35 taps from Facebook ads, yet not Facebook's own
 * in-app browser — and only ~24 % of those opens led to a choice (67 % in a
 * browser). This names the host so we know whether WhatsApp can even open
 * there. Only for userAgentKind 'webview'; never the full user agent, never
 * a device model, nothing about the person:
 *   1. a known app mark in the user agent;
 *   2. the X-Requested-With header Android web views send with the host
 *      app's package name (e.g. com.facebook.lite), when it looks like one;
 *   3. otherwise up to two extra product tokens after "wv)" that are not
 *      the standard WebKit/Chrome ones, else 'unknown'.
 */
const KNOWN_HOSTS = [
  [/FBAN\/EMA|FBLC|FB_IAB\/FB4L/i, 'facebook_lite'],
  [/MessengerLite|FB_IAB\/MESSENGER_LITE/i, 'messenger_lite'],
  [/Orca-Android|FB_IAB\/MESSENGER|Messenger/i, 'messenger'],
  [/AudienceNetwork|FBAudienceNetwork/i, 'audience_network'],
  [/Snapchat/i, 'snapchat'],
  [/Pinterest/i, 'pinterest'],
  [/Telegram/i, 'telegram'],
  [/LinkedInApp/i, 'linkedin'],
  [/Twitter|TwitterAndroid/i, 'x'],
  [/\bLine\//, 'line'],
  [/GSA\//, 'google_app'],
  [/OPR\/|Opera/i, 'opera'],
  [/UCBrowser/i, 'ucbrowser'],
  [/MiuiBrowser/i, 'miui_browser'],
  [/HeyTapBrowser/i, 'heytap'],
  [/PHX\//, 'phoenix'],
  [/LukkaPlaceApp/, 'lukka_app'],
];
const STANDARD_TOKENS = new Set(['Mozilla', 'AppleWebKit', 'Version', 'Chrome', 'Mobile', 'Safari']);
const PACKAGE_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,6}$/i;

export function webviewHost(ua, requestedWith = null) {
  const text = String(ua || '');
  if (userAgentKind(text) !== 'webview') return null;
  for (const [re, name] of KNOWN_HOSTS) if (re.test(text)) return name;
  const pkg = String(requestedWith || '').trim();
  if (pkg && pkg.length <= 80 && PACKAGE_RE.test(pkg)) return pkg.toLowerCase();
  const after = text.split(/; wv\)/)[1] || '';
  const extra = [...after.matchAll(/([A-Za-z][\w.-]{1,30})\/[\w.]+/g)]
    .map((m) => m[1])
    .filter((name) => !STANDARD_TOKENS.has(name))
    .slice(0, 2);
  return extra.length ? extra.join('+') : 'unknown';
}

/**
 * One tap, one line (2026-12-01): in Android web views a single tap was often
 * logged as two 'open' lines in the same second (24 of 172 webview opens over
 * 29 Nov – 1 Dec), which made the sheet look worse than it was. The same step
 * on the same listing within `windowMs` is sent once. Only the count changes;
 * the sheet itself behaves as before.
 */
export const WA_SHEET_DEDUPE_MS = 1500;

export function createStepDeduper(windowMs = WA_SHEET_DEDUPE_MS) {
  const last = new Map();
  return function shouldSend(step, listingId, now = Date.now()) {
    const key = `${step}:${listingId ?? ''}`;
    const previous = last.get(key);
    last.set(key, now);
    return previous === undefined || now - previous > windowMs;
  };
}
