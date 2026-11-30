import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LISTING_VIDEO_ACCEPT,
  MAX_LISTING_VIDEOS,
  MAX_LISTING_VIDEO_BYTES,
  listingVideoType,
  megabytes,
  validateVideoSelection,
} from '@/lib/uploadLimits.mjs';
import { parseStagedVideoPath, stagingFolder } from '@/lib/listingVideoUpload';
import { setListingVideos, getOwnListingVideos } from '@/lib/agentListings';
import { fieldsFromForm } from '@/lib/offlineDrafts';
import { calls, enqueue, normalizeSql, reset } from '../support/fakePool.js';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf8');
const UUID = '0b7c2a4e-1f3d-4c5b-9a8e-7d6f5e4c3b2a';

beforeEach(() => reset());

test('website videos are capped like WhatsApp ones (engine services/listingMedia.js)', () => {
  const engine = fs.readFileSync(path.join(webRoot, '..', 'services', 'listingMedia.js'), 'utf8');
  const engineMax = Number(engine.match(/MAX_LISTING_VIDEOS = [^\n]*\|\| (\d+)/)?.[1]);
  assert.equal(MAX_LISTING_VIDEOS, engineMax);
  assert.ok(MAX_LISTING_VIDEOS >= 1 && MAX_LISTING_VIDEOS <= 3);
});

test('MP4, MOV and WebM are accepted; a missing type falls back to the extension only', () => {
  assert.equal(LISTING_VIDEO_ACCEPT, 'video/mp4,video/quicktime,video/webm');
  assert.equal(listingVideoType({ type: 'video/mp4' }), 'video/mp4');
  assert.equal(listingVideoType({ type: 'video/quicktime' }), 'video/quicktime');
  assert.equal(listingVideoType({ type: 'video/webm' }), 'video/webm');
  assert.equal(listingVideoType({ type: '', name: 'VISITE.MOV' }), 'video/quicktime');
  assert.equal(listingVideoType({ type: '', name: 'clip.mp4' }), 'video/mp4');
  assert.equal(listingVideoType({ type: '', name: 'clip.avi' }), null);
  // A stated type that is not ours is refused, whatever the name says.
  assert.equal(listingVideoType({ type: 'image/jpeg', name: 'x.mp4' }), null);
});

test('validateVideoSelection: format, size, count — each with its own message key', () => {
  const ok = { type: 'video/mp4', size: 10 * 1024 * 1024 };
  assert.equal(validateVideoSelection([ok]), null);
  assert.equal(validateVideoSelection([{ type: 'video/quicktime', size: MAX_LISTING_VIDEO_BYTES }]), null);

  assert.deepEqual(validateVideoSelection([{ type: 'video/x-msvideo', size: 10 }]), { key: 'errors.unsupportedVideoFormat' });
  assert.deepEqual(validateVideoSelection([{ type: 'video/mp4', size: 0 }]), { key: 'errors.emptyVideo' });

  const big = MAX_LISTING_VIDEO_BYTES + 1024 * 1024;
  assert.deepEqual(validateVideoSelection([{ type: 'video/mp4', size: big }]), {
    key: 'errors.videoTooLarge',
    vars: { size: megabytes(big), max: megabytes(MAX_LISTING_VIDEO_BYTES) },
  });

  const tooMany = Array.from({ length: MAX_LISTING_VIDEOS + 1 }, () => ok);
  assert.deepEqual(validateVideoSelection(tooMany), { key: 'errors.tooManyVideos', vars: { max: MAX_LISTING_VIDEOS } });
  // Videos already on the listing count toward the cap.
  assert.deepEqual(validateVideoSelection([ok], { keptCount: MAX_LISTING_VIDEOS }), {
    key: 'errors.tooManyVideos',
    vars: { max: MAX_LISTING_VIDEOS },
  });
});

test('a staged path is adopted only from the signed-in agent\'s own folder', () => {
  assert.equal(stagingFolder(42), 'agent-uploads/42');
  assert.deepEqual(parseStagedVideoPath(42, `agent-uploads/42/${UUID}.mp4`), {
    id: UUID,
    ext: 'mp4',
    path: `agent-uploads/42/${UUID}.mp4`,
    posterPath: `agent-uploads/42/${UUID}_poster.jpg`,
  });
  assert.ok(parseStagedVideoPath(42, `agent-uploads/42/${UUID}.mov`));
  assert.ok(parseStagedVideoPath(42, `agent-uploads/42/${UUID}.webm`));

  for (const bad of [
    `agent-uploads/43/${UUID}.mp4`, // another agent
    `agent-uploads/4/${UUID}.mp4`,
    `agent-uploads/42/../43/${UUID}.mp4`,
    `properties/9/whatsapp_abc.mp4`,
    `agent-uploads/42/${UUID}.exe`,
    `agent-uploads/42/${UUID}_poster.jpg`,
    `agent-uploads/42/not-a-uuid.mp4`,
    `/agent-uploads/42/${UUID}.mp4`,
    '',
    null,
  ]) {
    assert.equal(parseStagedVideoPath(42, bad), null, String(bad));
  }
  assert.equal(parseStagedVideoPath(0, `agent-uploads/0/${UUID}.mp4`), null);
});

test('properties.videos is written in the WhatsApp shape, scoped to the agent, NULL when empty', async () => {
  enqueue([]);
  await setListingVideos(7, 99, [
    { url: 'https://x.supabase.co/storage/v1/object/public/Property_images/properties/99/agent_video_a.mp4', poster: null },
    { url: 'javascript:alert(1)' },
  ]);
  const sql = normalizeSql(calls[0].text);
  assert.match(sql, /UPDATE properties SET videos = \$1::jsonb/);
  assert.match(sql, /WHERE id = \$2 AND agent_id = \$3/);
  assert.deepEqual(JSON.parse(calls[0].values[0]), [
    { url: 'https://x.supabase.co/storage/v1/object/public/Property_images/properties/99/agent_video_a.mp4', poster: null },
  ]);
  assert.deepEqual(calls[0].values.slice(1), [99, 7]);

  enqueue([]);
  await setListingVideos(7, 99, []);
  assert.equal(calls[1].values[0], null);

  enqueue([]);
  assert.equal(await getOwnListingVideos(7, 99), null);
  assert.match(normalizeSql(calls[2].text), /p\.agent_id = \$2/);
});

test('a staged object lands next to WhatsApp media, with the cover name the gallery skips', () => {
  const source = read('lib/listingVideoUpload.js');
  assert.match(source, /properties\/\$\{propertyId\}\/agent_video_\$\{staged\.id\}/);
  assert.match(source, /\$\{base\}_poster\.jpg/);
  // The cover is recognised as a cover, not offered as a photo.
  assert.match('properties/9/agent_video_x_poster.jpg', /_poster\.jpe?g(\?|$)/i);
});

test('the video never rides in the form body: the picker\'s file input has no name', () => {
  const picker = read('components/ListingVideoPicker.js');
  const fileInput = picker.match(/<input type="file"[^>]*>/)?.[0];
  assert.ok(fileInput, 'file input found');
  assert.doesNotMatch(fileInput, /\bname=/);
  assert.match(picker, /name="video_paths"/);
  assert.match(picker, /name="existing_videos"/);
  // Progress needs XHR; fetch has no upload progress.
  assert.match(picker, /xhr\.upload\.onprogress/);
});

test('both listing forms mount the picker and wait for its uploads', () => {
  for (const file of ['components/CreateListingDialog.js', 'components/AgentListingEditor.js']) {
    const source = read(file);
    assert.match(source, /<ListingVideoPicker/, file);
    assert.match(source, /videoState\.busy \|\| videoState\.failed/, file);
  }
  const actions = read('app/compte/agent/actions.js');
  assert.match(actions, /export async function requestListingVideoUploadsAction/);
  // Called by both createListingAction and updateListingAction.
  assert.equal((actions.match(/= stagedVideoPathsFromForm\(t, formData, agentId/g) || []).length, 2);
});

test('offline drafts never keep video fields', () => {
  const form = { tagName: 'FORM' };
  const original = globalThis.FormData;
  globalThis.FormData = class {
    entries() {
      return [
        ['title', 'Villa'],
        ['video_paths', `agent-uploads/1/${UUID}.mp4`],
        ['existing_videos', 'https://x/a.mp4'],
        ['videos_touched', '1'],
      ][Symbol.iterator]();
    }
  };
  try {
    assert.deepEqual(fieldsFromForm(form), { title: 'Villa' });
  } finally {
    globalThis.FormData = original;
  }
});

test('every video message exists in French and English with the same placeholders', () => {
  const fr = JSON.parse(read('lib/i18n/fr.json'));
  const en = JSON.parse(read('lib/i18n/en.json'));
  const errorKeys = ['tooManyVideos', 'unsupportedVideoFormat', 'emptyVideo', 'videoTooLarge', 'videoUploadFailed', 'videoStillUploading', 'videoFailedRemoveOrRetry'];
  for (const key of errorKeys) {
    assert.ok(fr.errors[key] && en.errors[key], key);
  }
  assert.match(fr.errors.videoTooLarge, /\{size\}.*\{max\}/);
  assert.match(fr.agent.editor.videoHint, /\{max\}.*\{count\}/);
  assert.doesNotMatch(fr.agent.editor.videoHint, /50/, 'the cap is interpolated, never typed');
});
