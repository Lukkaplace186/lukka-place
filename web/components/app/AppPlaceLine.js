'use client';

import { placeParts } from '@/lib/placeLabel';
import { cn } from '@/lib/utils';

/**
 * A listing's place on an app card, "quartier, commune": when the line is too
 * long, the quartier is cut ("Terminus,non loin…, Lemba") and the commune
 * always shows whole (lib/placeLabel.js placeParts). No structured place: the
 * free-text address, cut as one line, as locationLine() did before.
 */
export default function AppPlaceLine({ listing, className }) {
  const { head, tail } = placeParts(listing);
  if (!tail) {
    return listing.address ? <p className={cn('truncate', className)}>{listing.address}</p> : null;
  }
  return (
    <p className={cn('flex min-w-0', className)}>
      {head ? <span className="min-w-0 truncate">{head}</span> : null}
      {/* The comma rides with the commune, so a cut quartier reads "termi…, Lemba". */}
      <span className={cn('whitespace-pre', head ? 'flex-none' : 'min-w-0 truncate')}>{head ? `, ${tail}` : tail}</span>
    </p>
  );
}
