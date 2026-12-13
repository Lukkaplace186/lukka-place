'use client';

import { ViewTransition, useRef, useState } from 'react';
import { Building2, Images } from 'lucide-react';
import Link from '@/components/LocaleLink';
import SafeImage from '@/components/SafeImage';
import CardImageCarousel from '@/components/CardImageCarousel';
import FavoriteButton from '@/components/FavoriteButton';
import Price from '@/components/Price';
import AppPlaceLine from './AppPlaceLine';
import AppCardBadges from './AppCardBadges';
import AppVerifiedMark from './AppVerifiedMark';
import EntrySummaryLine from '@/components/listings/EntrySummaryLine';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import { useT } from '@/lib/i18n/client';
import { listingPath } from '@/lib/listingSlug';
import { usePrefetchWhenSeen } from '@/lib/usePrefetchWhenSeen';
import { listingPhotoTransitionName, rememberListingPhoto } from '@/lib/appPhotoHandoff';
import { displayableAgencyName } from '@/lib/agentIdentity';
import { entrySummary, listingImages, locationLine, specItems, typeLabel } from '@/lib/listingView';

/**
 * A listing in the app (the app design's results card): the listing's own
 * photos, swiped sideways, with its real badges and the heart, then price,
 * place, what it is, and who offers it. Everything comes from the row and the
 * site's own helpers (lib/listingView.js), so a missing fact is left out,
 * never filled — no room count when none was stated, no place line without a
 * place, no agency line when no real name is on file (a phone-shaped
 * "name" is refused by displayableAgencyName).
 *
 * Photos: the website's CardImageCarousel (a real snap-scroll strip; only the
 * photo on screen and its neighbour are downloaded). A swipe browses, a tap
 * opens the listing. The chip says where you are ("2/5").
 *
 * The bottom line is what it costs to move in ("2 250 $ à l'entrée · 4 + 1",
 * 2026-12-03, owner review): a truncated agency name told a renter little.
 * The agency stays there for a listing that states no entry cost, and on the
 * listing page.
 *
 * Motion: none (see the article).
 */
export default function AppListingCard({ listing, priority = false, fetchPriority }) {
  const t = useT();
  const [photo, setPhoto] = useState(0);
  const photoBox = useRef(null);
  // On screen a moment, the listing is fetched ahead: the tap opens it at once.
  usePrefetchWhenSeen(photoBox, listingPath(listing));
  const images = listingImages(listing);
  // "Quartier, commune", the city added only outside Kinshasa (lib/placeLabel.js).
  const where = locationLine(listing);
  const type = typeLabel(listing, t);
  const specs = specItems(listing, t).map((s) => `${s.value} ${s.label}`);
  const facts = [type, ...specs].filter(Boolean).join(' · ');
  const entry = entrySummary(listing);
  const agency = entry ? null : displayableAgencyName(listing.agency_name);

  return (
    // No entrance (2026-12-03): the server HTML drew the card 24px low until
    // the motion code arrived, then it sprang up seconds later on 3G; on a
    // list seen tens of times a day it was also motion with no purpose.
    <article className="app-press-card overflow-hidden rounded-card bg-surface shadow-[var(--shadow-card)]">
      {/* Tapped, this photo grows into the listing's (lib/appPhotoHandoff.js). */}
      <ViewTransition name={listingPhotoTransitionName(listing.id)} share="morph" default="none">
      <div ref={photoBox} className="relative aspect-[16/10] bg-canvas-alt">
        <Link
          href={listingPath(listing)}
          aria-label={listing.title || where || ''}
          className="absolute inset-0"
          onClick={() => rememberListingPhoto(listing.id, photoBox.current)}
        >
          {images.length > 1 ? (
            <CardImageCarousel
              images={images}
              alt=""
              sizes="(max-width: 640px) 100vw, 512px"
              priority={priority}
              fetchPriority={fetchPriority}
              onIndexChange={setPhoto}
            />
          ) : (
            <SafeImage
              src={images[0]}
              alt=""
              fill
              sizes="(max-width: 640px) 100vw, 512px"
              priority={priority}
              fetchPriority={fetchPriority}
              className="object-cover"
            />
          )}
        </Link>
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex flex-wrap gap-1.5">
          <AppCardBadges listing={listing} />
        </div>
        <FavoriteButton listingId={listing.id} price={listing.price} commune={listing.commune} className="absolute right-3 top-3 z-10" />
        <AppVerifiedMark listing={listing} className="absolute bottom-3 left-3 z-10" />
        {images.length > 1 ? (
          <span className="u-tabular pointer-events-none absolute bottom-3 right-3 z-10 inline-flex items-center gap-1 rounded-md bg-ink/60 px-2 py-1 text-[0.75rem] font-semibold text-white">
            <Images strokeWidth={ICON_STROKE_WIDTH} className="h-3.5 w-3.5" aria-hidden="true" />
            <span aria-hidden="true">
              {photo + 1}/{images.length}
            </span>
            <span className="sr-only">{t('appShell.card.photos', { count: images.length })}</span>
          </span>
        ) : null}
      </div>
      </ViewTransition>
      <Link href={listingPath(listing)} className="block px-4 pb-4 pt-3" onClick={() => rememberListingPhoto(listing.id, photoBox.current)}>
        <div className="u-tabular text-[1.25rem] font-semibold leading-7 tracking-[-0.01em] text-ink">
          <Price
            amount={listing.price}
            purpose={listing.purpose}
            pricePeriod={listing.price_period} currency={listing.currency} priceOriginal={listing.price_original}
            showSubtext
            subtextClassName="ml-2 inline-block align-middle text-[0.8125rem] font-normal text-ink-45"
          />
        </div>
        <AppPlaceLine listing={listing} className="text-[0.9375rem] font-semibold text-ink" />
        {facts ? <p className="mt-0.5 truncate text-[0.8125rem] text-ink-45">{facts}</p> : null}
        {entry ? (
          <EntrySummaryLine listing={listing} t={t} className="mt-2.5 border-t border-line pt-2.5 text-[0.8125rem]" />
        ) : agency ? (
          <p className="mt-2.5 flex items-center gap-1.5 border-t border-line pt-2.5 text-[0.8125rem] font-medium text-ink-70">
            <Building2 strokeWidth={ICON_STROKE_WIDTH} aria-hidden="true" className="h-4 w-4 flex-none text-ink-45" />
            <span className="truncate">{agency}</span>
          </p>
        ) : null}
      </Link>
    </article>
  );
}
