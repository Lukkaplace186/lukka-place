import { SHARED_IP_MAX_EVENTS, clientKey, rateLimited } from '@/lib/eventIngest';
import { sanitizeWaSheetEvent, userAgentKind, webviewHost } from '@/lib/waSheetRules';

/**
 * POST /api/telemetry/wa-sheet — one log line per WhatsApp sheet step
 * (lib/waSheetRules.js has why). Public, write-only, validated; nothing
 * free-text is logged and nothing is stored.
 */
export async function POST(request) {
  if (rateLimited(`wa-sheet:${clientKey(request)}`, SHARED_IP_MAX_EVENTS)) {
    return new Response(null, { status: 429 });
  }
  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return new Response(null, { status: 400 });
  }
  const clean = sanitizeWaSheetEvent(body);
  if (clean) {
    const userAgent = request.headers.get('user-agent');
    const host = webviewHost(userAgent, request.headers.get('x-requested-with'));
    console.log(`[wa-sheet] ${JSON.stringify({ ...clean, ua: userAgentKind(userAgent), ...(host ? { host } : {}) })}`);
  }
  return new Response(null, { status: 204 });
}
