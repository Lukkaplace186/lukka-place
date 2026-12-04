'use client';

import { getImageProps } from 'next/image';
import Link from '@/components/LocaleLink';
import SearchBar from './SearchBar';
import heroSunlit from '../Hero/hero-sunlit.jpg';
import { useT } from '@/lib/i18n/client';

/**
 * Homepage hero, following web/Design's "Accueil — desktop" screen.
 *
 * Two pieces, deliberately siblings rather than nested: a 540px photographic
 * band, then the search panel pulled up over its lower edge by -92px. That
 * overlap is intentionally unchanged now that the panel is a taller
 * four-tier card (toggle / fields / CTA / commune pills): the offset anchors
 * the panel's TOP edge to the photo, so extra height grows downward into the
 * page and the straddle reads the same.
 *
 * The band starts *below* the fixed header rather than bleeding up under it.
 * The header is solid on every route so the wordmark stays legible over any
 * photograph, so there is nothing left to bleed under — see Header.js.
 *
 * Headline is Plus Jakarta Sans at 800 (the family's heaviest real cut), set
 * as a Zillow-style stacked-noun grid — "Appartements. Villas. Terrains.
 * Agences." Sizes are 24px on a phone, 40px from sm, 48px from 2xl (were
 * 32 -> 48 -> 60 until 2026-11-24, when the owner found phone and laptop "too
 * zoomed in"). Laptops get their own tier: a 1920x1080 screen at 125-150 %
 * Windows scaling is ~1220-1536 CSS px wide and ~600-700 tall, so from lg to
 * 2xl the band is 23rem with the type anchored at the top (pt-8) rather than
 * centred, which keeps the chip clear of the panel's 5rem overlap; 2xl
 * (>=1536px) gets the 28rem centred band back. Phone band 21rem, sm 26rem.
 *
 * ---------------------------------------------------------------------------
 * Photo: Hero/hero-sunlit.jpg — a bright, sunlit clear-sky frame supplied
 * directly by the user, replacing the overcast kaysha-StJWD4ci8wY Unsplash
 * photo. The Unsplash credit that used to sit bottom-right of this band was
 * REMOVED rather than carried over: it pointed at a different photograph.
 * This image's own licence and attribution are not yet known — if it needs a
 * credit, it goes back in here, in the same position as before.
 *
 * Imported statically rather than referenced as a /public path (the
 * convention every other image in this app uses). Deliberate, for load
 * speed: a static import is emitted with a content hash, so it is served
 * `Cache-Control: immutable` and never revalidated on a repeat visit; Next
 * also derives intrinsic width/height at build time (no layout shift) and
 * generates the blur placeholder below from the real file. Re-encoded from
 * the supplied 717KB original to 132KB at mozjpeg q82.
 *
 * NOTE the source is only 1253x832. That is smaller than this band renders
 * on a wide or HiDPI display, and Next will not upscale past the original,
 * so the photo softens beyond ~1250 CSS px. A larger original is the only
 * fix; nothing here can recover detail that is not in the file.
 *
 * `heroDrift` (an 18s scale animation) stays REMOVED. It was originally
 * dropped because it forced a backdrop-filter to re-rasterise every frame;
 * that panel is gone now, so restoring the drift would be cheap again —
 * it is simply still out, for load speed. Re-add as CSS (app/globals.css) if the
 * movement is wanted back.
 * ---------------------------------------------------------------------------
 */
/**
 * The hero photo is the LCP on `/`. On a phone the 26rem band is taller than
 * it is wide, so object-cover draws the photo ~630 CSS px wide, and
 * `sizes="100vw"` had a DPR-3 phone download the 1080/1200 variant. Below
 * 640px the `<source>` pins the 640w variant whatever the density — ~1x under
 * the headline, a fraction of the bytes on 3G. Wider screens keep the
 * responsive `100vw` set. `fetchPriority="high"` + eager replace `priority`,
 * deprecated in Next 16; the <img> is in the server HTML, so the preload
 * scanner finds it without a <link>.
 */
function HeroPicture({ src, alt, blur = false }) {
  const common = { src, alt, fill: true, ...(blur ? { placeholder: 'blur' } : {}) };
  const { props } = getImageProps({ ...common, sizes: '100vw', fetchPriority: 'high', loading: 'eager' });
  const mobile = getImageProps({ ...common, sizes: '640px' }).props.srcSet
    ?.split(', ')
    .find((entry) => entry.endsWith(' 640w'))
    ?.replace(/ 640w$/, '');
  return (
    <picture>
      {mobile ? <source media="(max-width: 640px)" srcSet={mobile} /> : null}
      <img {...props} alt={alt} className="u-hero-settle object-cover" />
    </picture>
  );
}

export default function Hero({ propertyTypes = [], communes = [], initialCount = null, cityCounts = null, image = null, weeklyNew = 0 }) {
  const t = useT();

  return (
    <>
      <section className="relative flex h-[19rem] w-full items-start overflow-hidden bg-ink pt-5 sm:h-[26rem] sm:items-center sm:pt-0 lg:h-[23rem] lg:items-start lg:pt-8 2xl:h-[28rem] 2xl:items-center 2xl:pt-0">
        {/* Nothing sits between the photo and the type: no scrim, no
            gradient, no frosted panel. The sunlit sky is the hero. */}
        {/* `image` is the picture set from /admin/cms (lib/cmsSettings.js), on an
            allowed image host; without one, the built-in photo above. */}
        {image?.imageUrl ? (
          <HeroPicture src={image.imageUrl} alt={image.alt || ''} />
        ) : (
          <HeroPicture src={heroSunlit} alt="" blur />
        )}
        {image?.credit ? (
          <span className="absolute bottom-2 right-3 z-10 max-w-[60%] truncate text-[0.6875rem] text-white/90 [text-shadow:0_1px_2px_rgb(0_0_0_/_0.8)]">
            {image.credit}
          </span>
        ) : null}

        <div className="relative z-10 mx-auto w-full max-w-[1600px] px-4 sm:px-6 lg:px-8">
          <div className="max-w-[41rem]">
            {/* White type straight on the photograph, per an explicit
                product decision to keep the sky completely unobstructed.

                Recorded honestly, because it is a real accessibility
                trade and not an oversight: measured against this exact
                image, white here is 1.61:1 at the headline and 1.78:1 at
                the subheadline, dropping to ~1.00:1 where a cloud sits
                directly behind a glyph (1.00:1 means the type and its
                background are the same colour). WCAG AA wants 4.5:1, or
                3:1 for the 60px headline. Neither line reaches either bar,
                and no arrangement of white-on-bright-sky can.

                The layered text-shadow below is the only legibility lever
                left once a background box is ruled out, and it is a real
                one: a tight, near-opaque 3px shadow draws a dark contour
                immediately around each glyph, and the wide 24px pass lifts
                the whole word off the cloud behind it. WCAG's contrast
                model does not score shadows, so this does not move the
                numbers above — it does materially help a human read it.

                If the ratios ever need to pass, the options are a
                background behind the type, or moving the block down-left
                over the dark road surface. Both were measured; both work.
                Neither is in effect. */}
            {/* The small first line carries the search words ("maisons et
                appartements à louer… à Kinshasa") inside the h1, so the one
                heading Google weighs most says what the page offers; the
                stacked nouns stay the visual headline (2026-11-10, SEO). */}
            <h1 className="u-lift-in text-[1.5rem] font-extrabold leading-[1.05] tracking-tight text-white [text-shadow:0_1px_3px_rgb(0_0_0_/_0.75),0_6px_24px_rgb(0_0_0_/_0.55)] min-[360px]:tracking-tighter sm:text-[2.5rem] 2xl:text-5xl">
              <span className="mb-1.5 block max-w-md text-[0.8125rem] font-bold sm:mb-2 leading-snug tracking-normal [text-shadow:0_1px_3px_rgb(0_0_0_/_0.8),0_4px_16px_rgb(0_0_0_/_0.6)] sm:text-sm md:max-w-lg">
                {t('home.hero.kicker')}
              </span>
              {t('home.hero.title')}
            </h1>

            <p style={{ '--u-delay': '90ms' }} className="u-lift-in mt-2 max-w-md text-[0.8125rem] font-bold leading-snug text-white sm:mt-3 sm:leading-normal [text-shadow:0_1px_3px_rgb(0_0_0_/_0.8),0_4px_16px_rgb(0_0_0_/_0.6)] sm:text-base md:max-w-lg lg:max-w-[40rem] lg:text-[0.9375rem] 2xl:text-base">
              {t('home.hero.subtitle')}
            </p>

            {/* The site is alive: listings that went public in the last 7
                days (lib/listings.js countListingsPublishedSince), only from
                1 — never a padded or rounded-up number. */}
            {weeklyNew > 0 ? (
              <Link
                href="/listings"
                style={{ '--u-delay': '140ms' }}
                className="u-lift-in u-press mt-2.5 inline-flex min-h-7 items-center gap-2 rounded-full bg-ink/70 px-3 text-[0.75rem] font-semibold text-white backdrop-blur-sm sm:mt-4 sm:min-h-9 sm:text-[0.875rem]"
              >
                <span aria-hidden="true" className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green opacity-60 motion-reduce:hidden" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-green" />
                </span>
                {t('home.hero.weeklyNew', { count: weeklyNew })}
              </Link>
            ) : null}
          </div>
        </div>
      </section>

      {/* The panel straddles the hero's bottom edge, per the design. This is
          where the real call-to-action lives (the "Voir N biens" submit inside
          SearchBar). On a phone the band is shorter (19rem since 2026-12-04, with the card drawn like the app's; 21rem from 2026-11-24;
          22.25rem from 2026-11-10, 19.5rem before; was 26rem) and
          the overlap deeper, so the search card starts in the top half of the
          screen instead of at the fold (2026-10-06 storefront upgrade). */}
      <div style={{ '--u-delay': '160ms', '--u-lift-from': '24px' }} className="u-lift-in relative z-20 mx-auto -mt-16 w-full sm:-mt-16 max-w-[1600px] px-4 sm:px-6 lg:-mt-20 lg:px-8 2xl:-mt-24">
        <SearchBar propertyTypes={propertyTypes} communes={communes} initialCount={initialCount} cityCounts={cityCounts} />
      </div>
    </>
  );
}
