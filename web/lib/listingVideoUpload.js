import 'server-only';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import {
  LISTING_VIDEO_TYPES,
  MAX_LISTING_VIDEO_BYTES,
  MAX_LISTING_VIDEOS,
  listingVideoType,
} from './uploadLimits.mjs';

/**
 * Listing videos uploaded from the website (2026-11-30). They end in exactly
 * the structure a WhatsApp video does (engine services/supabaseStorage.js
 * uploadListingVideos): an object under `properties/{id}/` in the same public
 * bucket, an optional `<name>_poster.jpg` cover beside it, and an entry
 * `{url, poster}` in `properties.videos` jsonb. Every reader (listing page
 * gallery, moderation panel, review queue counts, /videos) already reads that
 * column, so a web video shows exactly like a WhatsApp one.
 *
 * What differs is the transport. A phone video is tens of MB and must not go
 * through a Server Action body (web/CLAUDE.md, "A Server Action request body
 * is capped…"), so:
 *
 *  1. `signListingVideoUploads` — the agent's session asks for one signed
 *     upload URL per video (and one for its cover), under a staging folder
 *     that carries the agent's own id: `agent-uploads/{agentId}/{uuid}.{ext}`.
 *     Only the signed URL's token reaches the browser, never a key.
 *  2. The browser PUTs the file straight to Storage, with progress.
 *  3. On save, `adoptStagedVideos` takes only paths under THIS agent's
 *     staging folder (the ownership check — a path from another agent, or
 *     any other path, is refused), checks the stored object's real size and
 *     type, and moves it into `properties/{propertyId}/`.
 *
 * Cover frame: the WhatsApp path cuts one with ffmpeg on the engine. The web
 * has no ffmpeg and no transcoding service, so the BROWSER grabs a frame from
 * the video the agent picked (components/ListingVideoPicker.js) — a real
 * frame of the real video, never an invented picture. A phone that cannot
 * decode the file (an iPhone HEVC .mov on some Android browsers) sends no
 * cover, and the video is stored with `poster: null`, exactly as a WhatsApp
 * video is when ffmpeg is missing.
 */

const BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'Property_images';
const STAGING_ROOT = 'agent-uploads';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EXTENSIONS = [...new Set(Object.values(LISTING_VIDEO_TYPES))];

let client = null;
function getClient() {
  if (!client) {
    client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });
  }
  return client;
}

/** The staging folder of one agent — the whole ownership rule hangs on it. */
export function stagingFolder(agentId) {
  const id = Number(agentId);
  if (!Number.isInteger(id) || id <= 0) throw new Error('Invalid agent id');
  return `${STAGING_ROOT}/${id}`;
}

/**
 * A staged video path this agent may adopt, or null. Pure: the path must be
 * EXACTLY `agent-uploads/{agentId}/{uuid}.{mp4|mov|webm}` — no other folder,
 * no `..`, no other agent's id.
 *
 * @returns {{id: string, ext: string, path: string, posterPath: string}|null}
 */
export function parseStagedVideoPath(agentId, path) {
  let folder;
  try {
    folder = stagingFolder(agentId);
  } catch {
    return null;
  }
  const match = String(path || '').match(new RegExp(`^${folder}/(${UUID})\\.(${EXTENSIONS.join('|')})$`));
  if (!match) return null;
  return { id: match[1], ext: match[2], path: match[0], posterPath: `${folder}/${match[1]}_poster.jpg` };
}

/**
 * One signed upload URL per video (plus one for its cover frame).
 *
 * @param {number} agentId from the verified session
 * @param {Array<{type?: string, name?: string, size?: number}>} files
 * @returns {Promise<Array<{path: string, uploadUrl: string, contentType: string, posterPath: string, posterUploadUrl: string|null}>>}
 */
export async function signListingVideoUploads(agentId, files) {
  const folder = stagingFolder(agentId);
  const storage = getClient().storage.from(BUCKET);
  const out = [];
  for (const file of files) {
    const contentType = listingVideoType(file);
    if (!contentType) throw new Error('Unsupported video type');
    const id = crypto.randomUUID();
    const path = `${folder}/${id}.${LISTING_VIDEO_TYPES[contentType]}`;
    const posterPath = `${folder}/${id}_poster.jpg`;
    // upsert: a retry after a lost response must not 409 on its own object.
    const video = await storage.createSignedUploadUrl(path, { upsert: true });
    if (video.error || !video.data?.signedUrl) {
      throw new Error(`Signed upload URL failed: ${video.error?.message || 'no URL'}`);
    }
    // The cover is optional: no URL for it just means no cover.
    const poster = await storage.createSignedUploadUrl(posterPath, { upsert: true }).catch(() => null);
    out.push({
      path,
      uploadUrl: video.data.signedUrl,
      contentType,
      posterPath,
      posterUploadUrl: poster?.data?.signedUrl || null,
    });
  }
  return out;
}

/** The stored object's size and type, or null when it is not there. */
async function stagedObjectInfo(storage, folder, name) {
  const { data, error } = await storage.list(folder, { search: name, limit: 10 });
  if (error) throw new Error(`Storage list failed: ${error.message}`);
  const entry = (data || []).find((item) => item.name === name);
  if (!entry) return null;
  return {
    size: Number(entry.metadata?.size ?? entry.metadata?.contentLength) || 0,
    mimetype: String(entry.metadata?.mimetype || entry.metadata?.contentType || '').toLowerCase(),
  };
}

/**
 * Moves this agent's staged uploads into the listing's folder and returns
 * the `{url, poster}` entries to store, in the given order. A path that is
 * not this agent's, an object that never arrived, or one over the cap is
 * skipped (and an oversized one deleted), never stored.
 *
 * @param {number} agentId verified session
 * @param {number} propertyId a listing this agent owns (the caller checks)
 * @param {string[]} paths staged paths from the form
 * @returns {Promise<{videos: Array<{url: string, poster: string|null}>, skipped: number}>}
 */
export async function adoptStagedVideos(agentId, propertyId, paths) {
  const storage = getClient().storage.from(BUCKET);
  const folder = stagingFolder(agentId);
  const videos = [];
  let skipped = 0;
  for (const raw of paths.slice(0, MAX_LISTING_VIDEOS)) {
    const staged = parseStagedVideoPath(agentId, raw);
    if (!staged) {
      skipped += 1;
      continue;
    }
    try {
      const info = await stagedObjectInfo(storage, folder, `${staged.id}.${staged.ext}`);
      if (!info || info.size <= 0) {
        skipped += 1;
        continue;
      }
      if (info.size > MAX_LISTING_VIDEO_BYTES || (info.mimetype && !info.mimetype.startsWith('video/'))) {
        await storage.remove([staged.path]).catch(() => {});
        skipped += 1;
        continue;
      }
      const base = `properties/${propertyId}/agent_video_${staged.id}`;
      const target = `${base}.${staged.ext}`;
      const moved = await storage.move(staged.path, target);
      if (moved.error) throw new Error(moved.error.message);
      const url = storage.getPublicUrl(target).data?.publicUrl || null;
      if (!url) throw new Error('no public URL');

      let poster = null;
      const posterInfo = await stagedObjectInfo(storage, folder, `${staged.id}_poster.jpg`).catch(() => null);
      if (posterInfo && posterInfo.size > 0 && posterInfo.size <= 5 * 1024 * 1024) {
        const posterMoved = await storage.move(staged.posterPath, `${base}_poster.jpg`);
        if (!posterMoved.error) poster = storage.getPublicUrl(`${base}_poster.jpg`).data?.publicUrl || null;
      }
      videos.push({ url, poster });
    } catch (err) {
      console.error(`[listingVideoUpload] ${staged.path} → #${propertyId}: ${err.message}`);
      skipped += 1;
    }
  }
  return { videos, skipped };
}
