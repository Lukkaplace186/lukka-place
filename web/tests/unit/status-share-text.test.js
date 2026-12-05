import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildStatusBatchText, statusShareText } from '../../lib/statusShareText.js';

// "Statut du jour" used to share images with no text, so a Status carried no
// link (1 visitor from agents' shares in 60 days, 2026-12-05). These pin that
// every share now carries the listing's tagged link.

const url = (id) => `https://lukkaplace.com/listings/${id}?utm_source=wa_status&ref=JONAS01`;

test('one image: the listing’s own caption, link included', () => {
  const caption = `*À louer* Ngaliema\n👉 ${url(12)}`;
  assert.equal(statusShareText([{ caption, title: 'Appartement', statusUrl: url(12) }]), caption);
});

test('one image without a caption falls back to its tagged link', () => {
  assert.equal(statusShareText([{ caption: '', title: 'Maison 3 ch.', statusUrl: url(7) }]), `🏠 Maison 3 ch. : ${url(7)}`);
});

test('several images: one line per listing, each with its own link', () => {
  const text = statusShareText([
    { caption: 'a', title: 'Appartement Gombe', statusUrl: url(1) },
    { caption: 'b', title: '', statusUrl: url(2) },
    { caption: 'c', title: 'Sans lien', statusUrl: '' },
  ]);
  assert.equal(text, `🏠 Appartement Gombe : ${url(1)}\n🏠 ${url(2)}`);
});

test('nothing to link gives an empty text, never an invented one', () => {
  assert.equal(buildStatusBatchText([]), '');
  assert.equal(buildStatusBatchText(null), '');
  assert.equal(statusShareText([{ title: 'x' }, { title: 'y' }]), '');
});

test('the Status share sends the text and copies it; the action supplies wa_status links', () => {
  const component = readFileSync(new URL('../../components/AgentStatusOfTheDay.js', import.meta.url), 'utf8');
  assert.match(component, /statusShareText\(selection\)/);
  assert.match(component, /navigator\.share\(text \? \{ files, text \} : \{ files \}\)/);
  assert.match(component, /clipboard\.writeText/);
  assert.match(component, /caption: kit\.copies\?\.image/);
  const actions = readFileSync(new URL('../../app/compte/agent/shareActions.js', import.meta.url), 'utf8');
  assert.match(actions, /statusUrl: listingPublicUrl\(listing\.id, \{ source: SHARE_SOURCES\.image, ref: refCode \}\)/);
});
