'use client';

import { ViewTransition, useRef } from 'react';
import Link from '@/components/LocaleLink';
import SafeImage from '@/components/SafeImage';
import FavoriteButton from '@/components/FavoriteButton';
import Price from '@/components/Price';
import AppPlaceLine from './AppPlaceLine';
import AppCardBadges from './AppCardBadges';
import AppVerifiedMark from './AppVerifiedMark';
import { useT } from '@/lib/i18n/client';
import { listingPath } from '@/lib/listingSlug';
import { usePrefetchWhenSeen } from '@/lib/usePrefetchWhenSeen';
import { listingPhotoTransitionName, rememberListingPhoto } from '@/lib/appPhotoHandoff';
import { listingImages, locationLine, specItems, typeLabel } from '@/lib/listingView';

/**
 * A listing in the app home's photo rail: the listing's own first photo,
 * large, with nothing drawn around it, then the price, the place and what it
 * is on the page ground. Same facts and helpers as AppListingCard
 * (lib/listingView.js): a missing fact is left out, never filled.
 */
export default function AppRailCard({ listing, priority = false }) {
  const t = useT();
  const images = listingImages(listing);
  const photoBox = useRef(null);
  // On screen a moment, the listing is fetched ahead: the tap opens it at once.
  usePrefetchWhenSeen(photoBox, listingPath(listing));
  // "Quartier, commune", the city added only outside Kinshasa (lib/placeLabel.js).
  const where = locationLine(listing);
  const type = typeLabel(listing, t);
  const specs = specItems(listing, t).map((s) => `${s.value} ${s.label}`);
  const facts = [type, ...specs].filter(Boolean).join(' · ');

  return (
    <article className="app-press-card w-[72vw] max-w-[18.5rem] flex-none snap-start">
      {/* Tapped, this photo grows into the listing's (lib/appPhotoHandoff.js). */}
      <ViewTransition name={listingPhotoTransitionName(listing.id)} share="morph" default="none">
      <div ref={photoBox} className="relative aspect-[4/3] overflow-hidden rounded-card bg-canvas-deep shadow-[var(--shadow-card)]">
        <Link
          href={listingPath(listing)}
          aria-label={listing.title || where || ''}
          className="absolute inset-0"
          onClick={() => rememberListingPhoto(listing.id, photoBox.current)}
        >
          <SafeImage
            src={images[0]}
            alt=""
            fill
            sizes="(max-width: 640px) 72vw, 296px"
            priority={priority}
            className="object-cover"
          />
        </Link>
        <div className="pointer-events-none absolute left-2.5 top-2.5 flex flex-wrap gap-1.5">
          <AppCardBadges listing={listing} />
        </div>
        <FavoriteButton listingId={listing.id} price={listing.price} commune={listing.commune} className="absolute right-2.5 top-2.5" />
        <AppVerifiedMark listing={listing} className="absolute bottom-2.5 left-2.5" />
      </div>
      </ViewTransition>
      <Link href={listingPath(listing)} className="block pt-2.5" onClick={() => rememberListingPhoto(listing.id, photoBox.current)}>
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
      </Link>
    </article>
  );
}
