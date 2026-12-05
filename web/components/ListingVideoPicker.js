'use client';

import { useEffect, useRef, useState } from 'react';
import { RotateCw, Video, X } from 'lucide-react';
import { requestListingVideoUploadsAction } from '@/app/compte/agent/actions';
import { useLocale, useT } from '@/lib/i18n/client';
import { ICON_STROKE_WIDTH } from '@/lib/constants';
import {
  LISTING_VIDEO_ACCEPT,
  MAX_LISTING_VIDEOS,
  MAX_LISTING_VIDEO_BYTES,
  listingVideoType,
  megabytes,
  validateVideoSelection,
} from '@/lib/uploadLimits.mjs';

/**
 * Walkthrough videos on the website listing forms (CreateListingDialog,
 * AgentListingEditor) — 2026-11-30.
 *
 * A video goes straight from the phone to Supabase Storage the moment it is
 * picked, never through the listing's Server Action (web/CLAUDE.md, "A
 * Server Action request body is capped…"): the server signs one upload URL
 * per video under the agent's own staging folder
 * (`requestListingVideoUploadsAction`, lib/listingVideoUpload.js), the file
 * is PUT there with an XHR so the agent sees its progress, and the form then
 * only carries the staged path (`video_paths`). Saving moves it into the
 * listing and writes `properties.videos` like a WhatsApp video.
 *
 * The cover frame is cut here, from the agent's own video (a canvas frame
 * ~1 s in), because the website has no ffmpeg. A phone that cannot decode
 * the file sends no cover; the video is still stored, `poster: null`.
 *
 * The file input has NO `name`: the video must never be part of the form
 * body. Hidden inputs carry what the action reads:
 *   `existing_videos` (URLs kept, edit form), `video_paths` (new uploads),
 *   `videos_touched` = 1 once anything changed.
 *
 * @param {{
 *   initialVideos?: Array<{url: string, poster: string|null}>,
 *   onStateChange?: (state: {busy: boolean, failed: boolean}) => void,
 * }} props
 */
export default function ListingVideoPicker({ initialVideos = [], onStateChange }) {
  const t = useT();
  const locale = useLocale();
  // "0,3 Mo" in French, "0.3 MB" in English.
  const sizeLabel = (bytes) => new Intl.NumberFormat(locale === 'en' ? 'en' : 'fr').format(megabytes(bytes));
  const [items, setItems] = useState(() =>
    initialVideos.map((video, index) => ({
      key: `saved:${index}:${video.url}`,
      saved: true,
      url: video.url,
      poster: video.poster || null,
      status: 'done',
    })),
  );
  const [touched, setTouched] = useState(false);
  const [error, setError] = useState('');
  const [preparing, setPreparing] = useState(false);
  const xhrs = useRef(new Map());
  const counter = useRef(0);

  const busy = preparing || items.some((item) => item.status === 'uploading');
  const failed = items.some((item) => item.status === 'error');
  useEffect(() => {
    onStateChange?.({ busy, failed });
  }, [busy, failed, onStateChange]);

  // Abort uploads and free previews when the form goes away.
  useEffect(() => {
    const live = xhrs.current;
    return () => {
      for (const xhr of live.values()) xhr.abort();
    };
  }, []);

  function update(key, patch) {
    setItems((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  }

  // The cover is cut and sent once per video, alongside its upload; the
  // video only counts as ready when both have settled, so a save straight
  // after the bar fills still finds its cover. Its failure changes nothing
  // for the video itself.
  const posters = useRef(new Map());

  function upload(item) {
    update(item.key, { status: 'uploading', progress: 0 });
    if (!posters.current.has(item.key)) {
      posters.current.set(item.key, item.posterUploadUrl ? uploadPoster(item) : Promise.resolve());
    }
    const xhr = new XMLHttpRequest();
    xhrs.current.set(item.key, xhr);
    xhr.open('PUT', item.uploadUrl);
    xhr.setRequestHeader('content-type', item.contentType);
    xhr.setRequestHeader('x-upsert', 'true');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) update(item.key, { progress: Math.min(99, Math.floor((event.loaded / event.total) * 100)) });
    };
    xhr.onload = async () => {
      xhrs.current.delete(item.key);
      if (xhr.status >= 200 && xhr.status < 300) {
        await posters.current.get(item.key);
        update(item.key, { status: 'done', progress: 100 });
      } else {
        console.error('[ListingVideoPicker] upload refused', xhr.status, String(xhr.responseText || '').slice(0, 200));
        update(item.key, { status: 'error' });
      }
    };
    xhr.onerror = () => {
      xhrs.current.delete(item.key);
      update(item.key, { status: 'error' });
    };
    xhr.onabort = () => xhrs.current.delete(item.key);
    xhr.send(item.file);
  }

  async function handlePick(event) {
    const picked = Array.from(event.target.files || []);
    event.target.value = '';
    if (!picked.length) return;
    setError('');

    const problem = validateVideoSelection(picked, { keptCount: items.length });
    if (problem) {
      setError(t(problem.key, problem.vars));
      return;
    }

    setPreparing(true);
    let result;
    try {
      result = await requestListingVideoUploadsAction(
        picked.map((file) => ({ type: listingVideoType(file), name: file.name, size: file.size })),
        items.length,
      );
    } catch (err) {
      console.error('[ListingVideoPicker] signing failed', err);
      result = { ok: false, error: t('errors.videoUploadFailed') };
    } finally {
      setPreparing(false);
    }
    if (!result?.ok) {
      setError(result?.error || t('errors.videoUploadFailed'));
      return;
    }

    const added = picked.map((file, index) => {
      counter.current += 1;
      const target = result.uploads[index];
      return {
        key: `new:${counter.current}`,
        saved: false,
        file,
        name: file.name,
        size: file.size,
        previewUrl: URL.createObjectURL(file),
        path: target.path,
        uploadUrl: target.uploadUrl,
        contentType: target.contentType,
        posterUploadUrl: target.posterUploadUrl,
        status: 'uploading',
        progress: 0,
      };
    });
    setItems((prev) => [...prev, ...added]);
    setTouched(true);
    for (const item of added) upload(item);
  }

  function remove(item) {
    xhrs.current.get(item.key)?.abort();
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    setItems((prev) => prev.filter((other) => other.key !== item.key));
    setTouched(true);
    setError('');
  }

  const full = items.length >= MAX_LISTING_VIDEOS;

  return (
    <div>
      {touched && <input type="hidden" name="videos_touched" value="1" />}
      {items.map((item) =>
        item.saved ? (
          <input key={`in-${item.key}`} type="hidden" name="existing_videos" value={item.url} />
        ) : item.status === 'done' ? (
          <input key={`in-${item.key}`} type="hidden" name="video_paths" value={item.path} />
        ) : null,
      )}

      {items.length > 0 && (
        <ul className="mb-2.5 flex flex-col gap-2">
          {items.map((item) => (
            <li key={item.key} className="flex items-center gap-3 rounded-lg border border-line bg-surface p-2">
              <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-md bg-canvas-deep">
                <video
                  src={item.saved ? item.url : item.previewUrl}
                  poster={item.poster || undefined}
                  preload={item.saved && item.poster ? 'none' : 'metadata'}
                  muted
                  playsInline
                  className="h-full w-full object-cover"
                />
                <span className="absolute bottom-1 left-1 grid h-5 w-5 place-items-center rounded-full bg-black/60 text-white">
                  <Video strokeWidth={2.5} className="h-3 w-3" />
                </span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink">
                  {item.saved ? t('agent.editor.videoOnListing') : item.name}
                </p>
                {item.status === 'uploading' && (
                  <>
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-canvas-alt" aria-hidden="true">
                      <div className="h-full rounded-full bg-blue transition-[width]" style={{ width: `${item.progress || 0}%` }} />
                    </div>
                    <p className="mt-1 text-xs text-ink-45" role="status">
                      {t('agent.editor.videoUploading', { progress: item.progress || 0, size: sizeLabel(item.size) })}
                    </p>
                  </>
                )}
                {item.status === 'done' && !item.saved && (
                  <p className="mt-0.5 text-xs text-success">{t('agent.editor.videoReady')}</p>
                )}
                {item.status === 'error' && (
                  <p className="mt-0.5 text-xs text-danger" role="alert">{t('errors.videoUploadFailed')}</p>
                )}
              </div>
              {item.status === 'error' && (
                <button
                  type="button"
                  onClick={() => upload(item)}
                  aria-label={t('agent.editor.retryVideo')}
                  className="u-press grid h-11 w-11 shrink-0 place-items-center rounded-full text-ink-70 hover:bg-canvas-alt"
                >
                  <RotateCw strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
                </button>
              )}
              <button
                type="button"
                onClick={() => remove(item)}
                aria-label={t('agent.editor.removeVideo')}
                className="u-press grid h-11 w-11 shrink-0 place-items-center rounded-full text-ink-45 hover:bg-canvas-alt hover:text-ink"
              >
                <X strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {!full && (
        <label
          className={`u-press inline-flex h-11 cursor-pointer items-center gap-2 rounded-lg border border-dashed border-line px-4 text-sm font-semibold text-ink-70 hover:bg-canvas-alt ${preparing ? 'pointer-events-none opacity-60' : ''}`}
        >
          <Video strokeWidth={ICON_STROKE_WIDTH} className="h-4 w-4" />
          {preparing ? t('agent.editor.videoPreparing') : t('agent.editor.addVideo')}
          <input type="file" accept={LISTING_VIDEO_ACCEPT} multiple hidden onChange={handlePick} disabled={preparing} />
        </label>
      )}
      <p className="mt-1.5 text-xs text-ink-35">
        {t('agent.editor.videoHint', { max: megabytes(MAX_LISTING_VIDEO_BYTES), count: MAX_LISTING_VIDEOS })}
      </p>
      {error && (
        <p className="mt-1.5 text-xs font-semibold text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * A JPEG frame ~1 s into the agent's own video, drawn by the browser — the
 * website's stand-in for the engine's ffmpeg cover. Null when this phone
 * cannot decode the file, or takes more than 10 s to.
 */
export function captureVideoFrame(file, { maxWidth = 1280, timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    const finish = (blob) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(blob);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.onerror = () => finish(null);
    video.onloadeddata = () => {
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      video.currentTime = duration > 2 ? 1 : duration / 2;
    };
    video.onseeked = () => {
      try {
        const width = video.videoWidth;
        const height = video.videoHeight;
        if (!width || !height) return finish(null);
        const scale = Math.min(1, maxWidth / width);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => finish(blob && blob.size > 0 ? blob : null), 'image/jpeg', 0.8);
      } catch {
        finish(null);
      }
    };
    video.src = url;
  });
}

async function uploadPoster(item) {
  try {
    const blob = await captureVideoFrame(item.file);
    if (!blob) return;
    await fetch(item.posterUploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg', 'x-upsert': 'true' },
      body: blob,
    });
  } catch (err) {
    console.warn('[ListingVideoPicker] cover frame not sent', err);
  }
}
