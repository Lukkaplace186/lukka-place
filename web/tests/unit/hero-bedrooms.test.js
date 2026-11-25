import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HERO_BED_STEPS, heroBedsParams, studioOffered, typeHasBedrooms } from '@/lib/heroBedrooms';
import { bedsRangeLabel } from '@/lib/mapQuickFilters';

/**
 * 2026-11-25: the hero search's "Chambres" row (Studio · 1 · 2 · 3 · 4+).
 * lib/heroBedrooms.js says why each rule is what it is.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('1, 2 and 3 are exact; 4+ is a minimum; nothing chosen sends nothing', () => {
  assert.deepEqual(HERO_BED_STEPS, ['1', '2', '3', '4']);
  assert.deepEqual(heroBedsParams('1'), { beds_min: '1', beds_max: '1' });
  assert.deepEqual(heroBedsParams('3'), { beds_min: '3', beds_max: '3' });
  assert.deepEqual(heroBedsParams('4'), { beds_min: '4', beds_max: '' });
  for (const none of ['', null, undefined, '0', '5', 'studio']) {
    assert.deepEqual(heroBedsParams(none), { beds_min: '', beds_max: '' }, String(none));
  }
});

test('the row hides for land and commercial space, not for homes', () => {
  const facets = [
    { value: 'appartement', group: 'residential', count: 491 },
    { value: 'bureau', group: 'commercial', count: 4 },
    { value: 'boutique', group: 'commercial', count: 3 },
  ];
  for (const type of ['', 'appartement', 'maison', 'parcelle', 'villa', 'studio', 'duplex']) {
    assert.equal(typeHasBedrooms(type, facets), true, type);
  }
  for (const type of ['terrain', 'ferme / terrain agricole', 'commercial', 'bureau', 'boutique']) {
    assert.equal(typeHasBedrooms(type, facets), false, type);
  }
});

test('Studio is offered only when the type list has studios', () => {
  assert.equal(studioOffered([{ value: 'studio', count: 24 }]), true);
  assert.equal(studioOffered([{ value: 'studio', count: 0 }]), false);
  assert.equal(studioOffered([{ value: 'appartement', count: 3 }]), false);
  assert.equal(studioOffered(), false);
});

test('/listings reads an exact count handed over by the hero as one number', () => {
  assert.equal(bedsRangeLabel('2', '2', 'ch'), '2 ch');
  assert.equal(bedsRangeLabel('1', '3', 'ch'), '1 – 3 ch');
});

test('the hero sends the beds params to the count and to /listings, and FR/EN carry the labels', () => {
  const src = read('../../components/SearchBar.js');
  assert.match(src, /beds_min: stagedBeds\.beds_min/);
  assert.match(src, /qs\.set\('beds_min', stagedBeds\.beds_min\)/);
  assert.match(src, /qs\.set\('beds_max', stagedBeds\.beds_max\)/);
  for (const locale of ['fr', 'en']) {
    const search = JSON.parse(read(`../../lib/i18n/${locale}.json`)).home.search;
    for (const key of ['bedrooms', 'studio', 'bedsOrMore']) assert.ok(search[key], `${locale} ${key}`);
    assert.match(search.bedsOrMore, /\{count\}/);
  }
});
