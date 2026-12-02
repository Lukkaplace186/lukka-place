# Interactive map and geocoding

> Moved verbatim from the root CLAUDE.md on 2026-11-06 to keep it short. The rules in CLAUDE.md
> still bind; this file is the detail and history. When you change this area, update this file
> (a dated section: what, why, env vars, the verify-pipeline §). "See X below/above" may point to a
> section now in another docs/claude file: `grep -rn "X" docs/claude`.

## Interactive Property Map (`web/`, local dev only)

Real Google Maps rendering on `/listings` (`?view=map`, toggle button next to Sort on desktop, "Carte"/"Liste" pill in `FloatingControlBar` on mobile) — same URL-driven-state convention as filters/sort/pagination, so the map/list choice is bookmarkable.

- **`NEXT_PUBLIC_GOOGLE_MAPS_API_KEY`** (`.env.local`) is HTTP-referrer-restricted — correct for a browser-shipped key, but it means **Google's Geocoding API cannot be called server-side with this key** ("API keys with referer restrictions cannot be used with this API" — confirmed directly against the real key, not assumed). So `web/lib/geocoding.js`'s pipeline runs **client-side**, inside `components/PropertyMap.js`, using `google.maps.Geocoder` after the Maps JS API loads in the browser — a real request there carries a genuine `Referer` header and works fine (also confirmed directly).
- **Location resolution pipeline** (`lib/geocoding.js`), per the explicit product decision, in two halves — `resolveListingBase` (where a listing really is) then `placeResolvedListings` (where its pin goes). The split is load-bearing: which listings share a spot is not decidable one listing at a time, so every base point has to be known before any pin is placed.
  - **Resolving** is a cascade of real geocode queries, most specific first: (1) address + landmark reference + quartier + commune, (2) address + quartier + commune, (3) landmark reference + quartier + commune, (4) quartier + commune. It stops at the first result Google returns at genuine place precision (`location_type`/`types` inspected, not just `status === 'OK'`), so the common case still costs one call and a query that resolves to nothing simply hands over to the next. Duplicates collapse, so a listing with neither an address nor a landmark issues one query, not four.
  - **The reference is used as location text only when it reads as words** — at least one token of three or more letters, no digits inside it. That is not a contradiction of the `reference` vs `quartier` rule above: `reference` remains the listing's own field, and it is simply a fact about this data that agents fill it with a repère far more often than with a code. Every reference currently live is one — "Demiap", "Mimosas, Camp Docteur", "Birmanie Sur Macadam", "Petit Boulevard, 2ᵉ Rue Industrielle" — and in a city of unnamed streets that is the most useful token a geocoder can be given. An identifier ("LKP-2026-0091", "91", "A1") has no word in it and is left out. Note the rule is the presence of a WORD, not the absence of digits: "2ᵉ Rue Industrielle" is a street and has to survive. `scripts/geocode-listings.js` carries the same rule, deliberately duplicated (it is CommonJS, outside the app's module graph) — change one, change the other.
  - **Failing the whole cascade falls back to `KINSHASA_COMMUNE_CENTROIDS`** — real coordinates fetched live via `google.maps.Geocoder` against all 24 communes and hardcoded (not typed from memory). A listing with no structured `commune` tag also gets a real-text scan of its address/quartier for a known commune name before giving up (caught a real gap in QA — listing #226 has `commune: null` but its address literally contains "Ngiri-Ngiri"). Every commune-level pin landing on one identical point is deliberate rather than sloppy: it is exactly what lets the placement half recognise them as a group.
  - **Placing** applies the deterministic ~200-400m privacy jitter (seeded by listing id, so a pin lands on the same nearby point every reload, not a fresh random one) — standard real-estate-platform practice, not fabrication, since the underlying resolved point is always real. **Listings that resolved to the same point are fanned onto a ring instead of each picking an independent bearing.** Two independently seeded random angles can perfectly well come out a degree apart, which is one visible pin with the others hidden underneath; N evenly spaced slots cannot. Only the direction changes — the distance is the privacy blur those pins already carried — and the ring widens with group size (capped at 900m) so the commune-fallback case, which is most listings, stays legible without a pin drifting into the next commune. `lib/mapPinSpread.js`'s `spreadColocatedPins` still runs last as a screen-space safety net for two *independent* points that happen to jitter onto each other.
  - A listing with genuinely nothing to go on renders no pin at all, never a made-up coordinate.
  - **None of this is verifiable in local dev**: the browser key is HTTP-referrer-restricted and `localhost` is not on its allow-list, so the real Geocoder cannot be called at all here (`RefererNotAllowedMapError`). Every decision above is therefore a pure function that *takes* a geocoder rather than constructing one, and `web/tests/unit/geocoding.test.js` drives all of it with a fake that answers what a real one would — the cascade, the landmark rule against real live values, the commune-outline rejection, and pin separation for both a 3-listing building and a 12-listing commune fallback.
- **`@googlemaps/js-api-loader` v2.x note**: the `Loader` class (commonly shown in older tutorials/AI training data) throws `"The Loader class is no longer available in this version"` — this version's real API is the functional `setOptions({ key })` + `importLibrary(name)` pair. Caught by a live browser error, not assumed from familiarity with an older version.
- **Viewport fetching (Rightmove/Zillow model) — `/listings` only.** The map no longer plots the list page's 12 cards. `components/ListingsMap.js` asks `GET /api/listings/map` (`web/lib/listings.js` `getMapMarkers`) for every approved listing matching the URL's filters inside the padded viewport, re-asking on `idle` (350ms debounce, in-flight request aborted, no request at all while the view stays inside the last padded box). Lightweight markers only; the preview card fetches the full listing through `/api/listings?ids=` when a pin is tapped.
  - **Location filters give way to the viewport.** With a box, `commune`/`quartier`/`radius` are dropped and every other filter still applies — so "2 chambres à Bandal" opens ON Bandal and panning out loads more 2-bedroom listings beyond it. A named place opens as a centre at a fixed zoom (`targetView`: the commune's geocoded point at 14, the quartier's at 15 when it lies within 5 km of its commune, else the verified centroid), **never a fit to Google's viewport for the place** — Limete's reaches into the river, and fitting it opened a phone on Brazzaville so the search looked dropped even though `commune=Limete` was in the URL (both list/map toggles copy the whole query string). A search naming no place opens on the Kinshasa core (`KINSHASA_DEFAULT_VIEW`, -4.325/15.312, zoom 13; 12.5 is not possible on the styled raster map) — not a fit to the listings' extent, which on a portrait phone zoomed out until Brazzaville filled the screen. `?extent=1` is only the fallback when a named place cannot be geocoded, and its box ignores coordinates outside a Kinshasa-province envelope. A non-location filter change keeps the view.
  - **A search never empties the map** (2026-09-24). A picked landmark ("St Luc", Ngaliema) is `?near=`, a place the map opens on (`targetView`, same ≤5 km sanity rule as a quartier), never `q` — as `q` it was a text filter no listing matched, so the map opened on Ngaliema with zero pins. A text `q` that leaves the view empty: matches elsewhere → the map fits their extent; matches nowhere → `q` is dropped from the URL (`router.replace`) with a banner "Aucun bien ne correspond à « … » — voici les biens à proximité". The search box × (or an empty Enter) removes q / near / commune / communes / quartier / radius / reference and the map area — the whole city returns; other filters stay. Suggestions close on any outside `pointerdown` (capture: Google's map swallows mouse events on touch) and when the text is deleted.
  - **Flights, cards, sheet, landmarks** (2026-09-24). A new place while the map is open flies there (`web/lib/mapFly.js`: step out until both ends fit, never past zoom 11, `panTo`, step in — the raster renderer cannot animate `moveCamera`; reduced motion jumps). On a phone a pin opens `MapCardCarousel` (swipeable cards of the listings in view, west to east, a snapshot so cards never reorder; a settled card lights and reveals its pin); desktop keeps `MapListingPreview`. The phone map is full screen, never split with a list (the half-height list sheet was tried and removed the same day, on product direction): the search floats over it (`MobileMapChrome`), and two floating pills (`MobileMapBar`, no white panel, the map runs edge to edge under them) hold "Voir N biens" (live count of the visible area; tap or swipe up → the swipeable cards) and "Liste" (the full list, carrying the map area). Pills and cards float `bottom-8`, above Google's logo/attribution line, which must stay visible; "Autour de moi" sits above the pills. Motion: new pins drop in staggered (`--lkp-delay`), a pin that becomes active hops, counts roll to their new value (`lib/useCountUp.js`), and a saved listing's heart flies to the header account icon (`lib/flyToAccount.js`, `data-fly-target="account"`). Dimming the pills while the map moves and a pulsing ring where a flight lands were tried and removed the same day, on product direction. All of it is off under reduced motion. Landmarks have verified points (`web/lib/data/landmark-points.json`, 106/151, built by `scripts/geocode-landmarks.js` on the VPS + `web/scripts/build-landmark-points.mjs`, ≤5 km from their commune): `near` is a 3 km radius around the landmark (ladder widens it) and cards say "à 1,2 km de UPN" from the listing's own point only. The parser turns a landmark into `near`; the gazetteer indexes St/Saint, RP/Rond-Point, Bd, Av aliases; Enter on unplaced text ("St lu") lands on the dropdown's first gazetteer match.
  - **The list pane is unchanged** — still paginated on the full filters, location included.
  - **Positions**: stored coordinates, else the commune centroid (flagged `approximate`), else no pin and counted `unlocated` — never a made-up point. `/listings` no longer geocodes listings in the browser at all; `PropertyMap`'s client cascade above now serves only the detail page. One compact pill states listings in view; its ⓘ button opens the breakdown (on a centroid, matching but unplaceable, truncated) rather than stacking three pills over a phone-sized map.
  - **Index**: `migrations/20260916_properties_geo_index.sql`, a partial expression index on `LAT_EXPR`/`LNG_EXPR` (`latitude`/`longitude` are TEXT, so a raw-column composite could not serve a numeric range). The planner needs the identical expression — `web/tests/unit/map-viewport.test.js` compares the two texts.
- **Names are checked (2026-10-24, listing #387).** "GB / Hôtel Diplomate", Ngaliema was stored by Joli Parc: the Geocoding API answered with a ROOFTOP hotel NAMED "GB", and it returns no name to check. `services/geocoding.js` now splits the text into terms ("GB" | "Hôtel Diplomate"; a known quartier/alias of the commune is a place, other words a landmark) and resolves through the **Places API (New)** with the same server key: a landmark whose returned NAME carries the term, inside the commune's box, nearest the quartier's point (≤3 km) — or nothing when two matches disagree and there is no quartier to choose by; else the quartier's point from `kinshasa_quartier_points.json` (built by `scripts/geocode-quartiers.js`: a name-matching neighbourhood, or the median of ≥3 name-matching places within 1.5 km, checked to lie in the commune by reverse geocode; 82 of 415 names have one, the rest are null = looked, nothing trustworthy); only then the Geocoding cascade, which now refuses every business answer. Landmarks are never stripped from the query — they are the best signal there is; unchecked names were the bug. Web keeps a copy (`web/lib/data/quartier-points.json`, `tests/unit/quartier-points.test.js`) for the browser cascade, which refuses business answers too. `scripts/backfill-listing-coordinates.js --recompute [--write]` re-resolves stored points and only replaces one with a name-checked point (never a project unit or an admin-set pin). §30.
- **Publish-time geocoding** (`services/geocoding.js`): after COMMIT, `syncListingToPostgres` fills blank `latitude`/`longitude` with the same landmark rule and precision check as the client cascade (a commune outline is refused, a key/quota refusal throws rather than cascading). Needs `GOOGLE_MAPS_SERVER_KEY` (IP-restricted; requests go out over IPv4 because the VPS is dual-stack). Never overwrites an existing coordinate; a correction that changes quartier, commune tag or landmark reference clears the old one first. Backfill: `node scripts/backfill-listing-coordinates.js [--write]`. §30 of verify-pipeline.
- **Markers** (2026-09-23, "sleek map" pass): on `/listings`, HTML speech-bubble pills drawn by one `google.maps.OverlayView` (`web/lib/mapPinLayer.js`, styles `.lkp-pin` in `app/globals.css`) — the site font, CSS transitions, no Map ID, and off the deprecated `google.maps.Marker`. White with charcoal text and a stem whose tip is the coordinate; the active one (hovered card / open preview) royal blue; listings this browser opened (`lib/recentlyViewed.js`) or tapped greyed; `verified_at` a small check. **Every listing always shows its price**: no clustering, and the overlap-to-dot collapse tried the same day was removed on product direction ("the blue dots … I don't understand it"). Labels are the map's own format, `$750` / `$1.5k` / `$185k` / `$1.2M` (`compactPrice`), no "/m", "/an" kept for yearly rents. The detail page (2026-09-28) loads by itself near the viewport (Data Saver keeps the tap) and shows the one listing: with stored coordinates `ListingPinMap` at zoom 14 shows only a pale 500 m approximate-zone circle and a "Zone approximative" chip — no pin, symbol, label or price (2026-10-23, owner's choice; a navy point and then an irregular zone with a white type badge came before it); a comparison with nearby similar listings was tried and reverted on 2026-09-28; without coordinates `PropertyMap`'s SVG `google.maps.Marker` tags (`lib/mapIcons.js`), same white/blue. Also: `cameraControl` off, "Autour de moi" (geolocation on tap, refused outside `KINSHASA_PROVINCE_ENVELOPE`), a 60s per-tab cache of marker answers, and the top pill is text only (no ⓘ) and hidden on a phone once settled — "Voir N biens" carries the count. Stacking: active on top, then higher price in front. Co-located pins are separated by the fan described above.
- **Known environment limitation, not a code bug**: this session's sandboxed test browser has no real GPU (WebGL reports available but the renderer is unaccelerated software — `"WebKit WebGL"` with no hardware string), which makes Google's Maps JS API silently fall back to `StaticMapService.GetMapImage` (a static, non-interactive image) instead of the normal vector-tile renderer, so full interactive rendering (pan/zoom/cluster click/InfoWindow) could not be visually confirmed in that pane. What **was** confirmed directly: all 8 real listings resolve to real coordinates (`console.log` per listing — 7 geocoded, 1 via the commune-fallback fix above, 0 unresolved), `google.maps.Marker` instances are genuinely created (its deprecation warning only fires on real construction), no JS errors anywhere in the pipeline, and lint is clean. **Verify the actual interactive experience (pan/zoom/clusters/popup clicks) in a real desktop browser** — it should Just Work there; the static-image fallback is specific to unaccelerated/headless environments.

## Map: web listings located, commune bubbles (2026-11-14)

Rings of prices around communes on `/listings` (owner, phone screenshots):
307 of 592 public listings had no point and were fanned around their
commune's centre. Two causes, and the web half: web/CLAUDE.md, same heading.

- **The web forms never geocoded** (114 of the 307). `POST
  /admin/properties/:id/geocode` (routes/admin.js, requireApiKey) runs
  `geocoding.geocodeStoredProperty`: reads quartier, reference, commune and
  city from the Postgres row, keeps a project unit's exact point, clears the
  stored point first only with `replace: true`, then the same
  `storeListingCoordinates` the publish sync uses.
- **WhatsApp text the lookup could not read** (193). `splitLocationText`
  also splits on "référence" / "réf" ("1ère rue industrielle référence la
  police"); `nameTokens` folds ordinals ("1ère", "1 ère", "première",
  "7éme" → "1e", "7e"); a term word of 6+ letters matches its longer form
  ("Industriel" ↔ "Industrielle"). `scripts/geocode-quartiers.js
  --retry-null=<file>` re-looks up only the table's null names: 5 more
  (87 of 415). "Industriel" itself stays null on purpose — its name matches
  spread over ~4 km (1ère to 18ème rue), so no single point is honest; those
  listings place when their text names a street or a landmark.
- §113.

## Price tag finish (2026-11-17)

Owner choices after three previews at `?apercu=carte` (all removed): **keep
the crowd** — every price, same places, same overlap; it shows how much is
available. Rejected: one bubble per commune when zoomed out, compact/layered
tags tinted by sale vs rent, a lighter "$" and a rounder pill. What went live
is today's tag finished in `web/app/globals.css` ("Price tag finish"): finer
edge, two-step shadow so stacked tags stay distinct, weight 800, the hovered
tag to the front on a mouse, a white halo on the selected one. Building tags
read "3 unités · dès $650" (`labelFor`, ListingsMap.js). Test:
`web/tests/unit/commune-scatter.test.js`.

## Commune-only listings scattered, no bubble (2026-11-18)

Owner: the "6 biens · Bandalungwa" bubble "takes away from the immersion";
every listing should show its own price, "messy but very polished". A
listing with no stored point (commune known, `approximate`) is drawn at a
spot uniform over a disc around its commune centre
(`web/lib/communeScatter.js`): radius 0.45 × the distance to the nearest
other commune centre, 400 m – 1.8 km, never dependent on what the viewport
loaded; seeded by the listing id; display only, never stored. Then the
usual building grouping and de-overlap; no ring, no extra jitter. Kimbanseke
and Nsele get the 400 m floor (their centres are ~700 m apart). The
listing page still says the place is approximate. Test:
`web/tests/unit/commune-scatter.test.js`.

Same day: splitting building tags into one tag per unit was tried and
reverted (owner: the building tag "was great and looked amazing"). Its
polish, the owner's pick B of three mock-ups: a navy badge with a
building glyph and the unit count, then "dès $650" (`mapPinLayer`
`#setUnits`, `pin.units`; `.lkp-pin__units` in globals.css; the pin's
aria-label says "3 unités, dès $650"). Not chosen: a stack of tag edges
behind the tag, and stack + badge.

## No browser geocoding on the listing page (2026-12-02)

Google Maps billing (account "My Billing Account", project "My First
Project"): November cost £15.10, nearly all Geocoding (13,887 calls, 10,000
free a month); the free allowance ran out on 27 Nov and by 29 Nov it was
~1,100 Geocoding calls and ~1,000 map loads a day (~£4/day). The cause was
`/listings/[id]`: a listing with no stored coordinate (459 of 1,364 public
listings) mounted `PropertyMap`, whose cascade geocoded in the visitor's
browser on every view — 908 such views that day against 1,128 calls. These
are the listings the engine's name-checked cascade had already failed to
place, so the browser mostly landed on the same commune fallback anyway.

Now `lib/listingZone.js` `approximateZone` (server-side, passed as a prop so
the quartier table stays out of the page bundle) gives the quartier's checked
point with an 800 m circle, else the commune centre with the radius
`/listings` scatters that commune over (`scatterRadiusMeters`, zoom 13 when
over 1 km), drawn by `ListingPinMap` without jitter; the caption says
"à l'échelle de la commune". No commune → no map, "Emplacement non précisé
par l'agent" (24 listings on 2026-12-02, city only). On that date: 0 quartier
zones, 435 commune zones. `PropertyMap` is no longer used by the detail page.
Remaining Google calls in the browser: the Maps JS load itself (Dynamic Maps,
also 10,000 free a month) and `/listings` map's opening-view geocode of a
named commune/quartier (cached per tab). Tests:
`web/tests/unit/listing-zone.test.js`, `mobile-performance.test.js`.

