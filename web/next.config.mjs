import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_ACTION_BODY_SIZE_LIMIT_BYTES } from './lib/uploadLimits.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    // Next.js caps a Server Action request body at 1 MB when this is unset,
    // and it was unset — which is what broke every manual listing
    // submission from the agent dashboard while WhatsApp intake (a plain
    // Express route on the engine, no Server Action involved) kept working.
    // A phone photo is routinely 2-5 MB, so the request was aborted with a
    // 413 before the action ran at all; the agent got a rejected fetch, not
    // an `{ ok: false }`, and therefore no message. Production
    // pm2-error.log has the receipts ("Body exceeded 1 MB limit.").
    //
    // The number is DERIVED from the app's own photo budget rather than
    // typed here, so the transport ceiling and what the UI promises cannot
    // drift apart again — that drift was the entire bug. See
    // lib/uploadLimits.mjs, and tests/unit/upload-limits.test.js, which
    // pins this config against it.
    serverActions: {
      bodySizeLimit: SERVER_ACTION_BODY_SIZE_LIMIT_BYTES,
    },
    // middleware.js runs on /compte/* and /admin/*, so every Server Action
    // posted there passes through the proxy first, and the proxy buffers the
    // body up to its OWN ceiling — 10 MB by default. A larger body was cut
    // at 10 MB and the action then failed to parse it ("Request body
    // exceeded 10MB for /compte/agent/biens" followed by "Unexpected end of
    // form", seven times on 2026-11-03), while the photo budget above
    // promised 40 MB. Same constant, so the two ceilings cannot disagree.
    proxyClientMaxBodySize: SERVER_ACTION_BODY_SIZE_LIMIT_BYTES,
    // Lets a <Link unstable_dynamicOnHover> upgrade to a FULL prefetch when
    // hovered or touched (speed pass, 2026-11-06). Only PropertyCard opts in:
    // a listing page is dynamic, so a card in view prefetches just the
    // loading skeleton, and the tap then waited a whole round trip to Paris
    // (~450 ms from Kinshasa) for the page. Without this flag the prop is
    // silently ignored.
    dynamicOnHover: true,
    // Keep a page the visitor just saw in the in-memory router cache (3 min)
    // (Next 15+ defaults this to 0). Every route here is dynamic (the locale
    // cookie), so without it going Vue → Demandes → Vue on the agent tab bar
    // re-rendered the overview on the server each time, over 3G. Actions still
    // invalidate it: revalidatePath and router.refresh drop the cached entry,
    // so an answer the agent just gave is never shown stale. Browser memory
    // only — nothing is cached on disk or in the service worker (which still
    // never caches HTML).
    // 2026-12-04 (owner: going back and switching tabs should be instant):
    // 3 minutes, both for pages seen and pages fetched ahead (the app's cards
    // fetch their listing ahead, lib/usePrefetchWhenSeen.js). Where minutes-old
    // contents would mislead — the agent space, a customer's visits, requests
    // and messages — components/RefreshOnReturn.js shows the kept page at once
    // and then asks for its latest version.
    staleTimes: {
      dynamic: 180,
      static: 180,
    },
  },
  // Silences a workspace-root inference warning: the sibling package-lock.json
  // in the parent (lukka-place-engine) repo makes Turbopack guess wrong.
  turbopack: {
    root: __dirname,
  },
  // Response compression. Next gzips by default, and nothing in front of it
  // speaks brotli, which is ~15-20% smaller on the JS our visitors pay for by
  // the megabyte. The plan is for Traefik's `compress` middleware (br + gzip)
  // to do it instead — but Traefik skips a response that already carries a
  // Content-Encoding, so Next's own gzip has to be switched off at the same
  // moment. WEB_COMPRESS=off (read when the server starts) is that switch,
  // and it must only be set once the Traefik middleware is live: set without
  // it, every page ships uncompressed.
  compress: process.env.WEB_COMPRESS !== 'off',
  // Favoris & Alertes moved from /compte/client (now Accueil) to
  // /compte/client/favoris on 2026-10-05. Every WhatsApp alert already sent
  // links to /compte/client?tab=alertes; this answers those with a real 307
  // before the portal renders (the page's own redirect() runs inside a stream
  // and becomes a client-side hop). The query string is passed through, so
  // ?tab=alertes survives.
  async redirects() {
    return [
      // One address, one sign-in (2026-10-15). www.lukkaplace.com served the
      // site too, and a browser keeps cookies per host: an agent signed in on
      // www was signed out on every lukkaplace.com link (WhatsApp, the
      // home-screen icon, emails) and the other way round. 308 keeps a POST.
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'www.lukkaplace.com' }],
        destination: 'https://lukkaplace.com/:path*',
        permanent: true,
      },
      // The "Bâtiment" category became "Immeuble" (2026-10-22): its landing
      // pages moved from /{tx}/batiments to /{tx}/immeubles.
      {
        source: '/:tx(location|vente)/batiments/:rest*',
        destination: '/:tx/immeubles/:rest*',
        permanent: true,
      },
      // The three older guides were removed on the owner's request
      // (2026-11-11); their links (WhatsApp shares, search results) land on
      // Guides & Actualités instead of a 404. Same list as lib/guides.js
      // REMOVED_GUIDE_SLUGS, pinned by tests/unit/deposit-guide.test.js.
      {
        source: '/guides/:slug(parcelle-maison-appartement-kinshasa|louer-sans-arnaque-kinshasa|acheter-parcelle-kinshasa-diaspora)',
        destination: '/guides',
        permanent: true,
      },
      {
        source: '/compte/client',
        has: [{ type: 'query', key: 'tab', value: '(?<tab>alertes|favoris)' }],
        destination: '/compte/client/favoris',
        permanent: false,
      },
    ];
  },
  async headers() {
    return [
      {
        // The service worker must never be served from an HTTP cache, or a
        // fix to it (including its kill switch) cannot reach anyone.
        source: '/sw.js',
        headers: [
          { key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' },
          { key: 'Content-Type', value: 'application/javascript; charset=utf-8' },
        ],
      },
    ];
  },
  images: {
    // Next 16 defaults images.qualities to [75] and silently coerces any
    // other `quality` prop to the nearest allowed value. Everything uses 75
    // now: the two card components that asked for 90 roughly doubled every
    // grid photo on mobile data (64 KB at w=640 q=90 vs 34 KB at w=750 q=75,
    // same photo, measured on production) for no difference visible on a
    // phone, and made the detail page fetch a card's cover photo twice.
    qualities: [75],
    // WebP only. AVIF was served 2026-11-06 → 11-14 (35-45% fewer bytes) and
    // left iPhone cards grey: Next encodes AVIF through sharp's default 4:4:4
    // chroma, i.e. AV1 *High* profile (checked in the file's av1C box), which
    // Chrome decodes and iOS Safari does not — and the SafeImage fallback is
    // itself a /_next/image URL, so it came back as the same AVIF. Next 16
    // exposes no chroma option. Don't add AVIF back without checking a real
    // iPhone. public/sw.js drops AVIF copies phones cached in that window.
    formats: ['image/webp'],
    // Listing photos are content-addressed in Supabase Storage (the object
    // name carries an md5 of the bytes — lib/listingStorage.js and the
    // engine's services/supabaseStorage.js), so an optimised variant never
    // goes stale. The 4h default made returning visitors revalidate and
    // re-download photos they already had.
    minimumCacheTTL: 60 * 60 * 24 * 30,
    remotePatterns: [
      {
        // Supabase Storage — listing photos (featured_image, property_slider_images).
        // See lukka-place-engine/services/supabaseStorage.js for the upload side.
        protocol: 'https',
        hostname: 'havyrzfdksabghgbrxfy.supabase.co',
        port: '',
        pathname: '/storage/v1/object/public/**',
      },
      {
        // The site's own placeholder for listings with no photos yet
        // (services/postgres.js's NO_PHOTO_URL).
        protocol: 'https',
        hostname: 'lukkaplace.com',
        port: '',
        pathname: '/assets/img/**',
      },
    ],
  },
};

export default nextConfig;
