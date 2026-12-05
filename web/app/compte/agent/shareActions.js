'use server';

import { getCurrentAgentId } from '@/lib/agentSession';
import { agentBrandFields, getFlyerListing, getFlyerListings, frenchTypeText, PLATFORM_MARK_PATH } from '@/lib/listingFlyer';
import { SHARE_SOURCES, agentContactPhone, buildListingSocialCopy, listingPublicUrl, shareBlocker } from '@/lib/listingShareCopy';
import { optimisableImageSrc, optimisedImageUrl, LOGO_WIDTH } from '@/lib/marketing/sharePackData';
import { buildShareKit } from '@/lib/marketing/shareKit';
import { buildSoldShareKit } from '@/lib/marketing/soldShareKit';
import { allTimeWindow, buildMandateCaption, buildMandateReport } from '@/lib/marketing/mandateReportCopy';
import { getMandateCounts } from '@/lib/marketing/mandateReport';
import { listingImages } from '@/lib/listingView';
import { getListingShareCount, recordListingShares } from '@/lib/listingShares';
import { MAX_IDS_PER_RECORD, normaliseShareRecord } from '@/lib/listingShareRules';
import { ensureAgentShareCode } from '@/lib/partners';
import { facebookDebuggerUrl, refreshFacebookPreview } from '@/lib/facebookPreview';
import { prepareListingOgCard } from '@/lib/listingOgRender';

function supabaseHost() {
  try {
    return process.env.SUPABASE_URL ? new URL(process.env.SUPABASE_URL).host : null;
  } catch {
    return null;
  }
}

async function ownedListing(listingId) {
  const agentId = await getCurrentAgentId();
  if (!agentId) return { error: { ok: false, reason: 'auth' } };
  const listing = await getFlyerListing(agentId, Number.parseInt(listingId, 10));
  if (!listing) return { error: { ok: false, reason: 'not_found' } };
  return { listing, agentId };
}

/**
 * Everything the "Visuel & partage" dialog needs for one of the agent's own
 * listings, in one round trip: whether it can be advertised, the captions,
 * and the SHARE PACK the browser draws every image format from
 * (lib/marketing/sharePackData.js). The dialog keeps the pack in IndexedDB
 * (lib/sharePack.js), so the agent can make the graphic again with no
 * connection.
 *
 * Built server-side so the French dictionary (for the parcelle sub-type label)
 * never ships to the browser just to write one caption. The kit itself is
 * lib/marketing/shareKit.js, shared with the team's own share action.
 *
 * @returns {Promise<{ok: true, shareable: boolean, blocker: string|null, url: string, copy: string,
 *                    copies: Record<keyof SHARE_SOURCES, string>, pack: object}
 *                  |{ok: false, reason: 'auth'|'not_found'}>}
 */
export async function getSharePackAction(listingId) {
  const { listing, agentId, error } = await ownedListing(listingId);
  if (error) return error;
  return buildShareKit(listing, { refCode: await ensureAgentShareCode(agentId), agentId });
}

/**
 * Makes Facebook read the agent's feed caption link now (their partner code
 * included — it is its own cache entry at Facebook), so their post shows the
 * photo card (lib/facebookPreview.js). Same ownership query as the kit; the
 * URL is rebuilt here, never taken from the browser.
 */
export async function refreshFacebookPreviewAction(listingId) {
  const { listing, agentId, error } = await ownedListing(listingId);
  if (error) return error;
  const kit = buildShareKit(listing, { refCode: await ensureAgentShareCode(agentId), agentId });
  if (!kit.shareable) return { ok: false, reason: 'not_shareable' };
  // Draw the link preview card first, so Facebook's crawler finds it ready
  // (lib/listingOgRender.js: a fresh drawing outlasted its timeout).
  await prepareListingOgCard(listing.id);
  const result = await refreshFacebookPreview(kit.socialUrl);
  return { ok: true, url: kit.socialUrl, debuggerUrl: facebookDebuggerUrl(kit.socialUrl), status: result.status };
}

/**
 * "Loué via Lukka Place" — the card for one of the agent's own listings they
 * have just marked let / sold (lib/marketing/soldShareKit.js). Same ownership
 * query as the listing kit; a listing that is not closed is not shareable.
 */
export async function getSoldSharePackAction(listingId) {
  const { listing, agentId, error } = await ownedListing(listingId);
  if (error) return error;
  return buildSoldShareKit(listing, { refCode: await ensureAgentShareCode(agentId), agentId });
}

/**
 * "Statut du jour" — the share kits for several of the agent's own listings
 * in ONE round trip (a phone on 3G pays per request). Each id goes through the
 * same ownership query as the single-listing kit; one that is not theirs, or
 * no longer shareable, is left out rather than failing the batch.
 *
 * @returns {Promise<{ok: true, kits: Array<object>}|{ok: false, reason: 'auth'|'invalid'}>}
 */
export async function getStatusPacksAction(listingIds) {
  const agentId = await getCurrentAgentId();
  if (!agentId) return { ok: false, reason: 'auth' };
  const ids = [...new Set((Array.isArray(listingIds) ? listingIds : []).map(Number))]
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .slice(0, MAX_IDS_PER_RECORD);
  if (!ids.length) return { ok: false, reason: 'invalid' };

  const refCode = await ensureAgentShareCode(agentId);
  const kits = [];
  for (const id of ids) {
    const listing = await getFlyerListing(agentId, id);
    if (!listing) continue;
    const kit = buildShareKit(listing, { refCode, agentId });
    // statusUrl: the listing's link for a Status (utm_source wa_status + the
    // agent's code), for the one-line-per-listing text of "Tout partager"
    // (lib/statusShareText.js). The single-image caption is kit.copies.image.
    if (kit.shareable) kits.push({ ...kit, statusUrl: listingPublicUrl(listing.id, { source: SHARE_SOURCES.image, ref: refCode }) });
  }
  return { ok: true, kits };
}

/** A page of Mes biens is at most this many rows; anything past it is ignored. */
const MAX_CAPTION_IDS = 60;

/**
 * The WhatsApp caption for each of the agent's own LIVE listings on the page,
 * in one round trip — what the card's direct "Partager sur WhatsApp" button
 * opens wa.me with. Fetched once when Mes biens mounts so the button is a
 * real link at tap time: an `await` between the tap and `window.open` is what
 * iPhone Safari blocks as a popup.
 *
 * Same text as the share kit's "Envoyer sur WhatsApp" (utm_source
 * wa_message). A listing that is not theirs, or not shareable (shareBlocker),
 * is left out; the button falls back to the short title + link message.
 *
 * @returns {Promise<{ok: true, captions: Record<string, string>}|{ok: false, reason: 'auth'|'failed'}>}
 */
export async function getWhatsAppCaptionsAction(listingIds) {
  const agentId = await getCurrentAgentId();
  if (!agentId) return { ok: false, reason: 'auth' };
  const ids = (Array.isArray(listingIds) ? listingIds : []).slice(0, MAX_CAPTION_IDS);
  try {
    const [rows, refCode] = await Promise.all([getFlyerListings(agentId, ids), ensureAgentShareCode(agentId)]);
    const captions = {};
    for (const listing of rows) {
      if (shareBlocker(listing)) continue;
      captions[String(listing.id)] = buildListingSocialCopy(listing, {
        typeText: frenchTypeText(listing),
        contactPhone: agentContactPhone(listing),
        contactName: agentBrandFields(listing).name,
        url: listingPublicUrl(listing.id, { source: SHARE_SOURCES.whatsapp, ref: refCode }),
      });
    }
    return { ok: true, captions };
  } catch (err) {
    console.error(`[share-captions] agent ${agentId}: ${err.message}`);
    return { ok: false, reason: 'failed' };
  }
}

/**
 * Records that the agent shared, downloaded, copied or printed one or more of
 * their listings (lib/listingShareRules.js says what counts). The browser
 * calls this fire-and-forget AFTER the share has happened, so nothing here can
 * delay or block one; a refusal, a missing table or a dead connection simply
 * records nothing.
 *
 * The agent id comes from the session. Ownership and "is it live" are checked
 * inside the INSERT (lib/listingShares.js), and a repeated tap inside the
 * dedupe window writes nothing.
 *
 * @returns {Promise<{ok: boolean, recorded?: number}>}
 */
export async function recordListingSharesAction(input) {
  const agentId = await getCurrentAgentId();
  if (!agentId) return { ok: false };
  const record = normaliseShareRecord(input);
  if (!record) return { ok: false };
  try {
    return { ok: true, recorded: await recordListingShares(agentId, record) };
  } catch (err) {
    console.error(`[listing-shares] record failed for agent ${agentId}: ${err.message}`);
    return { ok: false };
  }
}

/**
 * The landlord report ("Rapport de diffusion") for one of the agent's own
 * listings: the counts since the listing went online, the card's fields and
 * the caption. Live numbers only — there is no offline copy of a report, since
 * a report that is a day old is a report with the wrong numbers on it.
 *
 * Allowed for a listing in any state: an owner whose property is pending or
 * under offer still wants to know what happened, and the status line says
 * where it stands.
 *
 * @returns {Promise<{ok: true, report: object, caption: string, photo: string|null, mark: string}
 *                  |{ok: false, reason: 'auth'|'not_found'|'failed'}>}
 */
export async function getMandateReportAction(listingId) {
  const { listing, agentId, error } = await ownedListing(listingId);
  if (error) return error;

  try {
    // Since the listing went online (2026-10-06): every visit, not 7 days.
    const window = allTimeWindow(listing.created_at, new Date());
    const [counts, shares] = await Promise.all([
      getMandateCounts(listing.id, window),
      // Same 7 days as the tiles. null (unknown) prints nothing.
      getListingShareCount(listing.id, { from: window.from, until: window.end }),
    ]);
    const report = buildMandateReport(listing, counts, {
      typeText: frenchTypeText(listing),
      brand: agentBrandFields(listing),
      window,
      shares,
    });
    const cover = listingImages(listing).find((src) => optimisableImageSrc(src, { supabaseHost: supabaseHost() }));
    return {
      ok: true,
      report,
      caption: buildMandateCaption(listing, report, counts, { refCode: await ensureAgentShareCode(agentId) }),
      // Drawn at 212px on the card; the 384px variant is plenty.
      photo: cover ? optimisedImageUrl(cover, LOGO_WIDTH) : null,
      mark: PLATFORM_MARK_PATH,
    };
  } catch (err) {
    console.error(`[mandate-report] listing ${listing.id}: ${err.message}`);
    return { ok: false, reason: 'failed' };
  }
}
