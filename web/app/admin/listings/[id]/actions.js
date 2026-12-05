'use server';

import { PriceSyncError } from '@/lib/enginePrice';
import { revalidatePath } from 'next/cache';
import { requireAdmin } from '@/lib/adminSession';
import { recordAudit } from '@/lib/adminAudit';
import {
  adminSetMarketStatus, adminUpdateListing, adminSetListingVisible, adminSetListingDetails, getListingForAdmin,
} from '@/lib/adminListings';
import { validClosingDate } from '@/lib/statusCheck';
import { listingDetailsFromForm } from '@/lib/listingDetails';
import { setListingGallery } from '@/lib/agentListings';
import { geocodeListing } from '@/lib/adminApi';
import { keepQuartierAPlace } from '@/lib/quartierLandmark';
import { getT } from '@/lib/i18n/server';
import { MAX_ENTRY_MONTHS, normaliseArea } from '@/lib/listingView';

const LISTING_STATUSES = ['active', 'under_offer', 'closed'];
const PURPOSES = ['rent', 'sale'];
const CURRENCIES = ['USD', 'CDF'];
const PRICE_PERIODS = ['mois', 'an', 'jour', 'semaine', 'total', ''];

/** '' -> null, so clearing a field in the form genuinely clears the column. */
function text(formData, name, max = 300) {
  const value = formData.get(name);
  if (value === null) return undefined;
  const trimmed = String(value).trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function int(formData, name) {
  const value = formData.get(name);
  if (value === null) return undefined;
  const raw = String(value).trim();
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function decimal(formData, name) {
  const value = formData.get(name);
  if (value === null) return undefined;
  const raw = String(value).trim();
  if (!raw) return null;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Granular metadata override on any listing. Every enum is validated against a
 * real allow-list, the commune against the canonical list bound at render time,
 * and sold figures are only accepted with `listing_status = 'closed'`.
 */
export async function adminUpdateListingAction(propertyId, validCommunes, validCategoryIds, formData) {
  const t = await getT();
  try {
    const session = await requireAdmin('listings.edit');

    const listingStatus = String(formData.get('listing_status') || '');
    if (listingStatus && !LISTING_STATUSES.includes(listingStatus)) {
      return { ok: false, error: `Statut invalide : ${listingStatus}` };
    }

    const purpose = String(formData.get('purpose') || '');
    if (purpose && !PURPOSES.includes(purpose)) return { ok: false, error: t('errors.invalidTransaction') };

    const currency = String(formData.get('currency') || '');
    if (currency && !CURRENCIES.includes(currency)) return { ok: false, error: t('errors.invalidCurrency') };

    const pricePeriod = String(formData.get('price_period') || '');
    if (!PRICE_PERIODS.includes(pricePeriod)) return { ok: false, error: t('errors.invalidPeriodicity') };

    const commune = text(formData, 'commune', 60);
    if (commune && !validCommunes.includes(commune)) return { ok: false, error: t('errors.invalidCommune') };

    const categoryId = int(formData, 'category_id');
    if (categoryId != null && !validCategoryIds.includes(categoryId)) {
      return { ok: false, error: t('errors.invalidPropertyType') };
    }

    const price = decimal(formData, 'price');
    if (price != null && price <= 0) return { ok: false, error: t('errors.priceMustBePositive') };

    const soldPrice = decimal(formData, 'sold_price');
    const soldAt = text(formData, 'sold_at', 10);
    if ((soldPrice != null || soldAt != null) && listingStatus !== 'closed') {
      return { ok: false, error: t('errors.soldFieldsNeedClosedStatus') };
    }
    if (soldAt && Number.isNaN(new Date(`${soldAt}T12:00:00Z`).getTime())) {
      return { ok: false, error: t('errors.invalidTransactionDate') };
    }

    // properties.area is TEXT NOT NULL and '0' is its "not stated" (hasArea()).
    // A blank field used to be written as NULL, which Postgres refused, so a
    // listing with no surface could not be saved at all (#326, 2026-10-20).
    const areaRaw = formData.get('area');
    const areaValue = areaRaw === null ? undefined : normaliseArea(areaRaw);
    if (Number.isNaN(areaValue)) return { ok: false, error: t('errors.invalidArea') };

    const before = await getListingForAdmin(propertyId);
    // Entering or leaving 'closed' is the market panel's job
    // (adminSetMarketStatusAction): it also takes the listing off public search
    // or puts it back, as an agent close does. Here a close is only corrected,
    // and a correction keeps a real date (the date is what makes it a close).
    if (before && listingStatus) {
      const wasClosed = before.listing_status === 'closed';
      if (wasClosed !== (listingStatus === 'closed')) {
        return { ok: false, error: t('admin.listingMarket.errors.useMarketPanel') };
      }
      if (wasClosed) {
        const createdOn = before.created_at ? new Date(before.created_at).toISOString() : null;
        if (!soldAt) return { ok: false, error: t('errors.transactionDateRequired') };
        if (!validClosingDate(soldAt, createdOn)) return { ok: false, error: t('admin.listingMarket.errors.badDate', { id: before.id }) };
        if (soldPrice != null && soldPrice <= 0) return { ok: false, error: t('errors.invalidFinalPrice') };
      }
    }
    // The quartier keeps a place name; directions join the reference (lib/quartierLandmark.js).
    const quartierIn = text(formData, 'quartier', 120);
    const referenceIn = text(formData, 'reference', 60);
    const place = quartierIn ? keepQuartierAPlace(quartierIn, referenceIn) : { quartier: quartierIn, reference: referenceIn };
    const patch = {
      title: text(formData, 'title', 150),
      description: text(formData, 'description', 4000),
      commune,
      quartier: place.quartier,
      reference: place.reference,
      parcelleSubtype: text(formData, 'parcelle_subtype', 60),
      purpose: purpose || undefined,
      currency: currency || undefined,
      pricePeriod: pricePeriod || null,
      categoryId,
      price,
      priceOriginal: decimal(formData, 'price_original'),
      beds: int(formData, 'beds'),
      bath: int(formData, 'bath'),
      area: areaValue === undefined ? undefined : areaValue == null ? '0' : String(areaValue),
      unitsCount: int(formData, 'units_count'),
      depositMonths: int(formData, 'deposit_months'),
      advanceMonths: int(formData, 'advance_months'),
      commissionMonths: int(formData, 'commission_months'),
      listingStatus: listingStatus || undefined,
      soldPrice: listingStatus === 'closed' ? soldPrice : null,
      soldAt: listingStatus === 'closed' ? soldAt : null,
      latitude: text(formData, 'latitude', 32),
      longitude: text(formData, 'longitude', 32),
    };
    // A number of months, never the amount ("9000" typed as the avance of a
    // 3 000 $ rent was shown to tenants as 9 000 mois, 2026-11-19).
    for (const [value, fieldKey] of [
      [patch.depositMonths, 'errors.fieldDepositMonths'],
      [patch.advanceMonths, 'errors.fieldAdvanceMonths'],
      [patch.commissionMonths, 'errors.fieldCommissionMonths'],
    ]) {
      if (value != null && (value < 0 || value > MAX_ENTRY_MONTHS)) {
        return { ok: false, error: t('errors.invalidCount', { field: t(fieldKey) }) };
      }
    }
    let updated;
    try {
      updated = await adminUpdateListing(propertyId, patch);
    } catch (err) {
      if (err instanceof PriceSyncError) return { ok: false, error: t('errors.priceSyncUnavailable') };
      throw err;
    }
    if (!updated) return { ok: false, error: t('errors.listingNotFound') };

    // The admin owns the coordinates here (the editor writes them): only a
    // listing left with none is looked up. Not awaited.
    void geocodeListing(propertyId);

    // Practical details (lib/listingDetails.js): the editor always sends the
    // whole fieldset, gated again on the category and purpose just saved.
    if (formData.get('details_touched') === '1') {
      try {
        const saved = await adminSetListingDetails(propertyId, listingDetailsFromForm(formData));
        if (saved === 'unavailable') console.warn(`[admin/listings] details for #${propertyId} not saved — columns missing`);
      } catch (err) {
        console.error(`[admin/listings] details for #${propertyId}: ${err.message}`);
      }
    }

    // Record which fields actually changed, with before/after for the ones an
    // audit is most often asked about (price, commune, status, sold figures).
    const tracked = { price: 'price', commune: 'commune', listingStatus: 'listing_status', soldPrice: 'sold_price', title: 'title' };
    const changes = {};
    for (const [key, column] of Object.entries(tracked)) {
      if (patch[key] === undefined || !before) continue;
      const was = before[column] == null ? null : String(before[column]);
      const now = patch[key] == null ? null : String(patch[key]);
      if (was !== now && !(was && now && Number(was) === Number(now))) changes[column] = { from: was, to: now };
    }
    await recordAudit(session, { action: 'listing.update', entityType: 'listing', entityId: propertyId, details: { changes } });

    revalidatePath('/admin/listings');
    revalidatePath(`/admin/listings/${propertyId}`);
    revalidatePath(`/listings/${propertyId}`);
    revalidatePath('/listings');
    return { ok: true };
  } catch (err) {
    console.error(`[admin/listings] update #${propertyId} failed: ${err.message}`);
    return { ok: false, error: err.message || 'La mise à jour a échoué.' };
  }
}

/** Suspend / restore — operational and reversible, distinct from a rejection. */
export async function adminSetListingVisibleAction(propertyId, visible) {
  const t = await getT();
  try {
    const session = await requireAdmin('listings.moderate');
    const ok = await adminSetListingVisible(propertyId, visible);
    if (!ok) return { ok: false, error: t('errors.listingNotFound') };
    await recordAudit(session, {
      action: visible ? 'listing.restore' : 'listing.suspend',
      entityType: 'listing',
      entityId: propertyId,
    });
    revalidatePath('/admin/listings');
    revalidatePath(`/admin/listings/${propertyId}`);
    revalidatePath('/listings');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message || "L'action a échoué." };
  }
}

const MARKET_BULK_LIMIT = 100;

/** lib/adminListings.js adminSetMarketStatus's refusal → the moderator's message. */
function marketRefusal(t, id, reason) {
  const key = {
    not_found: 'admin.listingMarket.errors.notFound',
    not_approved: 'admin.listingMarket.errors.notApproved',
    no_purpose: 'admin.listingMarket.errors.noPurpose',
    already_closed: 'admin.listingMarket.errors.alreadyClosed',
    already_off_market: 'admin.listingMarket.errors.alreadyOffMarket',
    already_on_market: 'admin.listingMarket.errors.alreadyOnMarket',
    bad_date: 'admin.listingMarket.errors.badDate',
    stale: 'admin.listingMarket.errors.stale',
  }[reason] || 'errors.actionFailed';
  return t(key, { id });
}

/** The audit verb: let and sold are told apart by the listing's purpose, as everywhere. */
const MARKET_AUDIT_ACTION = {
  let: 'listing.market.let',
  sold: 'listing.market.sold',
  off_market: 'listing.market.unavailable',
  on_market: 'listing.market.back_on_market',
};

function revalidateMarket(ids) {
  revalidatePath('/admin/listings');
  for (const id of ids.slice(0, 20)) {
    revalidatePath(`/admin/listings/${id}`);
    revalidatePath(`/listings/${id}`);
  }
  revalidatePath('/listings');
  revalidatePath('/admin/dashboard');
}

/**
 * Loué / Vendu / Plus disponible / Remettre sur le marché, for one listing or
 * a selection (lib/adminListings.js adminSetMarketStatus has the rules).
 * `listings.edit`, like the editor's own market-status override. Each listing
 * changed is one audit row carrying what it was before, so an undo that
 * clears a recorded close still leaves its date and price on file. Nobody is
 * messaged.
 *
 * @param {{ids: number[], action: 'closed'|'unavailable'|'back_on_market', soldAt?: string, soldPrice?: string}} input
 *   soldPrice is offered for a single listing only; a bulk close records none.
 * @returns {Promise<{ok: boolean, error?: string, done: {id: number, state: string}[], skipped: {id: number, reason: string}[]}>}
 */
export async function adminSetMarketStatusAction({ ids, action, soldAt = null, soldPrice = null } = {}) {
  const t = await getT();
  try {
    const session = await requireAdmin('listings.edit');
    const clean = [...new Set((Array.isArray(ids) ? ids : [ids]).map((id) => Number.parseInt(id, 10)).filter(Number.isFinite))];
    if (!clean.length) return { ok: false, error: t('errors.listingNotFound'), done: [], skipped: [] };
    if (clean.length > MARKET_BULK_LIMIT) {
      return { ok: false, error: t('admin.listingMarket.errors.tooMany', { max: MARKET_BULK_LIMIT }), done: [], skipped: [] };
    }
    const single = clean.length === 1;
    const done = [];
    const skipped = [];
    for (const id of clean) {
      const result = await adminSetMarketStatus(id, { action, soldAt, soldPrice: single ? soldPrice : null });
      if (!result.ok) {
        if (result.reason === 'bad_action') return { ok: false, error: t('errors.actionFailed'), done, skipped };
        skipped.push({ id, reason: marketRefusal(t, id, result.reason) });
        continue;
      }
      done.push({ id, state: result.state });
      await recordAudit(session, {
        action: MARKET_AUDIT_ACTION[result.state],
        entityType: 'listing',
        entityId: id,
        details: {
          before: result.before,
          ...(action === 'closed' ? { sold_at: soldAt, sold_price_given: single && soldPrice != null && String(soldPrice).trim() !== '' } : {}),
          ...(clean.length > 1 ? { bulk: clean.length } : {}),
        },
      });
    }
    if (done.length) revalidateMarket(done.map((row) => row.id));
    return { ok: true, done, skipped };
  } catch (err) {
    console.error(`[admin/listings] market status ${action} failed: ${err.message}`);
    return { ok: false, error: err.message || t('errors.actionFailed'), done: [], skipped: [] };
  }
}

/**
 * Reorder, re-cover or remove a listing's photos. Only URLs ALREADY on this
 * listing are accepted — an admin session must not be a way to attach an
 * arbitrary image to someone's listing. Uploading new photos stays with the
 * agent's own editor, which owns the Storage pipeline.
 */
export async function adminSetListingGalleryAction(propertyId, urls) {
  const t = await getT();
  try {
    const session = await requireAdmin('listings.edit');
    const listing = await getListingForAdmin(propertyId);
    if (!listing) return { ok: false, error: t('errors.listingNotFound') };

    const current = new Set([listing.featured_image, ...(listing.gallery || [])].filter(Boolean));
    const next = [...new Set((urls || []).map(String))];
    const foreign = next.filter((url) => !current.has(url));
    if (foreign.length) return { ok: false, error: t('admin.photos.foreignUrl') };

    await setListingGallery(listing.id, next);
    await recordAudit(session, {
      action: 'listing.gallery',
      entityType: 'listing',
      entityId: propertyId,
      details: { before: (listing.gallery || []).length, after: next.length, coverChanged: next[0] !== listing.featured_image },
    });
    revalidatePath(`/admin/listings/${propertyId}`);
    revalidatePath(`/listings/${propertyId}`);
    revalidatePath('/admin/listings');
    return { ok: true, message: t('admin.photos.saved') };
  } catch (err) {
    return { ok: false, error: err.message || t('errors.actionFailed') };
  }
}
