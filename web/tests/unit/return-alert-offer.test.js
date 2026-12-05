import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WA_SHEET_STEPS, sanitizeWaSheetEvent } from '@/lib/waSheetRules';
import { similarAlertQuery } from '@/lib/similarSearch';

/** « Recevoir les nouveaux biens comme celui-ci » on the return card (2026-12-01). */

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('after « Oui, c’est envoyé »: the list with the alert under it, or the alert alone', () => {
  const sheet = read('components/WhatsAppIntentSheet.js');
  assert.match(sheet, /const alertable = Boolean\(similarAlertQuery\(listing\)\)/);
  assert.match(sheet, /setPrompt\(\{ stage: 'alert' \}\)/);
  assert.match(sheet, /prompt\.stage === 'alert' \? \(\s*<ReturnAlertOffer listing=\{listing\} placement=\{placement\} \/>/);
  assert.match(sheet, /dynamic\(\(\) => import\('\.\/ReturnAlertOffer'\), \{ ssr: false \}\)/, 'its own chunk');
  const list = read('components/OtherAgenciesList.js');
  assert.match(list, /<ReturnAlertOffer listing=\{source\} placement=\{placement\} compact \/>/);
});

test('the offer is the listing page’s similar alert, through the same button', () => {
  const offer = read('components/ReturnAlertOffer.js');
  assert.match(offer, /return similarAlertQuery\(listing\)/);
  assert.match(offer, /<QueryAlertButton query=\{query\}/);
  assert.match(offer, /if \(!query\) return null/);
  assert.equal(similarAlertQuery({}), null, 'a listing stating nothing offers nothing');
});

test('shown and tapped are logged', () => {
  assert.ok(WA_SHEET_STEPS.includes('alert_shown') && WA_SHEET_STEPS.includes('alert_tap'));
  assert.equal(sanitizeWaSheetEvent({ step: 'alert_tap', listingId: 3 }).step, 'alert_tap');
  assert.match(read('components/ReturnAlertOffer.js'), /trackWhatsAppSheet\('alert_tap', listing, placement\)/);
});

test('both languages carry the copy', () => {
  for (const lang of ['fr', 'en']) {
    const rp = JSON.parse(read(`lib/i18n/${lang}.json`)).listings.waIntent.returnPrompt;
    for (const k of ['alertTitle', 'alertLead', 'alertButton']) assert.ok(rp[k], `${lang} ${k}`);
  }
});
