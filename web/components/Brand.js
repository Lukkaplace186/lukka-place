'use client';

import Link from '@/components/LocaleLink';
import { useT } from '@/lib/i18n/client';

/**
 * Real brand marks, supplied by the client.
 *
 * Two wordmark files exist because the source lockup only reads correctly
 * against one background each: `logo-light.png` is the colored (blue/green)
 * wordmark, alpha-keyed to a transparent background, for use on white/stone
 * surfaces. `logo-dark.png` is the same lockup in solid white, for use over
 * the hero photo or any dark/blue fill where the colored version would
 * lose contrast. Both were produced from the client's flattened JPEG
 * exports by keying out the flat background color per-pixel (not cropped
 * from an existing transparent asset — none was supplied) — see the alpha
 * channel in either file for the result.
 *
 * `icon-light.png` isolates just the roofline chevron above the wordmark
 * (cropped above the point where the source art fuses the roofline into the
 * "Pl" letterforms) for use as the Monogram and as the source for
 * `app/favicon.ico` / `public/brand/apple-touch-icon.png`.
 *
 * 2026-12-04 (owner: "blue and white rather than blue and green"): the
 * on-screen wordmark is the app's — the owner's own drawing (roofline leg
 * after the final "e", mobile/assets) — in brand blue #144FC5 on light
 * surfaces (`logo-light-sm.png`) and white on dark ones (`logo-dark-sm.png`).
 * `icon-light.png` lost its green chevron the same day and
 * `icon-square-512.png` (the Organization logo Google reads) is the app icon.
 * The 2354 px `logo-light.png` / `logo-dark.png` / `logo-royal.png` below are
 * still the older drawing (share images, OG cards, print).
 */
// On screen the wordmark is drawn from `logo-light-sm.png` / `logo-dark-sm.png`:
// the same lockup resized to 128 px tall (3x the largest display height,
// h-10) as palette PNGs, ~4 KB each. The 2354 px originals weigh 205 KB and
// 37 KB, and React preloads every <img> in the server HTML, so the original
// cost every first visit 205 KB for a 28 px logo (audit 2026-11-15). The
// originals stay for print (ListingTechSheet), share images and OG cards.
const LOGO_ASPECT = { width: 403, height: 128 };

// 'lg' is the site Header's own size, kept separate from the shared default
// so bumping the header's visual weight doesn't also resize every other
// consumer (Footer, AgentSidebar, the portfolio layout, the mobile Sheet's
// own drawer header).
const LOGO_SIZES = {
  base: 'h-7 w-auto sm:h-8',
  lg: 'h-9 w-auto sm:h-10',
};

export function Wordmark({ inverted = false, className = '', size = 'base' }) {
  const t = useT();
  const src = inverted ? '/brand/logo-dark-sm.png' : '/brand/logo-light-sm.png';

  return (
    <Link href="/" aria-label="Lukka Place — accueil" className={`inline-flex items-center ${className}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- static local
          asset, not a Supabase-sourced photo; next/image adds no real value
          here and the two-variant swap by background is simpler as a plain
          img. width/height set the intrinsic aspect ratio so h-* + w-auto
          scales without layout shift.

          h-7/h-8, not the previous h-6/h-7 — a modest size bump for more
          visual weight in the header, per an explicit "bolder logo"
          instruction. Size is the only real lever here: this is a supplied
          raster PNG (see the doc comment above), so there's no font-weight
          or SVG fill to strengthen — a heavier stroke would mean asking for
          new source art, not a CSS change. */}
      <img src={src} alt={t('footer.columns.brand')} width={LOGO_ASPECT.width} height={LOGO_ASPECT.height} className={`block ${LOGO_SIZES[size] ?? LOGO_SIZES.base}`} />
    </Link>
  );
}

export function Monogram({ className = '' }) {
  const t = useT();
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/brand/icon-square-512.png"
      alt={t('footer.columns.brand')}
      width={512}
      height={512}
      className={`h-8 w-8 ${className}`}
    />
  );
}
