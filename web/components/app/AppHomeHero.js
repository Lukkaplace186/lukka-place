'use client';

import { getImageProps } from 'next/image';
import heroSunlit from '../../Hero/hero-sunlit.jpg';
import { useT } from '@/lib/i18n/client';

// The photo drifts down and grows, the title rises and fades as the page
// scrolls: a CSS scroll-driven animation (.app-hero-photo / .app-hero-title,
// app/globals.css, 2026-12-03). It used the motion library's useScroll, which
// ran JavaScript on every scroll frame and put the library in the first load;
// a browser without scroll timelines, or a phone set to reduce motion, shows
// the still photo.
/**
 * The same picture the website's hero shows (components/Hero.js): the one
 * set on /admin/cms, else the built-in Kinshasa photograph. Below 640px the
 * 640w file is pinned whatever the screen density, as on the website: this
 * photo is the first thing a phone on 3G downloads.
 */
function Picture({ src, alt, blur }) {
  const common = { src, alt, fill: true, ...(blur ? { placeholder: 'blur' } : {}) };
  const { props } = getImageProps({ ...common, sizes: '100vw', fetchPriority: 'high', loading: 'eager' });
  const mobile = getImageProps({ ...common, sizes: '640px' }).props.srcSet
    ?.split(', ')
    .find((entry) => entry.endsWith(' 640w'))
    ?.replace(/ 640w$/, '');
  return (
    <picture>
      {mobile ? <source media="(max-width: 640px)" srcSet={mobile} /> : null}
      <img {...props} alt={alt} className="object-cover object-[50%_62%]" />
    </picture>
  );
}

/**
 * The app home's photograph (2026-11-12, the owner's reference layout): the
 * website's own hero picture, running up under the top bar, with the title
 * on its sky. The search card sits on its lower edge (AppHomeTop). Its
 * button's live count ("Voir 1027 biens à Kinshasa") is the screen's one
 * number: a second, all-DRC total right above it ("1497 biens…") read as
 * a mistake (removed 2026-12-03).
 *
 * Scroll: the photo moves at a third of the page's speed and grows a little,
 * and the title lifts away as the page takes over. Both follow the finger
 * (no timer) and are off for a phone set to reduce motion.
 *
 * The only thing over the photo is a royal tint on the top of the sky, so the
 * logo and the white title stay readable where a cloud sits behind them. No
 * scrim on the street scene itself.
 */
export default function AppHomeHero({ image = null }) {
  const t = useT();

  return (
    <section className="relative -mt-16 h-[18.5rem] overflow-hidden bg-blue-900 sm:h-[22rem]">
      <div aria-hidden={image?.alt ? undefined : true} className="app-hero-photo absolute inset-0">
        {image?.imageUrl ? <Picture src={image.imageUrl} alt={image.alt || ''} /> : <Picture src={heroSunlit} alt="" blur />}
      </div>
      {/* A navy scrim from the top down to below the category line, so the
          three white lines stay crisp on a bright sky (2026-12-04). */}
      <div aria-hidden="true" className="absolute inset-x-0 top-0 h-[72%] bg-gradient-to-b from-blue-900/70 via-blue-900/35 to-transparent" />
      {image?.credit ? (
        <span className="absolute bottom-[4.25rem] right-3 z-10 max-w-[60%] truncate text-[0.6875rem] text-white/90 [text-shadow:0_1px_2px_rgb(0_0_0_/_0.8)]">
          {image.credit}
        </span>
      ) : null}

      {/* Three lines on the sky (owner, 2026-12-04, the website hero's words):
          what the site is, the title, what it carries. Sized to leave the
          whole search card and its button on the first screen. */}
      <div className="app-hero-title relative z-10 px-5 pt-[4.25rem] text-white [text-shadow:0_1px_12px_rgb(12_29_80_/_0.45)]">
        <p className="max-w-[22rem] text-balance text-[0.8125rem] font-medium leading-snug text-[#dfe9ff]">{t('home.hero.kicker')}</p>
        <h1 className="mt-1.5 text-balance text-[1.75rem] font-bold leading-[1.1] tracking-[-0.01em]">{t('appShell.home.title')}</h1>
        <p className="mt-1.5 whitespace-nowrap text-[0.875rem] font-semibold">{t('appShell.home.categories')}</p>
      </div>
    </section>
  );
}
