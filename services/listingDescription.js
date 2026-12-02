/**
 * services/listingDescription.js — the public description of a WhatsApp
 * listing, written as estate-agent prose (2026-12-02, owner request).
 *
 * WHY
 * The public description used to be `summary_fr`: the one sentence the
 * intake reads back to the agent for confirmation. Measured on production
 * 2026-12-02: 1,337 live listings, median description 90 characters, 69 %
 * under 120 — "Appartement de 2 chambres à louer à Lingwala, quartier
 * Macadam, pour 550$/mois." The real detail (nouvelle construction,
 * groupe électrogène, 3e niveau…) sat in `features`, unseen by Google and
 * barely by customers. The owner asked for Rightmove-style descriptions:
 * an attractive opening, the property, then its comforts and its place.
 *
 * WHAT IS DIFFERENT FROM LONDON
 * A London description sells the Tube station. In Kinshasa what a renter
 * weighs is water (REGIDESO, forage, citerne), electricity (SNEL, groupe,
 * solaire, compteur prépayé), security (gardien, clôture), parking and the
 * road. So the comforts paragraph is built around those, and the place is
 * only what the agent wrote: quartier, commune, the agent's référence or
 * avenue. No distances, no "proche des commerces", no ambiance — we have
 * no data for any of it, and an invented one is a lie a visitor checks.
 *
 * HOW IT STAYS TRUE
 *   - Input is the listing's facts AFTER the agent's corrections plus the
 *     agent's original message. Facts win when the two disagree.
 *   - The prompt holds rules, never example sentences (CLAUDE.md: the model
 *     copies pasteable phrases onto listings).
 *   - `checkDescription` is a deterministic net under the model: no price,
 *     phone, agent name, Lukka Place, caps, emoji or asterisk, and every
 *     comfort or flattering adjective must have its evidence in the source
 *     (CLAIMS). A text that fails is not published; the old sentence is.
 *
 * WHEN IT RUNS
 * `ensurePublicDescription` is called by syncListingToPostgres before it
 * opens a transaction. The text is kept on the SQLite row with a hash of the
 * facts it was written from; a re-sync with the same facts reuses it, a
 * correction (rooms, commune, features…) writes it again. Price is not in
 * the text, so a price change costs nothing. Never throws: any failure
 * leaves `public_description` null and the sync publishes `summary_fr`.
 *
 * Env (read at call time):
 *   LISTING_DESCRIPTION_WRITER=off    no new model call (stored texts still used)
 *   LISTING_DESCRIPTION_MODEL         default gpt-4o
 */

const crypto = require('crypto');

/** Bump when the prompt or the facts change shape: every listing is rewritten on its next sync. */
const WRITER_VERSION = 1;
const DEFAULT_MODEL = 'gpt-4o';
const MIN_CHARS = 80;
const MAX_CHARS = 1400;
const TIMEOUT_MS = 30000;

function writerEnabled() {
  return String(process.env.LISTING_DESCRIPTION_WRITER || '').trim().toLowerCase() !== 'off';
}

function writerModel() {
  return String(process.env.LISTING_DESCRIPTION_MODEL || '').trim() || DEFAULT_MODEL;
}

/** Lower-case, accents removed — for evidence matching only. */
function fold(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

const UTILITY_WORDS = {
  snel_stable: 'courant SNEL stable',
  groupe: 'groupe électrogène',
  solaire: 'énergie solaire',
  regideso: 'eau REGIDESO',
  citerne: 'citerne d\'eau',
  forage: 'forage',
  gardiennage: 'gardiennage',
  cloture: 'parcelle clôturée',
  route_asphaltee: 'route asphaltée',
  acces_facile: 'accès facile',
};

const SUBTYPE_WORDS = {
  maison_type_locataire: 'maison type locataire',
  villa: 'villa',
  terrain_nu: 'terrain nu',
};

const METER_WORDS = { prepaye: 'compteur prépayé (Cash Power)', individuel: 'compteur individuel', partage: 'compteur partagé' };

function bool(value) {
  if (value === null || value === undefined || value === '') return null;
  return value === true || value === 1 || value === '1';
}

function list(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()) : [];
}

/**
 * The facts the text may use, NULLs dropped (NULL = not stated). No price,
 * no entry costs, no contact: those are shown elsewhere on the page and kept
 * out of the prose on purpose.
 */
function listingFacts(row, { kindLabel } = {}) {
  const facts = {
    type_de_bien: kindLabel || row.property_type || null,
    sous_type: SUBTYPE_WORDS[row.parcelle_subtype] || null,
    transaction: row.transaction_type === 'vente' ? 'à vendre' : row.transaction_type === 'location' ? 'à louer' : null,
    location_courte_duree: ['jour', 'semaine'].includes(row.price_period) ? true : null,
    chambres: Number(row.bedrooms) > 0 ? Number(row.bedrooms) : null,
    salles_de_bain: Number(row.bathrooms) > 0 ? Number(row.bathrooms) : null,
    superficie_m2: Number(row.surface_area_sqm) > 0 ? Number(row.surface_area_sqm) : null,
    dimensions_terrain: row.plot_dimensions || null,
    nombre_de_portes: Number(row.units_count) > 0 ? Number(row.units_count) : null,
    meuble: bool(row.furnished),
    niveau: Number.isInteger(Number(row.floor_level)) && row.floor_level !== null && row.floor_level !== undefined
      ? Number(row.floor_level) : null,
    bureaux: Number(row.office_count) > 0 ? Number(row.office_count) : null,
    facade_sur_route: bool(row.road_frontage),
    acces_camion: bool(row.truck_access),
    menages_dans_la_parcelle: Number(row.households_count) > 0 ? Number(row.households_count) : null,
    bailleur_sur_place: bool(row.landlord_on_site),
    groupe_electrogene: bool(row.has_generator) ? true : null,
    piscine: bool(row.has_pool) ? true : null,
    salle_de_sport: bool(row.has_gym) ? true : null,
    solaire: bool(row.has_solar) ? true : null,
    compteur: METER_WORDS[row.electricity_meter] || null,
    paiement_echelonne: bool(row.installments_available) ? (row.installment_terms || true) : null,
    services: list(row.utilities).map((code) => UTILITY_WORDS[code]).filter(Boolean),
    points_forts_de_l_agent: list(row.features),
    equipements: list(row.amenities),
    quartier: row.quartier || null,
    commune: row.commune || null,
    ville: row.city || null,
    reference_de_l_agent: row.reference || null,
  };
  for (const [key, value] of Object.entries(facts)) {
    if (value === null || value === undefined || (Array.isArray(value) && !value.length)) delete facts[key];
  }
  return facts;
}

/** The agent's own words, minus phone numbers and amounts (they never reach the prose). */
function sourceText(row) {
  return String(row.raw_text || '')
    .replace(/\+?\d[\d\s.-]{7,}\d/g, ' ')
    .replace(/(\$|€)\s?\d[\d\s.,]*|\d[\d\s.,]*\s?(\$|€|(usd|fc|cdf|eur|dollars?|francs?)\b)/gi, ' ')
    .trim()
    .slice(0, 4000);
}

function factsHash(facts, source) {
  return crypto
    .createHash('sha1')
    .update(JSON.stringify({ v: WRITER_VERSION, facts, source }))
    .digest('hex');
}

const SYSTEM_PROMPT = `Tu rédiges la description publique d'une annonce immobilière pour Lukka Place, un site d'annonces à Kinshasa et en RDC. Le style est celui des grands portails immobiliers britanniques : une accroche attrayante, puis le bien, son confort, son emplacement — en français soigné, pour des lecteurs congolais.

Tu reçois FAITS (corrigés par l'agent, ils font foi) et MESSAGE (le texte original de l'agent, souvent abrégé ou mal orthographié). En cas de désaccord, FAITS l'emporte.

STRUCTURE — 2 à 4 paragraphes courts séparés par une ligne vide, 60 à 170 mots au total :
1. Accroche : ce qu'est le bien, sa transaction et son emplacement (quartier puis commune). Ton chaleureux et valorisant.
2. Le bien : composition (chambres, salon, cuisine, salles de bain, toilette visiteurs…), niveau, superficie ou dimensions, meublé, finitions — avec les détails précis de l'agent. Pour une parcelle : maisons, portes, ménages, bailleur sur place. Pour un local commercial : niveaux, bureaux, façade sur route, accès camion.
3. Confort et services, seulement s'ils sont écrits : eau, électricité, groupe, solaire, compteur, sécurité, clôture, parking, climatisation, route. Omets ce paragraphe s'il n'y a rien.
4. Emplacement et visite : le quartier et la commune, et la référence de l'agent (avenue, bâtiment, lieu connu) telle qu'il l'a écrite. Termine ce dernier paragraphe par une phrase invitant à contacter l'agent pour organiser une visite.
Si les faits sont maigres, écris moins : deux paragraphes brefs valent mieux que du remplissage.

VÉRITÉ (prime sur le style) :
- Chaque élément vient de FAITS ou du MESSAGE. N'ajoute aucun équipement, aucune qualité, aucun avantage, même courant à Kinshasa.
- Un adjectif valorisant doit reposer sur un fait écrit : spacieux seulement si l'agent dit grand, spacieux ou vaste ; moderne ou neuf seulement s'il parle de construction neuve, récente ou moderne ; lumineux, calme, standing, luxe, vue seulement s'il l'écrit. Sans appui, reste sur des qualificatifs généraux et sobres (beau, agréable, bien agencé si la composition le montre).
- Rien sur ce que le texte ne dit pas : pas de distance, pas de transports, pas d'écoles, de commerces ou d'ambiance du quartier, pas de « forte demande », pas d'urgence.
- Tu peux suggérer à qui le bien convient d'après sa composition (une famille pour plusieurs chambres, une personne seule ou un couple pour un studio, une activité pour un local), sans rien affirmer d'autre.
- Un terme ou une abréviation dont tu n'es pas sûr : omets-le.

INTERDIT dans le texte : prix ou montant, garantie, avance, commission, numéro de téléphone, nom de l'agent ou de l'agence, « Lukka Place », emoji, MAJUSCULES (sauf sigles comme SNEL, REGIDESO), puces, astérisques, point d'exclamation, titre.

Écris « référence », jamais « repère ». Corrige l'orthographe et les abréviations de l'agent (3ch → 3 chambres, sdb → salle de bain). Le lieu s'écrit « quartier, commune ».

Si les faits ne décrivent pas un bien, réponds description_fr = null.`;

const RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'lukka_listing_description',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['description_fr'],
      properties: {
        description_fr: { type: ['string', 'null'] },
      },
    },
  },
};

/**
 * A claim the prose may make only when its evidence is in the source.
 * `say` matches the description, `proof` the folded source (facts + message).
 */
const CLAIMS = [
  { name: 'piscine', say: /piscine/, proof: /piscine/ },
  { name: 'climatisation', say: /climatis|\bclim\b/, proof: /climatis|\bclim|\bac\b|air condition/ },
  { name: 'groupe', say: /groupe electrog|\bgroupe\b/, proof: /groupe|electrog/ },
  { name: 'solaire', say: /solaire|panneaux?/, proof: /solaire|panneau/ },
  { name: 'forage', say: /forage|\bpuits\b/, proof: /forage|puits/ },
  { name: 'citerne', say: /citerne|reservoir|tank/, proof: /citerne|reservoir|tank/ },
  { name: 'regideso', say: /regideso/, proof: /regideso/ },
  { name: 'snel', say: /\bsnel\b/, proof: /snel/ },
  { name: 'gardien', say: /gardien|vigile|garde\b/, proof: /gardien|vigile|garde|securi/ },
  { name: 'securite', say: /securi/, proof: /securi|gardien|vigile|garde|cloture|portail|camera/ },
  { name: 'cloture', say: /clotur|enceinte/, proof: /clotur|enceinte|mur/ },
  { name: 'parking', say: /parking|garage|stationnement/, proof: /parking|garage|stationnement|voiture|vehicule/ },
  { name: 'balcon', say: /balcon/, proof: /balcon/ },
  { name: 'terrasse', say: /terrasse/, proof: /terrasse/ },
  { name: 'jardin', say: /jardin|verdure|pelouse/, proof: /jardin|verdure|pelouse|gazon/ },
  { name: 'veranda', say: /veranda/, proof: /veranda/ },
  { name: 'meuble', say: /\bmeuble/, proof: /meuble/ },
  { name: 'ascenseur', say: /ascenseur/, proof: /ascenseur|lift/ },
  { name: 'cuisine equipee', say: /cuisine (entierement |bien )?equipee/, proof: /equipe/ },
  { name: 'carrelage', say: /carrel|carreau/, proof: /carrel|carreau/ },
  { name: 'neuf', say: /\bneu(f|ve)s?\b|recente?s?\b|nouvelle construction|nouvellement/, proof: /neu(f|ve)|recent|nouvel|nouveau|jamais habite/ },
  { name: 'moderne', say: /modern/, proof: /modern|neu(f|ve)|recent|nouvel|nouveau|standing|luxe/ },
  { name: 'spacieux', say: /spacieu|vaste|grande? (piece|chambre|salon|cour|parcelle|espace)/, proof: /spacieu|vaste|grand|large|immense/ },
  { name: 'lumineux', say: /lumineu/, proof: /lumineu|clair|lumiere/ },
  { name: 'calme', say: /\bcalme|tranquill|paisible/, proof: /calme|tranquill|paisible/ },
  { name: 'standing', say: /standing|luxe|luxueu|haut de gamme|prestige/, proof: /standing|luxe|luxueu|haut de gamme|prestige/ },
  { name: 'vue', say: /\bvue\b/, proof: /\bvue\b/ },
  { name: 'superlatif', say: /exceptionnel|magnifique|superbe|sublime|splendide|somptueu|incroyable/, proof: /exceptionnel|magnifique|superbe|sublime|splendide|somptueu|incroyable/ },
  { name: 'proximite', say: /proximite|a deux pas|a quelques (minutes|pas)|non loin|pres d|proche d/, proof: /proximite|deux pas|quelques (minutes|pas)|non loin|pres d|proche|cote d|face/ },
  { name: 'commerces', say: /commerce|marche\b|ecole|hopital|universite|supermarche/, proof: /commerce|marche|ecole|hopital|universite|supermarche|magasin/ },
];

const ACRONYMS = /\b(SNEL|REGIDESO|RDC|R\+\d+)\b/g;

/**
 * The deterministic net. Returns the list of problems; empty = publishable.
 */
function checkDescription(text, { facts = {}, source = '' } = {}) {
  const problems = [];
  const value = String(text || '').trim();
  if (value.length < MIN_CHARS) problems.push('too_short');
  if (value.length > MAX_CHARS) problems.push('too_long');
  if (/\+?\d[\d\s.-]{7,}\d/.test(value)) problems.push('phone');
  if (/\d[\d\s.,]*\s?(\$|€|(usd|fc|cdf|eur|dollars?|francs?)\b)|\$\s?\d/i.test(value)) problems.push('price');
  if (/garantie|avance|commission/i.test(value)) problems.push('entry_costs');
  if (/lukka/i.test(value)) problems.push('brand');
  if (/[*•]|^\s*-\s/m.test(value)) problems.push('formatting');
  if (/!/.test(value)) problems.push('exclamation');
  if (/\p{Extended_Pictographic}/u.test(value)) problems.push('emoji');
  if (/[A-ZÀ-Ý]{5,}/.test(value.replace(ACRONYMS, ''))) problems.push('caps');
  if (/rep[èe]re/i.test(value)) problems.push('repere');

  const said = fold(value);
  // The agent's référence (an avenue, a church, a résidence) is a place the
  // text may say the property is near — it is what the agent wrote it for.
  const evidence = fold(`${JSON.stringify(facts)} ${source}${facts.reference_de_l_agent ? ' proche' : ''}`);
  for (const claim of CLAIMS) {
    if (claim.say.test(said) && !claim.proof.test(evidence)) problems.push(`claim:${claim.name}`);
  }
  return problems;
}

/** tidy whitespace: single spaces inside a paragraph, one blank line between. */
function tidy(text) {
  return String(text || '')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n');
}

/**
 * One model call. Resolves { text, problems, cost } or { text: null, error }.
 * Never throws.
 */
async function writeDescription(row, {
  kindLabel,
  client = null,
  model = writerModel(),
} = {}) {
  const facts = listingFacts(row, { kindLabel });
  const source = sourceText(row);
  try {
    const openai = require('./openai');
    const api = client || openai.getClient();
    const completion = await Promise.race([
      api.chat.completions.create({
        model,
        temperature: 0.4,
        response_format: RESPONSE_FORMAT,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: `FAITS :\n${JSON.stringify(facts, null, 1)}\n\nMESSAGE :\n${source || '(aucun)'}` },
        ],
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS).unref?.()),
    ]);
    openai.logCallCost('description', completion, model);
    const cost = openai.callCost(completion?.model || model, completion?.usage).usd;
    const parsed = JSON.parse(completion?.choices?.[0]?.message?.content || '{}');
    const text = parsed.description_fr ? tidy(parsed.description_fr) : null;
    if (!text) return { text: null, problems: ['empty'], cost, facts, source };
    const problems = checkDescription(text, { facts, source });
    return { text: problems.length ? null : text, draft: text, problems, cost, facts, source };
  } catch (err) {
    return { text: null, error: err.message, problems: [], cost: null, facts, source };
  }
}

function saveToSqlite(id, text, hash) {
  const { db } = require('./db');
  db.prepare(
    `UPDATE listings SET public_description = ?, public_description_hash = ?,
       public_description_at = datetime('now') WHERE id = ?`,
  ).run(text, hash, id);
}

/**
 * The row with `public_description` set to text written from its CURRENT
 * facts, or null (stale and not rewritten, writer off, or rejected). Never
 * throws; never makes a call when the stored text is current.
 *
 * @returns {Promise<Object>} a shallow copy of row
 */
async function ensurePublicDescription(row, { kindLabel, client = null, save = saveToSqlite, force = false } = {}) {
  if (!row) return row;
  try {
    const facts = listingFacts(row, { kindLabel });
    const hash = factsHash(facts, sourceText(row));
    if (!force && row.public_description && row.public_description_hash === hash) {
      return { ...row, public_description: row.public_description };
    }
    if (!writerEnabled()) return { ...row, public_description: null };

    const result = await writeDescription(row, { kindLabel, client });
    if (!result.text) {
      console.warn(`[description] listing #${row.id}: not written (${result.error || result.problems.join(', ')}) — summary kept`);
      return { ...row, public_description: null };
    }
    try {
      if (row.id) save(row.id, result.text, hash);
    } catch (err) {
      console.error(`[description] listing #${row.id}: could not store the text: ${err.message}`);
    }
    return { ...row, public_description: result.text, public_description_hash: hash };
  } catch (err) {
    console.error(`[description] listing #${row?.id}: ${err.message}`);
    return { ...row, public_description: null };
  }
}

module.exports = {
  WRITER_VERSION,
  SYSTEM_PROMPT,
  CLAIMS,
  listingFacts,
  sourceText,
  factsHash,
  checkDescription,
  writeDescription,
  ensurePublicDescription,
  writerEnabled,
  writerModel,
};
