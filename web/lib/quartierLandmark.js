/**
 * The quartier keeps a place name; directions go to the reference
 * (root CLAUDE.md, "The quartier keeps a quartier"). The engine has applied
 * this to WhatsApp listings since 2026-11-03 (services/locations.js
 * readsAsLandmark / tidyListingLocation); the website's listing forms saved
 * whatever "Autre…" received, and on 2026-12-03 five live cards printed a
 * sentence or a street as their place ("Terminus,non loin de entrée
 * terminus…", "avenue luapula galacidamo").
 *
 * The same test as the engine — longer than 25 characters, more than three
 * words, or a direction word — only for a text that is not an official
 * quartier or alias (web/lib/data/kinshasa-gazetteer.json: "Hôpital" and
 * "Révolution" are real quartiers of Gombe). LANDMARK_KEY_WORDS is the
 * engine's list: change one, change the other
 * (tests/unit/quartier-landmark.test.js compares them).
 *
 * Nothing is invented and nothing is dropped: a short place name before the
 * first comma stays the quartier ("Terminus, non loin de…" → "Terminus"), the
 * rest joins the reference in the agent's own words.
 */
import gazetteer from './data/kinshasa-gazetteer.json';

export const LANDMARK_KEY_WORDS = new Set([
  'av', 'ave', 'avenue', 'rue', 'route', 'bd', 'boulevard', 'blvd', 'croisement', 'arret', 'ref', 'reference',
  'maison', 'communale', 'eglise', 'marche', 'station', 'hopital', 'maternite', 'clinique', 'pharmacie',
  'pres', 'vers', 'derriere', 'devant', 'face', 'cote', 'entree', 'sur', 'apres', 'avant', 'non', 'loin',
  'immeuble', 'residence', 'hotel', 'universite', 'stade', 'rond', 'point', 'pont', 'entre',
]);

const REFERENCE_MAX = 160;

export function placeKey(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[-'’/.,;:()_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

let knownPlaces = null;
function isKnownPlace(text) {
  if (!knownPlaces) {
    knownPlaces = new Set();
    for (const entry of gazetteer) {
      for (const name of [entry.commune, ...(entry.quartiers || []), ...(entry.aliases || [])]) {
        const key = placeKey(typeof name === 'string' ? name : name?.name);
        if (key) knownPlaces.add(key);
      }
    }
  }
  return knownPlaces.has(placeKey(text));
}

/** A landmark or directions rather than a quartier's name (the engine's rule). */
export function readsAsLandmark(text) {
  const key = placeKey(text);
  if (!key || isKnownPlace(text)) return false;
  const words = key.split(' ');
  return key.length > 25 || words.length > 3 || words.some((word) => LANDMARK_KEY_WORDS.has(word));
}

function joinReference(reference, landmark) {
  const ref = String(reference ?? '').trim();
  const add = String(landmark ?? '').trim();
  if (!add) return ref || null;
  if (!ref) return add.slice(0, REFERENCE_MAX);
  if (placeKey(ref).includes(placeKey(add))) return ref;
  return `${ref} ; ${add}`.slice(0, REFERENCE_MAX);
}

/**
 * @returns {{quartier: string|null, reference: string|null, moved: boolean}}
 */
export function keepQuartierAPlace(quartier, reference) {
  const q = String(quartier ?? '').trim();
  // Untouched: the reference goes back exactly as given (undefined = "not in
  // the form", which the admin editor's patch leaves alone).
  if (!q || !readsAsLandmark(q)) return { quartier: quartier === undefined ? undefined : q || null, reference, moved: false };
  const comma = q.indexOf(',');
  if (comma > 0) {
    const head = q.slice(0, comma).trim();
    const tail = q.slice(comma + 1).trim();
    if (head && tail && !readsAsLandmark(head)) {
      return { quartier: head, reference: joinReference(reference, tail), moved: true };
    }
  }
  return { quartier: null, reference: joinReference(reference, q), moved: true };
}
