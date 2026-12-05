import { getSimilarListings } from '@/lib/listings';
import { otherAgencyCard, otherAgencyListings } from '@/lib/similarSearch';

const SHOWN = 3;

/**
 * GET /api/listings/:id/other-agencies — up to three close matches from
 * agencies other than this listing's (lib/similarSearch.js
 * otherAgencyListings), for the card a customer sees when they come back
 * from WhatsApp (components/WhatsAppIntentSheet.js, 2026-11-29: contacts were
 * concentrated on a few agencies). Public listings only — getSimilarListings
 * applies the approval filter. Fails quiet: an error is an empty list, and
 * the card then simply closes as before.
 */
export async function GET(_request, { params }) {
  const id = Number.parseInt((await params).id, 10);
  if (!Number.isSafeInteger(id) || id <= 0) return Response.json({ listings: [] }, { status: 400 });
  try {
    const rows = await getSimilarListings(id, 30);
    const listings = otherAgencyListings(rows, SHOWN).map(otherAgencyCard);
    return Response.json({ listings }, { headers: { 'Cache-Control': 'public, max-age=300' } });
  } catch (err) {
    console.error(`[other-agencies] listing #${id}: ${err.message}`);
    return Response.json({ listings: [] });
  }
}
