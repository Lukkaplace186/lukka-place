'use client';

import { useState } from 'react';
import { formatDistance } from '@/lib/landmarks';
import Link from '@/components/LocaleLink';
import { Camera, CalendarCheck } from 'lucide-react';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { listingPath } from '@/lib/listingSlug';
import CardImageCarousel from './CardImageCarousel';
import FavoriteButton from './FavoriteButton';
import WhatsAppCTA from './WhatsAppCTA';
import CallCTA from './CallCTA';
import AgencyLogo from './AgencyLogo';
import AgentVerificationBadge from './AgentVerificationBadge';
import { displayableAgencyName } from '@/lib/agentIdentity';
import Price from './Price';
import SpecItem, { SpecCell } from './SpecItem';
import { useT } from '@/lib/i18n/client';
import { CardBadges, AmenityTag } from './ListingBadges';
import SavedSearchMatchBadge from './SavedSearchMatchBadge';
import {
  listingImages, formatFreshness, specItems, typeLabel, feedLocationLine, matchedAmenities,
} from '@/lib/listingView';
import { cn } from '@/lib/utils';
import { useSaveData } from '@/lib/useSaveData';
import { warmListingPhotos } from '@/lib/warmListingPhotos';

/**
 * The listing card, on a Rightmove-style four-zone hierarchy.
 *
 *   1. PHOTO      — CardImageCarousel (swipeable, hover arrows, dots) under
 *                   the image scrim: real status badge (LOUÉ / VENDU, SOUS
 *                   COMPROMIS) top-left, favourite heart top-right, "1/13"
 *                   glass capsule bottom-right.
 *   2. PRICE      — the USD headline with the converted-FC figure inline
 *                   beside it as a chalk pill, both resolved by <Price>.
 *   3. DATA       — location title; type + bed/bath/area specs on one line
 *                   with the agency badge floated right; the feature-chip
 *                   row; then the green freshness line and the reference.
 *   4. ACTION BAR — a hairline-divided footer strip: Appeler + WhatsApp.
 *
 * **The description paragraph is gone, and the feature chips are why that
 * is a compression rather than a loss.** The paragraph was a reserved
 * two-line block (`line-clamp-2 min-h-[2.75rem]`) costing ~44px on every
 * card whether or not the listing had anything worth reading there — and
 * the genuinely decisive facts buried inside it (climatisation, groupe
 * électrogène, forage/citerne) are exactly what zone 3's chip row now
 * states directly. Those chips are not decoration: in Kinshasa, power and
 * water are frequently the deciding factor, and burying them mid-paragraph
 * made them invisible in a feed. `descriptionSnippet` (lib/listingView.js)
 * now has no caller; the helper is left in place rather than deleted, same
 * as the other real-but-unimported modules this app keeps around.
 *
 * An earlier pass of this refactor dropped the chip row entirely, on the
 * reasoning that zone 4's ~46px of action bar had made the card taller than
 * the 451px it replaced on precisely the listings that matched an amenity
 * (421px without chips, 462px with). That was the wrong trade and was
 * corrected: the chips are the highest-value content on the card, and the
 * height is bought back elsewhere instead — the converted-currency figure
 * went back inline rather than stacked (~16px). The chip row is one row
 * shown only when the listing matches an amenity (2026-10-06): the entry
 * terms and "À louer" chips that used to fill its free slots were removed on
 * product direction — the card read as cluttered with them.
 *
 * Contact CTAs are on the card, reversing an earlier note here that
 * deferred all contact to the listing page's EnquiryCard / MobileListingBar.
 *
 * **Weight is deliberately flat.** Everything is 500 except the price at
 * 600, and every text element is the same `--ink` (#0b1120). Hierarchy is
 * carried by size alone — 24px price, 16px location, 14px values, 10px
 * uppercase labels.
 *
 * That reverses two earlier passes which pushed this card to 800 across the
 * board on an explicit "Rightmove-chunky" brief. Rendered at real card
 * width it read as too strong, and the instruction that replaced it was to
 * match a calm regular-weight reference. Sizes were kept; only weight and
 * colour moved. Worth knowing before "restoring" any bold here: it has been
 * round-tripped once already.
 *
 * Row heights need none of the old `min-h-*` reservations to stay uniform:
 * the grid stretches each card (`h-full` on the Link) and `mt-auto` on the
 * action bar consumes whatever slack is left, so the bar lands at the same
 * y on every card in a row. Those reservations were belt-and-braces on top
 * of that mechanism, never the mechanism itself. Every row is now present
 * on every card at a fixed height (one chip row, one date/reference line),
 * so the slack mt-auto absorbs is a few pixels, not a blank band.
 *
 * Card chrome (border-line plus a real resting shadow that lifts on hover,
 * rounded-t-lg over rounded-b-card) is unchanged.
 */
export default function PropertyCard({
  listing,
  layout = 'vertical',
  isHovered = false,
  onHoverStart,
  onHoverEnd,
  className = '',
  sizes,
  priority = false,
  fetchPriority,
}) {
  const {
    id, title, price, purpose, reference, created_at: createdAt,
    price_period: pricePeriod, agency_name: agencyName, agency_logo_url: agencyLogoUrl,
  } = listing;

  const t = useT();
  const horizontal = layout === 'horizontal';
  const images = listingImages(listing);
  const lightData = useSaveData();
  const [activeIndex, setActiveIndex] = useState(0);
  const specs = specItems(listing, t);
  const type = typeLabel(listing, t);
  const where = feedLocationLine(listing);
  const freshness = formatFreshness(createdAt, t);
  // "Confirmée le 9 nov." — the agent's own last "still available", decided
  // and formatted on the server (lib/listings.js availabilityBadge: a real
  // stamp ≤ 30 days old, active listing only). Null for everything else.
  const confirmedDate = listing.availability_badge?.[t.locale] || listing.availability_badge?.fr || null;
  const amenities = matchedAmenities(listing, 3);
  // Only when this listing genuinely has an agency attached. AgencyLogo's own
  // no-agent fallback is the Lukka Place wordmark, which is honest on a
  // detail page but wrong in a feed — an unconditional slot would stamp the
  // same platform mark on every card that simply has no agency yet, which
  // reads as an attribution rather than as an absence.
  //
  // That absence is real and partial, not universal: measured live against
  // /listings, 8 of 12 rows return a genuine `agency_logo_url` (real files
  // under Supabase storage's `avatars/agents/…`, loading at their natural
  // size) and 4 return null. Several doc comments in this codebase — this
  // file's predecessor, AgencyLogo.js, WhatsAppCTA.js — still assert that
  // `agent_id` is NULL on *every* row; that was true when written and is
  // now stale. Do not re-derive behaviour from those notes without checking.
  // `displayableAgencyName` and not a bare truthiness check: `agency_name`
  // used to resolve to `agents.username`, which is the agent's own phone
  // digits on almost every real account, so this gate was opening the slot
  // for a card that had no name to show — only a phone number. That is fixed
  // in SQL now (lib/listings.js's AGENCY_NAME_EXPR), and the gate agrees with
  // AgencyLogo's own guard so the two can't diverge.
  const hasAgency = Boolean(displayableAgencyName(agencyName) || agencyLogoUrl);

  return (
    // Own `@container` so the horizontal layout's breakpoints resolve against
    // this card's own rendered width, not a caller's grid — the card is
    // dropped into panes of very different widths (/favoris full bleed, the
    // /listings results column beside a 400px map) and must self-correct.
    // h-full: in a rail (RecentlyViewed, SavedListingsRail, the featured
    // carousel) the cards' wrappers stretch to the tallest card, and without
    // it a shorter card ended early and left a blank band under itself —
    // read as dead space between homepage sections (2026-10-06). Ignored
    // where the parent has no definite height.
    <div className={cn('@container h-full', horizontal && 'w-full')}>
    <Link
      href={listingPath(listing)}
      // Speed pass (2026-11-06): in view, only the loading skeleton is
      // prefetched (the page is dynamic); a hover or a finger landing on the
      // card fetches the whole page, so a tap usually finds it ready. Off on
      // Data Saver / 2G, where a scroll would pay for pages never opened.
      unstable_dynamicOnHover={!lightData}
      // Mouse only, for the same iOS reason as CardImageCarousel's
      // handlePointerEnter: a tap's compatibility mouseenter would re-render
      // this card (the hover ring) mid-tap, and Safari drops the click.
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return;
        onHoverStart?.();
        warmListingPhotos(images);
      }}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') onHoverEnd?.(); }}
      className={cn(
        'group flex h-full overflow-hidden rounded-t-lg rounded-b-card border border-line bg-surface shadow-[0_8px_20px_-8px_rgba(16,26,46,0.18),0_2px_6px_-2px_rgba(16,26,46,0.08)] transition-all duration-200 hover:-translate-y-1 hover:shadow-[0_18px_34px_-12px_rgba(16,26,46,0.28),0_6px_16px_-6px_rgba(16,26,46,0.14)]',
        // Horizontal only once there's room for a 300px image beside the
        // body — below that it stacks, or the text column collapses to
        // nothing in a narrow results pane.
        horizontal ? 'flex-col @[34rem]:flex-row' : 'flex-col',
        // Press feedback for the card as a whole, but not while the press is
        // on one of its own buttons (heart, Appeler, WhatsApp, photo arrows)
        // — those carry their own .u-press, and the card shrinking under a
        // tapped button reads as the wrong thing responding. `scale` is its
        // own property in Tailwind v4, so it composes with the hover lift's
        // `translate` instead of replacing it.
        // Nor while it is on the photo strip: shrinking the scroller's own
        // ancestor as a finger lands is how iOS Safari loses the swipe
        // (CardImageCarousel's `data-card-photo`).
        '[&:active:not(:has(button:active)):not(:has([data-card-photo]:active))]:scale-[0.985]',
        // ListingsSplitView syncs card<->map-pin hover; a synced card gets
        // the same royal ring the map pin uses rather than a second,
        // competing hover treatment.
        isHovered && 'ring-1 ring-blue',
        className,
      )}
    >
      {/* ------------------------- Zone 1: photo ------------------------- */}
      <div
        className={cn(
          // aspect-[16/10] per the card spec, and a ratio rather than a fixed
          // pixel height so the same real proportions hold at every width
          // this renders at (homepage carousel item, /listings mobile row,
          // desktop grid column). It is 21px taller than the 16/9 this
          // carried before, at a 343px mobile card — a real cost, taken
          // because the ratio was specified explicitly; `aspect-[16/9]` is
          // the one-token revert if that trade stops being worth it.
          'relative shrink-0 overflow-hidden bg-canvas-deep aspect-[16/10]',
          horizontal
            // @[34rem]:aspect-auto cancels the ratio once the layout flips to
            // a real side-by-side row — the image's height there tracks the
            // flex row's content height, not a ratio off its own width.
            ? 'w-full @[34rem]:aspect-auto @[34rem]:h-auto @[34rem]:min-h-[13.75rem] @[34rem]:w-[300px]'
            : 'w-full',
        )}
      >
        {images.length > 0 ? (
          <CardImageCarousel
            images={images}
            alt={title}
            sizes={sizes || (horizontal ? '300px' : '(min-width: 1024px) 33vw, (min-width: 640px) 50vw, 100vw')}
            onIndexChange={setActiveIndex}
            priority={priority}
            fetchPriority={fetchPriority}
          />
        ) : null}

        {/* --scrim-image: a faint fade on the bottom edge only, for the
            carousel dots. The photo itself is left bright. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{ background: 'var(--scrim-image)' }}
        />

        {/* Status badge top-LEFT, favourite heart top-RIGHT, per the card
            spec's overlay assignment. Both moved back here: the previous
            pass had put the photo counter top-left, the status badge
            top-right and Save down in the action bar. The heart returning
            to the photo is also what frees the action bar to be two contact
            actions (Call + WhatsApp) rather than one action and a Save. */}
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex flex-wrap gap-1.5">
          <CardBadges listing={listing} />
        </div>

        <div className="absolute right-3 top-3 z-10">
          <FavoriteButton listingId={id} price={listing.price} commune={listing.commune} />
        </div>

        {/* Photo counter back to bottom-right, where it does not collide
            with the status badge that now owns the top-left corner. Still
            the glass capsule and never the gradient badge — the design is
            explicit that the two are never combined on one edge, and the
            scrim already darkens this edge enough to carry white text. */}
        {images.length > 1 ? (
          <span className="u-glass-royal u-tabular pointer-events-none absolute bottom-3 right-3 z-10 inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.75rem] font-bold shadow-sm">
            <Camera strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" aria-hidden="true" />
            {activeIndex + 1}/{images.length}
          </span>
        ) : null}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-1.5 p-4">
        {/* ------------------------- Zone 2: price ------------------------ */}
        <div
          className={
            // font-semibold (600). This was font-extrabold (800) — the
            // ceiling of what app/layout.js actually subsets (400-800; a 900
            // request would be synthesised into a smeared faux-bold, which
            // is why "black" was never really available here). 800 across
            // the card read as too strong once rendered, so the price keeps
            // the size that makes it the anchor and gives back the weight.
            // It is still the heaviest thing on the card, just not by much.
            //
            // text-2xl is the spec's size and is what this renders at
            // everywhere there is room for it. The `@[19rem]` step down to
            // text-xl is not a hedge: measured at a 320px viewport (a 288px
            // card), a longer rental price plus the inline converted-FC pill
            // — "1 500 $ / mois  ≈ 3,4 M FC / mois" — wraps onto a second
            // line at 24px, which pushes the whole card 30px taller and
            // breaks the price/location rhythm on exactly the cheapest
            // devices. A container query, not a viewport breakpoint, because
            // this card also renders in a ~400px results column beside the
            // map at full desktop width, where the viewport says nothing
            // useful about how much room the price actually has.
            'u-tabular -ml-2 text-xl font-semibold leading-tight tracking-normal text-ink @[19rem]:text-2xl'
          }
        >
          {/* <Price> already resolves both sides from the real, dated rate and
              marks whichever one is derived with "≈" — see Price.js. Back to
              one baseline with the converted figure as an inline chalk pill
              (`ml-2`), rather than the stacked two-line block of the previous
              pass: the spec's own price line is `400 $ / mois  ≈ 916k FC /
              mois`, and inline also buys back the ~16px that stacking cost.
              `inline-block` on the pill keeps it from being split across
              lines if it ever does wrap. The pill is muted (regular weight,
              ink-45 grey) so the USD figure is the only thing the eye
              lands on — the FC figure is a reference, not a second price. */}
          {/* `ml-2` on both figures against the row's `-ml-2`: the same gap
              between them, and when the FC pill drops to a second line it
              starts on the card's left edge instead of 8px inside it. */}
          <Price
            amount={price}
            purpose={purpose}
            pricePeriod={pricePeriod}
            className="ml-2"
            showSubtext
            subtextClassName="ml-2 inline-block rounded-md bg-canvas-alt px-2 py-0.5 align-middle text-[0.75rem] font-normal leading-normal tracking-normal text-ink-45"
          />
        </div>

        {/* "92 % correspond à votre recherche": signed-in customers with a
            saved search only, and only when the listing is inside it
            (lib/savedSearchMatch.js). Renders nothing for everyone else. */}
        <SavedSearchMatchBadge listing={listing} className="-mt-1 self-start" />

        {/* ---------------- Zone 3: location, specs, agency ---------------- */}
        {/* The card's title, in everything but name — this app has no separate
            street/town split to give Rightmove's two-line treatment, and the
            listing's own `title` column is the long sentence ("Appartement de
            2 chambres à louer à Kalamu…") this card exists to not print. So
            the location line carries the title weight: 16px/800 on full-ink,
            up from 14px/700. */}
        {(where || hasAgency) ? (
          <div className="flex items-center justify-between gap-3">
            {where ? (
              <div className="min-w-0">
                <p className="truncate text-base font-medium leading-snug tracking-normal text-ink">{where}</p>
                {/* "Près de UPN": measured from the listing's own stored
                    point only (lib/landmarks.js listingDistanceKm). */}
                {Number.isFinite(listing.near_distance_km) && listing.near_label ? (
                  <p className="truncate text-[0.8125rem] font-semibold text-blue-deep">
                    {t('listings.results.distanceFrom', { distance: formatDistance(listing.near_distance_km), place: listing.near_label })}
                  </p>
                ) : null}
              </div>
            ) : <span />}
            {/* The agency badge sits on the title row, not on the spec rail
                below it. Measured at 375px: sharing the rail's row cost it
                ~52px of width, which was exactly enough to push the third
                column ("SALLES DE BAIN") onto a second line and leave a
                ragged two-line rail with a half-empty first line. The title
                line is already `truncate`, so it gives the badge that width
                without any wrap of its own. */}
            {hasAgency ? (
              <span className="flex shrink-0 items-center gap-1.5">
                <AgentVerificationBadge level={listing.agent_verification_level} t={t} variant="icon" />
                <AgencyLogo logoUrl={agencyLogoUrl} name={agencyName} />
              </span>
            ) : null}
          </div>
        ) : null}

        {/* Rightmove's labelled spec rail, replacing the single inline
            "Appartement · 2 ch · 1 sdb" line. Each column is a tiny uppercase
            label over an extrabold value (SpecCell, components/SpecItem.js),
            which is what turns a run-on of abbreviations into something
            scannable at a glance — the point of the pattern.

            `flex-wrap` with `gap-x-5`, not a fixed `grid-cols-3`: the number
            of real columns varies per listing (type is always there, beds and
            baths usually, area and door count only sometimes — see
            specItems()), so a fixed column count would either strand empty
            cells or clip a fourth. Wrapping lets a listing with four specs
            drop cleanly to a second line at 320px instead of compressing all
            four. `items-start` keeps the agency badge on the label's baseline
            rather than centred against a two-line rail. */}
        {/* Phones get the one-line "Appartement · 🛏 2 ch · 🛁 2 sdb" row
            instead of the labelled rail: the rail's uppercase labels cost a
            second line on every card in a feed the visitor is thumbing
            through, for words the icons already say. lg keeps the rail. */}
        {(specs.length > 0 || type) ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.875rem] text-ink lg:hidden">
            {type ? <span className="font-medium">{type}</span> : null}
            {specs.map((spec) => <SpecItem key={spec.key} spec={spec} />)}
          </div>
        ) : null}
        {(specs.length > 0 || type) ? (
          <div className="hidden flex-wrap items-start gap-x-4 gap-y-2.5 pt-0.5 lg:flex">
            {type ? (
              <SpecCell label={t('listings.facts.propertyType')}>
                <span className="-my-1 truncate py-1">{type}</span>
              </SpecCell>
            ) : null}
            {specs.map((spec) => <SpecItem key={spec.key} spec={spec} variant="stacked" />)}
          </div>
        ) : null}

        {/* -------- Feature chips: the reason the description could go -------
            Climatisé / Groupe / Citerne are decisive in Kinshasa, and they
            were previously reachable only by reading the description
            paragraph this card no longer prints. Promoting them to their own
            chip row is what makes removing that paragraph a compression
            rather than a loss of information.

            Each chip is a real word-boundary match against this listing's own
            title/description (lib/listingView.js's matchedAmenities, the same
            AMENITY_KEYWORDS list the "Plus de filtres" checkboxes filter
            with server-side) — never an invented flag, and `matched` is
            threaded through so a "forage" listing reads Forage and a
            "citerne" one reads Citerne instead of both sharing one label.

            Three, not two: the spec's own example row shows three. The row
            wraps (`flex-wrap`) and each chip is `shrink-0 whitespace-nowrap`,
            so on a 320px screen a third chip drops to a second line intact
            rather than compressing or clipping the other two. */}
        {/* Amenity matches only, and only when there is one (2026-10-06,
            product direction: the entry-terms and "À louer" chips that used to
            fill the free slots made the card read as cluttered). One row tall
            at most (`h-6` + wrap + overflow-hidden: a chip that would wrap
            drops out of sight whole rather than being clipped mid-label). */}
        {amenities.length > 0 ? (
          <div className="flex h-6 flex-wrap items-center gap-1.5 overflow-hidden">
            {amenities.map(({ key, matched }) => (
              <AmenityTag key={key} amenityKey={key} matched={matched} size="compact" />
            ))}
          </div>
        ) : null}

        {(freshness || reference || confirmedDate) ? (
          // One line, whatever the reference's length: the date keeps its
          // width and a long repère ("Petit Boulevard, 2ᵉ Rue Industrielle")
          // truncates instead of pushing the date onto two lines and the
          // card out of step with its neighbours. When even a few letters of
          // it would not fit it wraps under the edge of the one-line row and
          // is gone, rather than leaving a stray "R…".
          <div className="flex h-[1.125rem] min-w-0 flex-wrap items-center justify-between gap-3 overflow-hidden">
            {/* Emerald, matching the spec's freshness pill. The wording is
                "Publiée", not "Vérifiée" — see formatFreshness's own note in
                lib/listingView.js: there is no verification timestamp in the
                schema to date that claim from.

                It is no longer green. The card was carrying three hues at
                once — ink for the price and values, an ink grey for labels
                and meta, and two separate greens (this line and the WhatsApp
                CTA) — which read as clutter rather than as signal. Every
                text element on the card is now the single `ink-70` token,
                with the price figure alone left at full `ink` so it is the
                one thing that stands out. */}
            {/* A recent availability confirmation takes the date's slot
                (2026-11-09, owner decision: an incentive to keep listings
                up to date): it is the fresher and more useful fact, and one
                slot keeps every card the same height. The publication date
                stays in the tooltip. */}
            {confirmedDate ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[0.75rem] font-normal tracking-normal text-ink"
                title={[t('listings.availability.confirmedOn', { date: confirmedDate }), freshness].filter(Boolean).join(' · ')}
              >
                <CalendarCheck strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
                <span className="sr-only">{t('listings.availability.confirmedOn', { date: confirmedDate })}</span>
                <span aria-hidden="true">{t('listings.availability.confirmedShort', { date: confirmedDate })}</span>
              </span>
            ) : (
              <span className="shrink-0 whitespace-nowrap text-[0.75rem] font-normal tracking-normal text-ink">{freshness || ''}</span>
            )}
            {/* Labelled "Réf: …", never the bare code. On its own, a
                reference like "Demiap" reads as a place or an agency name
                rather than as this listing's identifier — which is exactly
                the confusion CLAUDE.md warns about between `reference` and
                `quartier`, here landing on the visitor instead of on the
                parser. The prefix is the local convention and it is what an
                agent is quoted on the phone.

                Still nothing at all when there is no reference: the whole
                row is already conditional above, and this stays null rather
                than rendering a stranded "Réf:" with no code after it. */}
            {reference ? (
              <span className="u-tabular min-w-[4rem] flex-1 truncate text-right text-[0.75rem] font-normal text-ink" title={reference}>
                {t('listings.facts.referenceTag', { reference })}
              </span>
            ) : null}
          </div>
        ) : null}

        {/* ----------------------- Zone 4: action bar ----------------------
            Call + WhatsApp, the spec's two contact actions. Save is not here
            any more — the heart went back onto the photo (top-right), and
            two Save affordances on one card would be one too many.

            mt-auto (not justify-between on the column) is what pins this to
            the bottom of a stretched grid cell: every row above keeps its
            natural gap and this consumes the slack. Both buttons call
            preventDefault + stopPropagation, so neither triggers the
            surrounding card <Link> — and both are real <button>s rather than
            <a href="tel:">/<a href="wa.me"> precisely because they sit inside
            that Link and HTML forbids nesting anchors (see CallCTA.js and
            WhatsAppCTA.js, where that bug is documented from a live repro).

            Both render nothing when no phone number is configured at all, so
            on a misconfigured deploy this degrades to an empty bar rather
            than to links pointing at `tel:undefined`.

            Distinct buttons, not bare text links: Appeler as an outlined
            pill, WhatsApp as the one solid brand-green fill, so the primary
            conversion path reads as a button at a glance (explicit request,
            2026-09-13, against the Rightmove card). The `block` variants are
            the pair both CTA components already define for this. */}
        <div className="mt-auto flex items-center gap-2 border-t border-line pt-3">
          <CallCTA listing={listing} variant="block" />
          <WhatsAppCTA listing={listing} variant="block" />
        </div>
      </div>
    </Link>
    </div>
  );
}
