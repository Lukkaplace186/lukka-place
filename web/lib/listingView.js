import { usablePrice } from '@/lib/format';
import { PARCELLE_SUBTYPES, AMENITY_KEYWORDS } from './constants';
import { abbreviationVariants } from './textVariants';
import { placeLabel } from './placeLabel';
import { cityOfListing } from './cities';
import { commercialSpecsOf, isCommercial } from './commercialSpaces';

/**
 * Derived view values shared by the three listing card designs.
 *
 * The cards stay separate components on purpose (see web/CLAUDE.md — they're
 * tuned for different contexts), but they were each re-deriving the same
 * things from the same raw DB row: which images to show, how to phrase the
 * spec line. Recency is one of them again (2026-10-18, "Nouveau" and
 * "Prix en baisse" on cards, on product direction): the SQL decides both
 * (`is_fresh`, `price_drop_from` in lib/listings.js, on the database clock)
 * and `cardPromoBadge` below only reads them — the old `isNewListing`
 * computed it with the browser's clock in three files.
 *
 * Everything here reads real columns only. Nothing is inferred or invented.
 */

const PARCELLE_SUBTYPE_LABEL_KEYS = Object.fromEntries(
  PARCELLE_SUBTYPES.map(({ value, labelKey }) => [value, labelKey]),
);

/*
 * One formatter per locale, built once and cached. `Intl.DateTimeFormat` is
 * expensive enough to construct that doing it per card in a feed is
 * measurable, which is why the original was a module-level constant — this
 * keeps that property while letting the month name follow the language
 * ("18 avril 2026" vs "18 April 2026"). `en-GB`, not `en-US`: this is a
 * day-month-year market, and an American visitor is not the audience.
 */
/*
 * Every listing date is a Kinshasa calendar date, pinned with `timeZone`.
 *
 * Without it the SERVER (UTC on the VPS) and the visitor's PHONE each used
 * their own zone, so a listing published between 23:00 and 24:00 UTC read
 * "10 septembre" in the HTML and "11 septembre" once hydrated. React treats
 * that as a hydration mismatch (#418, seen on every production page on
 * 2026-09-15) and discards the server HTML to re-render the whole page on the
 * phone — the single most expensive thing a budget Android can be asked to do
 * on load. A fixed zone makes both sides print the same string, and it is
 * also the right answer: the listing was published on a Kinshasa day.
 */
export const LISTING_TIME_ZONE = 'Africa/Kinshasa';

/**
 * A reduction this large is far more often a corrected typo ("15000" fixed to
 * "1500") than a landlord cutting the rent by half; flagging it would tell
 * visitors about a bargain that never existed. Below 1 % is noise.
 */
const PRICE_DROP_MIN_PERCENT = 1;
const PRICE_DROP_MAX_PERCENT = 50;

/**
 * The one promotional badge a card shows, or null: a real recent price
 * reduction wins over "Nouveau" (it is the rarer, more useful fact), and a
 * listing under offer or let/sold shows neither — its status stamp says more.
 *
 * @returns {{kind: 'priceDrop', percent: number} | {kind: 'fresh'} | null}
 */
export function cardPromoBadge(listing) {
  if (!listing) return null;
  const status = listing.listing_status;
  if (status === 'under_offer' || status === 'closed') return null;

  const from = Number(listing.price_drop_from);
  const now = Number(listing.price);
  if (Number.isFinite(from) && Number.isFinite(now) && from > 0 && now > 0 && now < from) {
    const percent = Math.round(((from - now) / from) * 100);
    if (percent >= PRICE_DROP_MIN_PERCENT && percent <= PRICE_DROP_MAX_PERCENT) {
      return { kind: 'priceDrop', percent };
    }
  }
  return listing.is_fresh === true ? { kind: 'fresh' } : null;
}

/**
 * "Nouveau" only where it stands out (2026-12-03, owner): with ~60 listings a
 * day it was on almost every card, so it said nothing. When more than a third
 * of a list (3 cards or more) is new, that list shows no "Nouveau" at all — a
 * newest-first rail like "Ajoutés récemment" never does, its title already
 * says it. `is_fresh` itself is unchanged (the database decides it); a price
 * cut still shows. Pure, run on the server with the rows, so the server and
 * the phone render the same badges.
 */
export const FRESH_STANDS_OUT_SHARE = 1 / 3;

export function quietCommonFreshness(rows) {
  const list = rows || [];
  if (list.length < 3) return list;
  const fresh = list.filter((row) => row?.is_fresh === true).length;
  if (fresh / list.length <= FRESH_STANDS_OUT_SHARE) return list;
  return list.map((row) => (row?.is_fresh === true ? { ...row, is_fresh: false, fresh_quieted: true } : row));
}

const DATE_FORMATTERS = {
  fr: new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: LISTING_TIME_ZONE }),
  en: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: LISTING_TIME_ZONE }),
};

// YYYY-MM-DD of an instant, on the Kinshasa calendar (en-CA formats that way).
const DAY_KEY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: LISTING_TIME_ZONE,
});

function kinshasaDayNumber(date) {
  return Date.parse(`${DAY_KEY_FORMATTER.format(date)}T00:00:00Z`) / 86400000;
}

function dateFormatter(locale) {
  return DATE_FORMATTERS[locale] || DATE_FORMATTERS.fr;
}

/**
 * Whether an image value from the database can actually be rendered.
 *
 * `next/image` throws at render time — a full page crash, not a broken image
 * icon, and SafeImage's onError never gets a chance to catch it — for any src
 * that is neither an absolute URL nor root-relative. Older Laravel-era rows
 * store a bare filename (`default.jpg`) rather than a URL, and there is no
 * verified base path anywhere in this codebase to join it to. Guessing one
 * would fabricate a URL that probably 404s, so a bare filename is treated as
 * "no image" and the real placeholder is shown instead.
 *
 * This is what made property #152 crash the moderation page the moment it
 * became visible there.
 */
export function usableImageSrc(src) {
  if (!src || typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  return trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed);
}

/** featured_image first, then the rest of the gallery, de-duplicated. */
export function listingImages(listing) {
  const gallery = (listing.gallery || []).filter(usableImageSrc);
  const featured = usableImageSrc(listing.featured_image) ? listing.featured_image : null;
  return featured ? [featured, ...gallery.filter((src) => src !== featured)] : gallery;
}

/** `locale` is optional and falls back to French, this app's default. */
export function formatAddedOn(createdAt, locale) {
  if (!createdAt) return null;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;
  return dateFormatter(locale).format(date);
}


/**
 * The card's freshness line — Rightmove's own green "Added today" / "Added
 * on 18/04/2026", against this app's one real recency column, `created_at`.
 *
 * Deliberately "Publiée", not "Vérifiée". Every live listing genuinely has
 * passed the Laravel admin's human moderation gate (approve_status = 1 —
 * see CLAUDE.md), so the claim itself would be true, but there is no
 * verification *timestamp* anywhere in the schema: `created_at` is when the
 * row was published, and dating a verification event from it would be
 * inventing a fact the database doesn't hold. The word changes; the green
 * treatment and the recency signal the design asked for do not.
 *
 * "aujourd'hui"/"hier" are computed against real Kinshasa calendar days (not a
 * 24h/48h window off the raw timestamp, and not the server's or the phone's
 * own zone — see LISTING_TIME_ZONE), so a listing published at 23:00
 * yesterday reads "hier" this morning rather than "aujourd'hui".
 */
export function formatFreshness(createdAt, t) {
  if (!createdAt) return null;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return null;

  const days = Math.round(kinshasaDayNumber(new Date()) - kinshasaDayNumber(date));

  // No translator supplied: keep the original French wording rather than
  // degrading to a bare date. This is the app's default language, so a call
  // site that hasn't been passed a `t` still renders correct copy instead of
  // losing the "Publiée" framing entirely — which is also what
  // tests/unit/listing-view-amenities.test.js pins.
  if (!t) {
    if (days <= 0) return "Publiée aujourd'hui";
    if (days === 1) return 'Publiée hier';
    return `Publiée le ${dateFormatter().format(date)}`;
  }

  if (days <= 0) return t('listings.freshness.today');
  if (days === 1) return t('listings.freshness.yesterday');
  return t('listings.freshness.on', { date: dateFormatter(t.locale).format(date) });
}

function validDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * When the listing's own agent last touched it, for "Mise à jour le …" on the
 * listing page (owner request 2026-12-11): the later of
 * `last_agent_updated_at` (a change to what the customer reads — price,
 * terms, description, photos; lib/agentEdits.js) and
 * `availability_confirmed_at` ("Toujours disponible", which says the listing
 * is still current even when nothing changed).
 *
 * Null when neither exists, and when it falls on the publication's own
 * Kinshasa day ("Publiée aujourd'hui · Mise à jour aujourd'hui" says
 * nothing). Never `updated_at`: moderation, geocoding and backfills move it.
 */
export function listingUpdatedAt(listing, published = listing?.created_at) {
  const stamps = [listing?.last_agent_updated_at, listing?.availability_confirmed_at]
    .map(validDate)
    .filter(Boolean);
  if (!stamps.length) return null;
  const latest = new Date(Math.max(...stamps.map((d) => d.getTime())));
  const publishedAt = validDate(published);
  if (publishedAt && kinshasaDayNumber(latest) <= kinshasaDayNumber(publishedAt)) return null;
  return latest;
}

/** "Mise à jour aujourd'hui" / "hier" / "le 11 décembre 2026", Kinshasa days. */
export function formatUpdated(date, t) {
  const when = validDate(date);
  if (!when || !t) return null;
  const days = Math.round(kinshasaDayNumber(new Date()) - kinshasaDayNumber(when));
  if (days <= 0) return t('listings.updated.today');
  if (days === 1) return t('listings.updated.yesterday');
  return t('listings.updated.on', { date: dateFormatter(t.locale).format(when) });
}


/**
 * `area` is a TEXT column and carries '0' rather than NULL when unknown, so
 * a naive render produces "0 m²" on a listing whose surface nobody recorded.
 */
export function hasArea(area) {
  return Number(area) > 0;
}

/**
 * A surface as stored: up to two decimals ("12.5", "250.75"), never a long
 * float tail. null for blank, NaN for something that is not a positive number
 * (the caller reports it). The column is TEXT, so no schema change was needed
 * to accept decimals (2026-10-21) — only the forms rounded them away.
 */
export function normaliseArea(raw) {
  const text = String(raw ?? '').trim().replace(',', '.');
  if (!text) return null;
  const value = Number.parseFloat(text);
  if (!Number.isFinite(value) || value <= 0) return Number.NaN;
  return Math.round(value * 100) / 100;
}

/** "12,5", "250,75", "300" — French decimals, no trailing zeros. */
export function formatArea(area) {
  const value = Number(area);
  if (!(value > 0)) return '';
  return value.toLocaleString('fr-FR', { maximumFractionDigits: 2 }).replace(/[  ]/g, ' ');
}

/**
 * The three SEPARATE costs behind Kinshasa's "Garantie : 3 + 1 + 1" — the
 * refundable deposit, the rent paid in advance, and the agency commission, in
 * that order. They are stored apart on purpose: summing them overstates the
 * deposit, which is the exact bug the split fixed ("3 + 1 + 1" was read back
 * to agents as "Garantie : 5 mois"). So this returns the itemised parts and
 * lets the caller derive a total if it wants one; it never stores or leads
 * with the sum.
 *
 * NULL means "not stated", which is a different claim from 0 ("none
 * required"), so an absent advance or commission is left out of the notation
 * rather than printed as a zero or filled in from a "standard" figure. There
 * is no standard to fall back to here, and inventing one to fill a UI slot is
 * the thing this codebase refuses to do.
 *
 * The notation is positional, so it has to start at the deposit: with no
 * deposit stated there is nothing to render "3 + 1 + 1"-style and this returns
 * null. Only a contiguous run is emitted for the same reason — "3 + _ + 1" is
 * not a notation anyone writes, and a placeholder would state something the
 * listing does not.
 *
 * All three are `properties` columns, written by the engine's sync and by
 * both listing editors (admin and agent), each as its own field.
 */
export function entryTerms(listing) {
  const deposit = monthsValue(listing?.deposit_months);
  if (deposit === null) return null;

  const advance = monthsValue(listing?.advance_months);
  const commission = monthsValue(listing?.commission_months);

  const parts = [deposit];
  if (advance !== null) {
    parts.push(advance);
    if (commission !== null) parts.push(commission);
  }

  return {
    parts,
    // Derived here, never stored — and deliberately not the headline: a total
    // labelled "Garantie" is precisely the overstatement the split undid.
    total: parts.reduce((sum, part) => sum + part, 0),
    itemized: parts.length > 1,
  };
}

/**
 * No entry cost runs past a year (garantie, avance or commission). A larger
 * figure in a *_months column is a dollar amount typed into a months field
 * ("avance 9000" on a 3 000 $ rent, 2026-11-19), and showing it would tell a
 * tenant "9 000 mois". Same limit as the engine's services/openai.js.
 */
export const MAX_ENTRY_MONTHS = 12;

/** A month count that is really a number. '' and null both mean "not stated"; so does an impossible count. */
export function monthsValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const months = Number(value);
  return Number.isFinite(months) && months >= 0 && months <= MAX_ENTRY_MONTHS ? months : null;
}

/** The parcelle sub-type when there is one, otherwise the real category. */
/**
 * `t` is optional and the fallback is deliberate: `category_name` is a real
 * value out of property_category_contents, not UI copy, so a caller with no
 * translator still gets a correct label for every listing that has one. Only
 * the parcelle sub-type is dictionary-backed, and only that branch needs `t`.
 */
export function typeLabel(listing, t) {
  const subtypeKey = PARCELLE_SUBTYPE_LABEL_KEYS[listing.parcelle_subtype];
  if (subtypeKey && t) return t(subtypeKey);
  return listing.category_name || null;
}

/**
 * Spec items as structured pairs rather than a pre-joined string, so each
 * card can choose its own separator (hairline dividers, icons, or pipes).
 */
export function specItems(listing, t) {
  // `t` optional: a caller with no translator gets the dictionary keys' own
  // French via the label fallback below rather than an exception.
  const label = (key, fallback) => (t ? t(`listings.specs.${key}`) : fallback);
  const items = [];
  // > 0, like bath: a 0 printed '0 ch' on a listing that never stated rooms.
  if (Number(listing.beds) > 0) items.push({ key: 'beds', value: listing.beds, label: label('beds', 'ch') });
  // Same gotcha hasArea() exists for: bath can carry '' rather than a real
  // NULL, and '' != null is true, so a naive check rendered a bare "sdb"
  // with no number on any listing whose bathroom count was never recorded
  // — confirmed live on the homepage's "Derniers biens publiés" cards.
  if (Number(listing.bath) > 0) items.push({ key: 'bath', value: listing.bath, label: label('bath', 'sdb') });
  if (hasArea(listing.area)) items.push({ key: 'area', value: formatArea(listing.area), label: label('area', 'm²') });
  if (Number(listing.units_count) > 0) {
    items.push({ key: 'units', value: listing.units_count, label: label('units', 'portes') });
  }
  // An office's room count is what its card leads with after the surface.
  const officeCount = commercialSpecsOf(listing).office_count;
  if (isCommercial(listing) && officeCount > 0) {
    items.push({ key: 'offices', value: officeCount, label: label('offices', 'bureaux') });
  }
  return items;
}

/** "Quartier, Commune", falling back to the free-text address. */
export function locationLine(listing) {
  return placeLabel(listing) || listing.address || null;
}

/**
 * "{quartier}, {commune}" for the feed cards' compact location row —
 * quartier-first, comma-separated: the neighbourhood is the more useful,
 * hyper-local signal for someone navigating Kinshasa, and commune (a
 * broader administrative division) is the secondary confirmation, not the
 * headline. Falls back to the free-text address when both are absent, same
 * as locationLine() — real, not optional:
 * `quartier` (dedicated column) and `commune` (amenity tag) were both
 * added 2026-08-15 (see services/postgres.js's buildPropertyValues doc
 * comment, engine repo) and were never backfilled onto listings synced
 * before that, so a meaningful share of real, currently-live listings have
 * both null while still carrying a real address string. Without this
 * fallback those cards would show no location line at all — confirmed
 * directly against the live site, not a hypothetical. Renders whichever
 * half is present when both structured fields exist; the separator only
 * appears when both do, so there's never a dangling ", " or trailing comma.
 *
 * The address fallback gets the same comma treatment (it's already stored
 * comma-separated) plus one real cleanup: the engine always appends a
 * literal ", Kinshasa" when building this address (buildAddress(),
 * services/postgres.js), so a listing whose commune genuinely IS
 * "Kinshasa" ends up with a doubled "..., Kinshasa, Kinshasa" — confirmed
 * directly against a real live listing, not a hypothetical. Collapsed to
 * one "Kinshasa" rather than shown verbatim. It's also naturally
 * quartier-first already, since that's the order buildAddress() writes it
 * in — the structured branch above matches that ordering on purpose rather
 * than disagreeing with its own fallback.
 *
 * The structured branch also ends in the listing's city, matching the
 * fallback's own trailing city — Kinshasa, or since 2026-10-20 the city the
 * listing is in (cityOfListing), never Kinshasa appended to a Lubumbashi
 * house. Same dedup guard as the fallback: a commune named like its city
 * ("Kinshasa", "Lubumbashi") does not get a second one appended.
 */
export function feedLocationLine(listing) {
  const place = placeLabel(listing);
  if (place) {
    // The listing's own city closes the line (2026-10-21): "Golf Malela,
    // Lubumbashi" was printed "Golf Malela, Lubumbashi, Kinshasa". placeLabel
    // already ends with the city outside Kinshasa; it is added only when the
    // line does not end with it yet (Kinshasa, or a city with no commune).
    const city = cityOfListing(listing);
    const last = place.split(',').pop().trim().toLowerCase();
    return last === city.toLowerCase() ? place : `${place}, ${city}`;
  }
  if (!listing.address) return null;
  const deduped = listing.address.replace(/,\s*Kinshasa\s*,\s*Kinshasa$/i, ', Kinshasa');
  return deduped.split(',').map((s) => s.trim()).filter(Boolean).join(', ');
}

/**
 * Description snippet for a result card. The DB guarantees a non-null
 * description of at least 15 characters, so there is no empty case to
 * design around — but collapse whitespace, since these are transcribed from
 * WhatsApp messages and carry hard line breaks.
 */
export function descriptionSnippet(description, maxLength = 180) {
  if (!description) return null;
  const flat = description.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  if (flat.length <= maxLength) return flat;
  return flat.slice(0, maxLength).replace(/\s+\S*$/, '') + '…';
}

/**
 * Real match context for a listing card: finds the first place the current
 * free-text search term (or one of its known real spelling variants — see
 * lib/textVariants.js's abbreviationVariants, the exact same set the
 * server-side ILIKE fallback in lib/listings.js already searched with)
 * actually appears in *this listing's own* description, and returns the
 * real surrounding text with the match isolated so a card can highlight it.
 *
 * Returns null — render nothing — when this listing's description doesn't
 * actually contain the term. A listing can satisfy the page's overall
 * search via title/address/quartier/reference/commune instead of its
 * description (see lib/listings.js's free-text fallback, which checks all
 * of those); this must never imply a description match that isn't real.
 *
 * @param {string} description
 * @param {string} searchTerm
 * @param {number} [contextChars=40]
 * @returns {{before: string, match: string, after: string}|null}
 */
export function matchSnippet(description, searchTerm, contextChars = 40) {
  const term = typeof searchTerm === 'string' ? searchTerm.trim() : '';
  if (!description || !term) return null;

  const flat = description.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const lower = flat.toLowerCase();

  let matchIndex = -1;
  let matchLength = 0;
  for (const candidate of abbreviationVariants(term)) {
    const idx = lower.indexOf(candidate.toLowerCase());
    if (idx !== -1) {
      matchIndex = idx;
      matchLength = candidate.length;
      break;
    }
  }
  if (matchIndex === -1) return null;

  const start = Math.max(0, matchIndex - contextChars);
  const end = Math.min(flat.length, matchIndex + matchLength + contextChars);

  return {
    before: (start > 0 ? '…' : '') + flat.slice(start, matchIndex),
    match: flat.slice(matchIndex, matchIndex + matchLength),
    after: flat.slice(matchIndex + matchLength, end) + (end < flat.length ? '…' : ''),
  };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Real amenity feature pills for a listing card — reuses AMENITY_KEYWORDS
 * (lib/constants.js), the exact same word-boundary keyword list the
 * "Plus de filtres" checkboxes already filter with server-side
 * (lib/listings.js's buildFilters). No structured amenity column exists on
 * `properties` (see web/CLAUDE.md's "No fabricated data" section), so this
 * is a real match against the listing's own title/description text, not an
 * invented flag — the same honesty posture the filter already uses, just
 * surfaced as a badge. A listing that has a feature but never mentioned it
 * in the text is a real false negative, same tradeoff the filter accepts.
 *
 * Capped at `max` (default 2) — a card has room for a few pills, not the
 * full eight-key list.
 *
 * Returns `{ key, matched }` pairs: `key` is the AMENITY_KEYWORDS key (what
 * the filter uses), `matched` is the specific keyword actually found in this
 * listing's own text (what an honest label uses). See the inline note.
 */
export function matchedAmenities(listing, max = 2) {
  const text = `${listing.title || ''} ${listing.description || ''}`;
  if (!text.trim()) return [];

  const matches = [];
  for (const key of Object.keys(AMENITY_KEYWORDS)) {
    // Which keyword actually hit, not merely whether one did. Several keys
    // cover genuinely different real-world features under one filter: the
    // `borehole` key matches both "forage" (a drilled borehole) and
    // "citerne" (a water tank). Those are not the same thing, and a listing
    // whose text only ever said "forage" must not be badged "Citerne".
    // `find` rather than `some`, so the caller can label the specific claim
    // the listing itself actually made.
    const matched = AMENITY_KEYWORDS[key].find((keyword) => (
      new RegExp(`\\b${escapeRegex(keyword)}`, 'i').test(text)
    ));
    if (matched) matches.push({ key, matched });
    if (matches.length >= max) break;
  }
  return matches;
}

/**
 * Keys only — the shape every existing caller already expects. A thin
 * wrapper over `matchedAmenities` rather than a second scan, so the two can
 * never disagree about what a listing matched.
 */
export function matchedAmenityKeys(listing, max = 2) {
  return matchedAmenities(listing, max).map(({ key }) => key);
}

/**
 * The entry costs itemised: how many months each poste is, what that is in
 * money, and — the point of this — WHO receives it.
 *
 * "3 + 1 + 1" tells an agent everything and a tenant almost nothing. A person
 * about to hand over five months of rent needs to know that three of them are
 * rent they will live through, one is a deposit that comes back, and one is
 * the agency's fee that does not.
 *
 * Ordered to match the notation shown elsewhere on the page (garantie,
 * avance, commission) so position and number agree wherever a reader looks.
 *
 * Amounts are computed here and never stored: a stored total drifts from its
 * parts, which is exactly the bug the three-way split undid. They are omitted
 * entirely unless the listing has a real MONTHLY rent — a sale has no entry
 * costs, and multiplying a sale price by five months would be nonsense.
 *
 * @returns {null|{lines: Array, totalMonths: number, totalAmount: number|null,
 *   currency: string|null, hasAmounts: boolean}}
 */
/**
 * The move-in cost in one line, for the top of the listing page and the app
 * card (2026-12-03, owner: "2 250 $ à l'entrée · 4 + 1" is what a Kinshasa
 * renter decides on, and it sat inside the Coûts tab).
 *
 *  - kind 'total': the listing itemises its postes ("4 + 1", "3 + 1 + 1"):
 *    their sum, in dollars when the rent is monthly, else in months;
 *  - kind 'deposit': only a guarantee is stated — said as a guarantee, never
 *    as a total (the rest is not stated, so nothing is added);
 *  - null: a sale, or nothing stated.
 *
 * Same figures as entryCostBreakdown(); nothing is ever filled in.
 * @returns {{kind: 'total'|'deposit', amount: number|null, months: number, parts: number[]}|null}
 */
export function entrySummary(listing) {
  if (listing?.purpose && listing.purpose !== 'rent') return null;
  const breakdown = entryCostBreakdown(listing);
  if (breakdown) {
    return {
      kind: 'total',
      amount: breakdown.totalAmount,
      months: breakdown.totalMonths,
      parts: breakdown.lines.map((line) => line.months),
    };
  }
  const deposit = monthsValue(listing?.deposit_months);
  if (deposit === null || deposit <= 0) return null;
  const monthly = listing?.price_period === 'mois' ? usablePrice(listing?.price) : null;
  return { kind: 'deposit', amount: monthly === null ? null : deposit * monthly, months: deposit, parts: [deposit] };
}

export function entryCostBreakdown(listing) {
  const terms = entryTerms(listing);
  if (!terms || !terms.itemized) return null;

  const monthly = listing?.price_period === 'mois' ? usablePrice(listing?.price) : null;
  const currency = listing?.currency || 'USD';

  const spec = [
    {
      key: 'deposit',
      months: monthsValue(listing?.deposit_months),
      recipient: 'bailleur',
      refundable: true,
    },
    {
      key: 'advance',
      months: monthsValue(listing?.advance_months),
      recipient: 'bailleur',
      refundable: false,
    },
    {
      key: 'commission',
      months: monthsValue(listing?.commission_months),
      recipient: 'agent',
      refundable: false,
    },
  ];

  const lines = spec
    .filter((line) => line.months !== null)
    .map((line) => ({
      ...line,
      amount: monthly === null ? null : line.months * monthly,
    }));

  const totalMonths = lines.reduce((sum, line) => sum + line.months, 0);

  return {
    lines,
    totalMonths,
    totalAmount: monthly === null ? null : totalMonths * monthly,
    currency,
    hasAmounts: monthly !== null,
  };
}
