// The website's listing forms keep a place name in the quartier (2026-12-03):
// five live cards printed a sentence or a street as their place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { LANDMARK_KEY_WORDS, keepQuartierAPlace, readsAsLandmark } from '@/lib/quartierLandmark';

const web = (rel) => readFileSync(path.join(process.cwd(), rel), 'utf8');

test('the real cases from production', () => {
  assert.deepEqual(keepQuartierAPlace('Terminus,non loin de entrée terminus et à proximité de by pass.', 'Hôpital lilas'), {
    quartier: 'Terminus',
    reference: 'Hôpital lilas ; non loin de entrée terminus et à proximité de by pass.',
    moved: true,
  });
  assert.deepEqual(keepQuartierAPlace('Industriel,sur boulevard lumumba', 'à proximité de HJ,sur boulevard lumumba'), {
    quartier: 'Industriel',
    reference: 'à proximité de HJ,sur boulevard lumumba',
    moved: true,
  });
  assert.deepEqual(keepQuartierAPlace("Sur l'avenue de la Révolution", null), {
    quartier: null,
    reference: "Sur l'avenue de la Révolution",
    moved: true,
  });
  assert.deepEqual(keepQuartierAPlace('avenue luapula galacidamo', null), { quartier: null, reference: 'avenue luapula galacidamo', moved: true });
});

test('a real quartier stays, even with a direction word in its name', () => {
  for (const name of ['Hôpital', 'Révolution', 'Place Royale', 'Terminus', 'Macampagne', 'Gare']) {
    assert.equal(readsAsLandmark(name), false, name);
    assert.deepEqual(keepQuartierAPlace(name, 'ref'), { quartier: name, reference: 'ref', moved: false });
  }
  // A form that sent no reference field gets none back (the admin patch skips it).
  assert.equal(keepQuartierAPlace('Gare', undefined).reference, undefined);
  assert.equal(keepQuartierAPlace(null, 'x').quartier, null);
});

test('the direction words are the engine\'s own list', () => {
  const engine = readFileSync(path.join(process.cwd(), '..', 'services', 'locations.js'), 'utf8');
  const block = engine.slice(engine.indexOf('const LANDMARK_KEY_WORDS = new Set(['), engine.indexOf(']);', engine.indexOf('const LANDMARK_KEY_WORDS')));
  const words = [...block.matchAll(/'([a-z]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...LANDMARK_KEY_WORDS].sort(), words);
});

test('every website form that saves a quartier goes through the rule', () => {
  assert.equal(web('app/compte/agent/actions.js').match(/const \{ quartier, reference \} = keepQuartierAPlace\(/g)?.length, 2, 'create and edit');
  assert.match(web('app/admin/listings/createActions.js'), /const \{ quartier, reference \} = keepQuartierAPlace\(/);
  assert.match(web('app/admin/listings/[id]/actions.js'), /keepQuartierAPlace\(quartierIn, referenceIn\)/);
});
