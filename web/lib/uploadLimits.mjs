/**
 * The upload ceilings, in ONE file, because three separate layers have to
 * agree on them and a disagreement between them is silent and total:
 *
 *  1. the browser  — pre-flight check, before a single byte is sent;
 *  2. the Server Action — the authoritative validation;
 *  3. next.config.mjs — the transport ceiling Next.js puts on a Server
 *     Action request body.
 *
 * Layer 3 is the one that broke manual submissions. Next.js caps a Server
 * Action body at **1 MB by default**, and this app never configured it. So
 * the action validated photos at 5 MB each while the transport aborted the
 * request at 1 MB with a 413 — *before* any of that validation ran, before
 * `assertAgentSession`, before anything. Production `pm2-error.log` carries
 * the proof ("Body exceeded 1 MB limit.", statusCode 413, two distinct
 * action digests). Since a phone photo is routinely 2-5 MB, every realistic
 * manual submission failed, while WhatsApp intake kept working because it
 * reaches the engine over a plain Express route and never touches a Server
 * Action.
 *
 * It presented as a dead button rather than an error because a 413 is a
 * *transport* failure: the client's `await createListingAction(...)` rejects
 * with a TypeError ("Failed to fetch"), it is not an `{ ok: false }` the
 * caller could show. See the try/catch in CreateListingDialog.
 *
 * **No imports, and nothing server-only, on purpose**: next.config.mjs is
 * loaded by plain Node ESM with no bundler, so it can resolve neither the
 * `@/…` alias nor anything that reaches for `server-only`. The `.mjs`
 * extension is for the same reason — package.json has no `"type": "module"`,
 * so a `.js` file with `export` in it makes Node print a
 * MODULE_TYPELESS_PACKAGE_JSON reparse warning on every single start.
 */

/**
 * Photos per listing. 20 since 2026-10-21 (agents send full albums after
 * launch); the engine keeps the same 20 on WhatsApp (services/listingMedia.js
 * — change one, change the other; the engine's verify-pipeline §63 compares).
 */
export const MAX_LISTING_PHOTOS = 20;

/**
 * One photo. `errors.photoTooLarge` interpolates this figure rather than
 * quoting it, so the message follows the constant.
 *
 * Raised from 5 MB because that is simply below what a current phone
 * produces: a 12-50 MP JPEG straight off an agent's camera roll lands
 * anywhere in 3-10 MB, and the 5 MB cap was rejecting real, ordinary
 * photos as if they were abuse.
 */
export const MAX_LISTING_PHOTO_BYTES = 10 * 1024 * 1024;

/**
 * Every photo in ONE submission, added together — deliberately below
 * MAX_LISTING_PHOTOS × MAX_LISTING_PHOTO_BYTES (100 MB).
 *
 * A per-file cap alone cannot bound the request, and the request is what
 * has a ceiling. 40 MB carries a genuine full set — the browser shrinks each
 * photo to ~200-400 KB first (lib/photoShrink.js), so twenty fit many times
 * over, and a set the phone could not shrink still gets ten at 4 MB or four
 * at the full 10 MB each. Allowing the arithmetic maximum instead would mean buffering
 * 100 MB of multipart in the Node process (Next.js holds the whole body in
 * memory, then copies each file again for the Storage upload) and asking a
 * Kinshasa mobile connection to keep one request alive for all of it. Over
 * the budget the browser says so and names the real total, instead of
 * sending a request that would 413 silently.
 *
 * Raising this raises the transport ceiling with it (see below) — but check
 * ecosystem.config.js's `max_memory_restart` at the same time. An upload
 * that pushes the process past that cap is killed mid-request, which takes
 * every other agent's in-flight upload with it.
 */
export const MAX_UPLOAD_TOTAL_BYTES = 40 * 1024 * 1024;

/** Agent profile photo — one file, its own form, its own action. */
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

/**
 * Headroom over MAX_UPLOAD_TOTAL_BYTES for everything else in the same
 * multipart body: the text fields, the multipart boundaries and part
 * headers, and the React Server Action envelope. Generous on purpose — the
 * client-side cap is the one an agent should ever meet.
 */
const BODY_OVERHEAD_BYTES = 1024 * 1024;

/**
 * What next.config.mjs feeds `experimental.serverActions.bodySizeLimit`.
 * Expressed in bytes rather than a `'21mb'` string so it is derived from
 * MAX_UPLOAD_TOTAL_BYTES arithmetically and cannot drift from it — the
 * whole failure above was two numbers that were supposed to agree and
 * didn't.
 */
export const SERVER_ACTION_BODY_SIZE_LIMIT_BYTES = MAX_UPLOAD_TOTAL_BYTES + BODY_OVERHEAD_BYTES;

/** Bytes → whole megabytes, for user-facing copy. */
export function megabytes(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

/** Sums `size` over a list of File-likes, ignoring anything without one. */
export function totalPhotoBytes(files) {
  return files.reduce((sum, file) => sum + (Number(file?.size) || 0), 0);
}

/**
 * The one validator both the browser and the Server Action run, so the
 * message an agent sees before sending is the same rule that would have
 * rejected the request after sending.
 *
 * Returns `null` when the selection is fine, otherwise `{ key, vars }` —
 * an i18n key plus its interpolation vars, never a finished string: this
 * module is imported by next.config.mjs and must not pull in a dictionary.
 *
 * @param {Array<{size?: number, type?: string}>} files photos being uploaded now
 * @param {{keptCount?: number, allowedTypes?: string[]}} [options]
 *   `keptCount` is the number of already-stored photos being kept (the edit
 *   form), which counts toward MAX_LISTING_PHOTOS but not toward the byte
 *   budget — those are URLs, not uploads.
 * @returns {{key: string, vars?: object}|null}
 */
export function validatePhotoSelection(files, { keptCount = 0, allowedTypes = null } = {}) {
  if (keptCount + files.length > MAX_LISTING_PHOTOS) {
    return { key: 'errors.tooManyPhotos', vars: { max: MAX_LISTING_PHOTOS } };
  }
  for (const file of files) {
    if (allowedTypes && !allowedTypes.includes(file?.type)) {
      return { key: 'errors.unsupportedPhotoFormat' };
    }
    if ((Number(file?.size) || 0) > MAX_LISTING_PHOTO_BYTES) {
      return { key: 'errors.photoTooLarge', vars: { max: megabytes(MAX_LISTING_PHOTO_BYTES) } };
    }
  }
  const total = totalPhotoBytes(files);
  if (total > MAX_UPLOAD_TOTAL_BYTES) {
    return {
      key: 'errors.uploadTooLarge',
      vars: { total: megabytes(total), max: megabytes(MAX_UPLOAD_TOTAL_BYTES) },
    };
  }
  return null;
}

/**
 * Listing videos from the website (2026-11-30). Unlike photos they never
 * travel through a Server Action: the browser uploads each one straight to
 * Supabase Storage with a signed upload URL (lib/listingVideoUpload.js),
 * so none of these figures touch SERVER_ACTION_BODY_SIZE_LIMIT_BYTES.
 *
 * Videos per listing — the engine keeps the same 3 on WhatsApp
 * (services/listingMedia.js MAX_LISTING_VIDEOS; tests/unit/listing-video-upload.test.js
 * compares them — change one, change the other).
 */
export const MAX_LISTING_VIDEOS = 3;

/**
 * One video. 50 MB: Supabase's default per-file ceiling (the bucket sets no
 * limit of its own, checked 2026-11-30), and already several minutes of
 * upload on a Kinshasa 3G connection. A phone's 1-2 minute 1080p clip
 * usually fits; a 4K one does not, and the error says so.
 */
export const MAX_LISTING_VIDEO_BYTES = 50 * 1024 * 1024;

/** Accepted video types → the extension stored in the bucket. */
export const LISTING_VIDEO_TYPES = Object.freeze({
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
});

/** The `accept` attribute for the video picker. */
export const LISTING_VIDEO_ACCEPT = Object.keys(LISTING_VIDEO_TYPES).join(',');

/**
 * A browser sometimes hands over a video with no MIME type (Android file
 * managers, some .mov files). The file name's extension is then the only
 * honest clue; anything else is refused rather than guessed.
 */
export function listingVideoType(file) {
  const type = String(file?.type || '').toLowerCase();
  if (LISTING_VIDEO_TYPES[type]) return type;
  if (type) return null;
  const ext = String(file?.name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (ext === 'mp4' || ext === 'm4v') return 'video/mp4';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'webm') return 'video/webm';
  return null;
}

/**
 * The same rule in the browser (before a byte is sent) and on the server
 * (before an upload URL is signed, and again on save). Returns `null` or
 * `{ key, vars }` like validatePhotoSelection.
 *
 * @param {Array<{size?: number, type?: string, name?: string}>} files videos being added now
 * @param {{keptCount?: number}} [options] videos already on the listing / already uploaded
 */
export function validateVideoSelection(files, { keptCount = 0 } = {}) {
  if (keptCount + files.length > MAX_LISTING_VIDEOS) {
    return { key: 'errors.tooManyVideos', vars: { max: MAX_LISTING_VIDEOS } };
  }
  for (const file of files) {
    if (!listingVideoType(file)) return { key: 'errors.unsupportedVideoFormat' };
    const size = Number(file?.size) || 0;
    if (size <= 0) return { key: 'errors.emptyVideo' };
    if (size > MAX_LISTING_VIDEO_BYTES) {
      return {
        key: 'errors.videoTooLarge',
        vars: { size: megabytes(size), max: megabytes(MAX_LISTING_VIDEO_BYTES) },
      };
    }
  }
  return null;
}
