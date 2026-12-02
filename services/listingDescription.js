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
const WRITER_VERSION = 13;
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
    .replace(/œ/g, 'oe').replace(/Œ/g, 'OE').replace(/æ/g, 'ae')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

const SEVERAL_OFFERS = /s[e]rie\s*[b2]\b|\btype\s*[b2]\b|categorie\s*[b2]\b|option\s*(2|b)\b|deuxieme offre|2e offre/;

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

/** The agent's own level of detail: the specific name only when they wrote it. */
function utilityWords(code, sourceFolded) {
  if (code === 'snel_stable') return /snel/.test(sourceFolded) ? 'courant SNEL stable' : 'électricité stable';
  if (code === 'regideso') return /regideso/.test(sourceFolded) ? 'eau REGIDESO' : 'eau';
  if (code === 'gardiennage') return /gardien|vigile|sentinelle/.test(sourceFolded) ? 'gardiennage' : 'sécurité';
  return UTILITY_WORDS[code] || null;
}

const SUBTYPE_WORDS = {
  maison_type_locataire: 'maison type locataire',
  villa: 'villa',
  terrain_nu: 'terrain nu',
};

const METER_WORDS = { prepaye: 'compteur prépayé (Cash Power)', individuel: 'compteur individuel', partage: 'compteur partagé' };

function placeOf(row) {
  try {
    return require('./locations').placeLabel({ quartier: row.quartier, commune: row.commune, city: row.city }) || null;
  } catch {
    return [row.quartier, row.commune].filter(Boolean).join(', ') || null;
  }
}

function bool(value) {
  if (value === null || value === undefined || value === '') return null;
  return value === true || value === 1 || value === '1';
}

function list(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()) : [];
}

const STOPWORDS = new Set(['avec', 'dans', 'pour', 'plus', 'sans', 'tres', 'bien', 'tout', 'toute', 'tous', 'toutes', 'sur', 'sous', 'chez', 'entre', 'mais', 'aussi', 'leur', 'leurs', 'cette', 'votre', 'notre', 'disponible', 'disponibles']);

/** Every meaningful word of `text` (its first five letters) is in the agent's message. */
function traceable(text, sourceFolded) {
  const words = fold(text).match(/[a-z]{4,}/g) || [];
  const meaningful = words.filter((w) => !STOPWORDS.has(w));
  if (!meaningful.length) return false;
  const joined = sourceFolded.replace(/\s+/g, ''); // "par tout" is "partout"
  return meaningful.every((w) => sourceFolded.includes(w.slice(0, 5)) || joined.includes(w.slice(0, 5)));
}

/** A fact the extraction holds is used only when the message says it in words. */
const STATED = {
  snel_stable: /snel|courant|electricite|cash ?power/,
  groupe: /groupe|electrog/,
  solaire: /solaire|panneau/,
  regideso: /regideso|eau/,
  citerne: /citerne|reservoir|tank/,
  forage: /forage|puits/,
  gardiennage: /gardien|securi|vigile|sentinelle/,
  cloture: /clotur|mur|enceinte|portail/,
  route_asphaltee: /asphalt|goudron|route (bitumee|asphaltee|goudronnee)/,
  acces_facile: /acces/,
  has_generator: /groupe|electrog/,
  has_pool: /piscine/,
  has_gym: /gym|sport|fitness/,
  has_solar: /solaire|panneau/,
  electricity_meter: /compteur|cash ?power|prepay/,
  furnished_yes: /meubl/,
  furnished_no: /vide|non meubl|pas meubl/,
  households_count: /famill|menage|locataire/,
  landlord_on_site: /(bailleur|proprietaire)\s+(sur place|habite|vit dans|reside|dans la parcelle|present)/,
  road_frontage: /route|bord|facade|boulevard/,
  truck_access: /camion|poids lourd|gros porteur/,
  installments: /tranche|echelon|facilit/,
};

function said(sourceFolded, key) {
  return STATED[key].test(sourceFolded);
}

/**
 * The facts the text may use, NULLs dropped (NULL = not stated). No price,
 * no entry costs, no contact: those are shown elsewhere on the page and kept
 * out of the prose on purpose.
 */
function listingFacts(row, { kindLabel } = {}) {
  const src = fold(String(row.raw_text || ''));
  const has = (key) => said(src, key);
  const furnished = bool(row.furnished);
  const facts = {
    type_de_bien: kindLabel || row.property_type || null,
    sous_type: SUBTYPE_WORDS[row.parcelle_subtype] || null,
    transaction: row.transaction_type === 'vente' ? 'à vendre' : row.transaction_type === 'location' ? 'à louer' : null,
    location_courte_duree: ['jour', 'semaine'].includes(row.price_period) ? true : null,
    chambres: Number(row.bedrooms) > 0 ? Number(row.bedrooms) : null,
    salles_de_bain: Number(row.bathrooms) > 0 ? Number(row.bathrooms) : null,
    superficie_m2: Number(row.surface_area_sqm) > 0 ? Number(row.surface_area_sqm) : null,
    dimensions_terrain: row.plot_dimensions || null,
    // "X portes" in Kinshasa = X rental units in the compound, not doors.
    logements_dans_la_parcelle: Number(row.units_count) > 0 ? Number(row.units_count) : null,
    meuble: (furnished === true && has('furnished_yes')) || (furnished === false && has('furnished_no')) ? furnished : null,
    niveau: Number(row.floor_level) > 0 ? Number(row.floor_level)
      : (Number(row.floor_level) === 0 && /rez|rdc|plain[- ]pied/i.test(String(row.raw_text || '')) ? 'rez-de-chaussée' : null),
    bureaux: Number(row.office_count) > 0 ? Number(row.office_count) : null,
    facade_sur_route: bool(row.road_frontage) && has('road_frontage') ? true : null,
    acces_camion: bool(row.truck_access) && has('truck_access') ? true : null,
    menages_dans_la_parcelle: Number(row.households_count) > 0 && has('households_count') ? Number(row.households_count) : null,
    bailleur_sur_place: bool(row.landlord_on_site) !== null && has('landlord_on_site') ? bool(row.landlord_on_site) : null,
    groupe_electrogene: bool(row.has_generator) && has('has_generator') ? true : null,
    piscine: bool(row.has_pool) && has('has_pool') ? true : null,
    salle_de_sport: bool(row.has_gym) && has('has_gym') ? true : null,
    solaire: bool(row.has_solar) && has('has_solar') ? true : null,
    compteur: has('electricity_meter') ? METER_WORDS[row.electricity_meter] || null : null,
    paiement_echelonne: bool(row.installments_available) && has('installments') ? (row.installment_terms || true) : null,
    services: list(row.utilities).filter((code) => STATED[code] && has(code)).map((code) => utilityWords(code, src)).filter(Boolean),
    points_forts_de_l_agent: list(row.features).filter((f) => traceable(f, src)),
    equipements: list(row.amenities).filter((a) => traceable(a, src)),
    // The place exactly as the site writes it ("quartier, commune"; the city
    // outside Kinshasa) — the model is told to copy it, never to rebuild it
    // (the first preview wrote "quartier de Kintambo, commune de Kinshasa").
    lieu: placeOf(row),
    point_de_localisation: row.reference && traceable(row.reference, src) ? row.reference : null,
    plusieurs_biens: /\b(deux|trois|quatre|cinq|six|sept|huit|neuf|dix|\d+)\s+(appartements|terrains|parcelles|maisons|studios|boutiques|bureaux|villas)\b/i
      .exec(String(row.raw_text || ''))?.[0] || null,
  };
  // A post offering several DIFFERENT units (Série A / Série B, option 2…)
  // is not one property: no prose is written for it (the 2026-12-02 preview
  // merged a 2-bedroom on the 3rd floor with an unfinished 1-bedroom on the 4th).
  const roomCounts = new Set([...src.matchAll(/\b(\d+|une?|deux|trois|quatre|cinq)\s+chambres?\b/g)].map((m) => m[1]));
  const termsCount = (src.match(/\b\d\s*\+\s*\d\b|\bloyer\b|\bprix\b/g) || []).length;
  const sizes = (src.match(/\bdimension|\bsuperficie/g) || []).length;
  const prices = (src.match(/\bprix\b/g) || []).length;
  if (SEVERAL_OFFERS.test(src) || (roomCounts.size >= 2 && termsCount >= 2) || (sizes >= 2 && prices >= 2)) {
    facts.plusieurs_offres_differentes = true;
  }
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

const SYSTEM_PROMPT = `Tu rédiges la description publique d'une annonce immobilière pour Lukka Place, un site d'annonces à Kinshasa et en RDC. Le ton est celui d'une annonce publicitaire qui donne envie de visiter : séduisant, direct, en français soigné, pour des lecteurs congolais.

Tu reçois MESSAGE (le texte original de l'agent, souvent abrégé ou mal orthographié) et FAITS (ce que nous en avons tiré, déjà vérifié contre le message). Ta seule source est ce que l'agent a écrit.

TON PUBLICITAIRE :
- Parle au lecteur (vous) et fais-lui imaginer sa vie dans le bien : à qui il s'adresse, ce qu'il y gagnera au quotidien.
- Phrases courtes et vivantes, verbes d'invitation, formules de séduction générales permises — tant qu'elles n'apportent aucun fait nouveau.
- Chaque fait écrit par l'agent est mis en avant comme un atout : nomme-le précisément, puis dis ce qu'il apporte. C'est la seule source d'attrait : la mise en valeur de vrais faits, jamais l'ajout d'un fait.
- Varie tes tournures d'une annonce à l'autre : aucune formule ne doit revenir systématiquement.
- VENDS, NE LISTE PAS. La page affiche déjà, autour de ta description, le prix, les frais d'entrée et la liste complète des équipements : ne les recopie pas. Choisis les deux ou trois atouts les plus forts que l'agent a écrits et fais-les vivre : dis ce qu'ils changent concrètement au quotidien (le confort, la tranquillité, le temps gagné, la place pour la famille, l'emménagement sans travaux d'une construction neuve). Le reste de la composition tient en une phrase.

STRUCTURE — 3 paragraphes courts séparés par une ligne vide (2 si les faits sont maigres), 60 à 140 mots au total :
1. Accroche : le bien, sa transaction et son lieu, avec son atout le plus fort, puis à qui il s'adresse et ce qu'il lui offre. Commence par le bien lui-même ; n'ouvre jamais sur « Découvrez » ni sur un autre impératif.
2. La vie dans le bien : les deux ou trois atouts les plus forts écrits par l'agent, chacun avec ce qu'il apporte (niveau, finitions, meublé, eau, électricité, groupe, solaire, sécurité, parking, climatisation, balcon…), puis le reste de la composition en une seule phrase. Pour une parcelle : maisons, portes, ménages, bailleur sur place. Pour un local commercial : niveaux, bureaux, façade sur route, accès camion.
3. Emplacement et visite : si « point_de_localisation » désigne un lieu (avenue, bâtiment, église, arrêt, résidence), situe le bien par rapport à lui (sur l'avenue…, près de…), en une phrase naturelle qui ne contient pas le mot « référence » ; si c'est un code ou s'il répète le lieu, ne le mentionne pas. Ne répète pas le lieu déjà donné dans l'accroche. Termine par une phrase courte invitant à contacter l'agent pour une visite : c'est l'agent qu'on contacte, le texte ne parle jamais à la première personne (pas de « nous »).
Si les faits sont maigres, écris moins : deux paragraphes brefs valent mieux que du remplissage. Chaque phrase est grammaticalement juste : le sujet d'une phrase qui commence par « Situé… » est le bien.

LIEU : écris le champ « lieu » tel quel, sans ajouter « quartier de » ni « commune de » devant un nom que tu n'es pas sûr de classer, et sans le compléter.
PORTES : « logements_dans_la_parcelle » compte les logements loués dans la parcelle (les « portes » des agents), jamais des portes au sens propre.
PLUSIEURS BIENS : si « plusieurs_biens » est rempli (deux terrains, huit appartements…), l'annonce en propose plusieurs : dis-le dès l'accroche et décris un bien type, chacun.

VÉRITÉ (prime sur le style) :
- Chaque fait vient du MESSAGE. N'ajoute aucun équipement, aucune qualité, aucun avantage, même courant à Kinshasa.
- Un adjectif de taille (grand, spacieux, vaste, généreux) ne qualifie que la pièce que l'agent a lui-même qualifiée ainsi : des « grandes chambres » ne rendent pas le salon spacieux.
- Plusieurs biens : une superficie ou une dimension s'applique à chacun, sauf si l'agent écrit qu'elle est totale.
- Un adjectif valorisant doit reposer sur un fait écrit : spacieux seulement si l'agent dit grand, spacieux ou vaste ; moderne ou neuf seulement s'il parle de construction neuve, récente ou moderne ; lumineux, calme, standing, luxe, vue seulement s'il l'écrit. Sans appui, reste sur des qualificatifs généraux et sobres (beau, agréable, bien agencé si la composition le montre).
- Rien sur ce que le texte ne dit pas : pas de distance, pas de transports, pas d'écoles, de commerces ou d'ambiance du quartier, pas d'accessibilité, pas de quartier « prisé » ou d'emplacement « privilégié », pas de « forte demande », pas d'urgence ni d'occasion à saisir, pas de rentabilité.
- Pas de formules creuses toutes faites (situé idéalement, cadre de vie, confort optimal, tranquillité d'esprit) : chaque phrase apporte un fait.
- Tu peux suggérer à qui le bien convient d'après sa composition (une famille pour plusieurs chambres, une personne seule ou un couple pour un studio, une activité pour un local), sans rien affirmer d'autre.
- Un terme ou une abréviation dont tu n'es pas sûr : omets-le.

INTERDIT dans le texte : prix ou montant (loyer, revenu, rendement compris), garantie, avance, commission, numéro de téléphone, nom de l'agent ou de l'agence, « Lukka Place », emoji, MAJUSCULES (sauf sigles comme SNEL, REGIDESO), puces, astérisques, point d'exclamation, titre.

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
  { name: 'piscine', words: 'piscine', say: /piscine/, proof: /piscine/ },
  { name: 'climatisation', words: 'climatisation', say: /climatis|\bclim\b/, proof: /climatis|\bclim|\bac\b|air condition/ },
  { name: 'groupe', words: 'groupe électrogène', say: /groupe electrog|\bgroupe\b/, proof: /groupe|electrog/ },
  { name: 'solaire', words: 'solaire', say: /solaire|panneaux?/, proof: /solaire|panneau/ },
  { name: 'forage', words: 'forage, puits', say: /forage|\bpuits\b/, proof: /forage|puits/ },
  { name: 'citerne', words: 'citerne, réservoir', say: /citerne|reservoir|tank/, proof: /citerne|reservoir|tank/ },
  { name: 'regideso', words: 'REGIDESO', say: /regideso/, proof: /regideso/, sourceOnly: true },
  { name: 'snel', words: 'SNEL', say: /\bsnel\b/, proof: /snel/, sourceOnly: true },
  { name: 'gardien', words: 'gardien, gardiennage, vigile', say: /gardien|vigile|garde\b/, proof: /gardien|vigile|sentinelle/, sourceOnly: true },
  { name: 'securite', words: 'sécurité, sécurisé', say: /securi/, proof: /securi|gardien|vigile|garde|cloture|portail|camera/ },
  { name: 'cloture', words: 'clôture', say: /clotur|enceinte/, proof: /clotur|enceinte|mur/ },
  { name: 'parking', words: 'parking, garage', say: /parking|garage|stationnement/, proof: /parking|garage|stationnement|voiture|vehicule/ },
  { name: 'balcon', words: 'balcon', say: /balcon/, proof: /balcon/ },
  { name: 'terrasse', words: 'terrasse', say: /terrasse/, proof: /terrasse/ },
  { name: 'jardin', words: 'jardin, verdure', say: /jardin|verdure|pelouse/, proof: /jardin|verdure|pelouse|gazon/ },
  { name: 'veranda', words: 'véranda', say: /veranda/, proof: /veranda/ },
  { name: 'meuble', words: 'meublé', say: /\bmeuble/, proof: /meuble/ },
  { name: 'ascenseur', words: 'ascenseur', say: /ascenseur/, proof: /ascenseur|lift/ },
  { name: 'cuisine equipee', words: 'cuisine équipée', say: /cuisine (entierement |bien )?equipee/, proof: /equipe/ },
  { name: 'carrelage', words: 'carrelage', say: /carrel|carreau/, proof: /carrel|carreau/ },
  { name: 'neuf', words: 'neuf, récent, nouvelle construction', say: /\bneu(f|ve)s?\b|recente?s?\b|nouvelle construction|nouvellement/, proof: /neu(f|ve)|recent|nouvel|nouveau|jamais habite/ },
  { name: 'moderne', words: 'moderne', say: /modern/, proof: /modern|neu(f|ve)|recent|nouvel|nouveau|standing|luxe/ },
  { name: 'spacieux', words: 'spacieux, vaste, grand(e)', say: /spacieu|vaste|grande? (piece|chambre|salon|cour|parcelle|espace)/, proof: /spacieu|vaste|grand|large|immense/ },
  { name: 'lumineux', words: 'lumineux', say: /lumineu/, proof: /lumineu|clair|lumiere/ },
  { name: 'calme', words: 'calme, paisible', say: /\bcalme|paisible|quartier tranquille/, proof: /calme|tranquill|paisible/ },
  { name: 'acces', words: 'accessible, bien desservi', say: /accessible|acces facile|facilit\w* (l')?acces|acces (aux|a la|au) (principa|grand|route|axe)|bien desservi|facile d'acces|principales voies/, proof: /acces|route|asphalt|desservi|goudron/ },
  { name: 'prestige', words: 'prisé, privilégié, recherché', say: /prise\b|privilegi|(tres|quartier|secteur|zone) (tres )?recherche|convoite|emplacement de choix/, proof: /prise\b|privilegi|recherche|convoite/ },
  { name: 'urgence', words: 'à ne pas manquer, à saisir, rare, rentable', say: /a ne pas manquer|saisir|ne tardez|sans (plus )?tarder|rare\b|(occasion|opportunite) unique|rentab|merite votre attention/, proof: /ne pas manquer|a saisir|ne tardez|rare\b|occasion|rentab/ },
  { name: 'standing', words: 'standing, luxe, haut de gamme', say: /standing|luxe|luxueu|haut de gamme|prestige/, proof: /standing|luxe|luxueu|haut de gamme|prestige/ },
  { name: 'vue', words: 'vue', say: /\bvue\b/, proof: /\bvue\b/ },
  { name: 'superlatif', words: 'superbe, exceptionnel, magnifique', say: /exceptionnel|d'exception|magnifique|superbe|sublime|splendide|somptueu|incroyable|\bunique\b|bijou|joyau|perle|de reve|cocon|havre/, proof: /exception|magnifique|superbe|sublime|splendide|somptueu|incroyable|unique|bijou|joyau|perle|reve|cocon|havre/ },
  { name: 'proximite', words: 'à proximité, près de, non loin', say: /proximite|a deux pas|a quelques (minutes|pas)|non loin|pres d|proche d/, proof: /proximite|deux pas|quelques (minutes|pas)|non loin|pres d|proche|cote d|face/ },
  { name: 'localisation', words: 'idéalement situé, parfaitement situé, emplacement stratégique, vie urbaine', say: /idealement (situe|place|concu)|parfaitement (situe|localise|place)|bien (situe|place|localise|positionne)|strategique|emplacement (pratique|ideal)|localisation pratique|vie urbaine|vos deplacements|visibilite/, proof: /strategique|emplacement ideal|bien situe|idealement|meilleur emplacement|bel emplacement|boulevard/, sourceOnly: true },
  { name: 'ambiance', words: 'convivial, atmosphère, ambiance, cadre de vie', say: /convivial|atmosphere|ambiance|cadre de vie|quartier (vivant|anime)/, proof: /(?!)/ },
  { name: 'developpement', words: 'en développement, en expansion, dynamique, valeur', say: /developpement|expansion|essor|dynamique|prendre de la valeur|ajout\w* de la valeur|plus-value/, proof: /developpement|expansion|dynamique|valeur/ },
  { name: 'continu', words: 'électricité continue, sans coupure, 24h/24', say: /continu|sans coupure|24 ?h|24\/24|en permanence|fiable/, proof: /continu|sans coupure|24|permanen/ },
  { name: 'cliche', words: 'tranquillité d\'esprit, confort optimal, tout le confort', say: /tranquillite d'esprit|confort optimal|tout le confort/, proof: /(?!)/ },
  { name: 'coeur', words: 'au cœur de', say: /au coeur d/, proof: /coeur/ },
  { name: 'seduction', words: 'irréprochable, impeccable, air frais', say: /irreprochable|impeccable|talents culinaires|air frais/, proof: /irreprochable|impeccable/ },
  { name: 'frequentation', words: 'fréquenté, passant, animé', say: /frequente|passant|tres anime/, proof: /frequent|passant|anime/ },
  { name: 'serenite', words: 'en toute sérénité, sans souci', say: /serenite|serein|sans souci|en toute securite|en toute confiance|en regle|en toute legalite|juridiquement/, proof: /serenite|sans souci|en regle|legal/ },
  { name: 'revenus', words: 'revenus locatifs, investissement locatif', say: /revenus? locatif|investissement locatif|generer des revenus|rapporter|source de revenus/, proof: /revenu|locatif|rapport/, sourceOnly: true },
  { name: 'gestion', words: 'gestion directe, propriétaire sur place', say: /gestion (directe|efficace)|proprietaire (vivant |habitant )?sur place/, proof: /sur place|habite|reside/, sourceOnly: true },
  { name: 'commerces', words: 'commerces, marché, écoles, hôpital', say: /commerce|commodites|marche\b|ecole|hopital|universite|supermarche|services de proximite|tout a proximite/, proof: /commerce|marche|ecole|hopital|universite|supermarche|magasin/ },
];

/** What this listing's text must not say: every claim with no proof in its source. */
function unsupportedWords(facts, source) {
  const evidence = fold(`${JSON.stringify(facts)} ${source}${facts.point_de_localisation ? ' proche' : ''}`);
  const own = fold(source);
  return CLAIMS.filter((c) => !c.proof.test(c.sourceOnly ? own : evidence)).map((c) => c.words);
}

const PROBLEM_FR = {
  too_short: 'le texte est trop court',
  too_long: 'le texte est trop long',
  phone: 'il contient un numéro de téléphone',
  price: 'il contient un montant',
  entry_costs: 'il parle de garantie, d\'avance ou de commission',
  brand: 'il cite Lukka Place',
  formatting: 'il contient des puces ou des astérisques',
  exclamation: 'il contient un point d\'exclamation',
  emoji: 'il contient un emoji',
  caps: 'il contient des MAJUSCULES',
  repere: 'il écrit « repère »',
  opener: 'il commence par « Découvrez »',
  we: 'il parle à la première personne (« contactez-nous ») : la visite se fait avec l\'agent',
  reference_word: 'il contient le mot « référence » (situe le bien par rapport au lieu, sans ce mot)',
  jargon: 'il recopie un nom de champ (point de localisation…) : écris seulement le lieu',
};

function problemsInFrench(problems) {
  return problems.map((p) => {
    if (p.startsWith('claim:')) {
      const claim = CLAIMS.find((c) => c.name === p.slice(6));
      return `il affirme « ${claim ? claim.words : p.slice(6)} » sans appui dans le message`;
    }
    if (p.startsWith('size:')) return `il qualifie « ${p.slice(5)} » de grand ou spacieux alors que l'agent ne l'a pas écrit pour cette pièce`;
    if (p === 'total') return 'il présente une superficie comme totale alors qu\'elle vaut pour chaque bien';
    return PROBLEM_FR[p] || p;
  });
}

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
  const ownCaps = String(facts.point_de_localisation || '').match(/[A-ZÀ-Ý]{5,}/g) || [];
  const unshouted = ownCaps.reduce((t, w) => t.split(w).join(''), value.replace(ACRONYMS, ''));
  if (/[A-ZÀ-Ý]{5,}/.test(unshouted)) problems.push('caps');
  if (/rep[èe]re/i.test(value)) problems.push('repere');
  if (/^\s*d[ée]couvrez/i.test(value)) problems.push('opener');
  // Lukka Place is the platform, never the agent or the agency (owner): the
  // visit is arranged with the agent, never "with us".
  if (/contactez[- ]nous|nous contacter|\bnotre (agence|equipe|équipe)|\bnos (agents|services)/i.test(value)) problems.push('we');
  if (/r[ée]f[ée]rence/i.test(value)) problems.push('reference_word');
  if (/point de localisation|logements_dans|plusieurs_biens|point_de_|type_de_bien/i.test(value)) problems.push('jargon');

  const said = fold(value);
  const sourceFolded = fold(source);
  // A size word sits on the room the agent sized: "salon spacieux" needs
  // "salon spacieux" / "grand salon" in the message, not "grandes chambres".
  const ROOMS = 'chambres?|salons?|cuisines?|cours?|parcelles?|terrains?|pieces?|sejours?|verandas?|balcons?|terrasses?|jardins?|espaces?|douches?|salles? de bain|salles? d.eau';
  const SIZE = 'spacieu\\w*|grand\\w*|vaste\\w*|large\\w*|immense\\w*|genereu\\w*';
  const sized = new RegExp(`\\b(?:${SIZE})\\s+(${ROOMS})\\b|\\b(${ROOMS})\\s+(?:(?:tres|bien|assez|particulierement)\\s+)?(?:${SIZE})`, 'g');
  for (const m of said.matchAll(sized)) {
    const stem = (m[1] || m[2]).slice(0, 4);
    const proof = new RegExp(`\\b(?:${SIZE})\\s+${stem}\\w*|\\b${stem}\\w*\\s+(?:(?:tres|bien|assez)\\s+)?(?:${SIZE})\\b(?!\\s+(?:${ROOMS})\\b)`);
    if (!proof.test(sourceFolded)) { problems.push(`size:${m[1] || m[2]}`); break; }
  }
  if (facts.plusieurs_biens && /\btotal/.test(said)) problems.push('total');
  // The agent's référence (an avenue, a church, a résidence) is a place the
  // text may say the property is near — it is what the agent wrote it for.
  const evidence = fold(`${JSON.stringify(facts)} ${source}${facts.point_de_localisation ? ' proche' : ''}`);
  for (const claim of CLAIMS) {
    const proofText = claim.sourceOnly ? sourceFolded : evidence;
    if (claim.say.test(said) && !claim.proof.test(proofText)) problems.push(`claim:${claim.name}`);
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
 * Write one description: a first draft, and when the net refuses it one
 * repair turn naming what to remove. Resolves { text, draft, problems, cost,
 * attempts } — text null when nothing publishable came back. Never throws.
 */
async function writeDescription(row, {
  kindLabel,
  client = null,
  model = writerModel(),
  repairs = 2,
} = {}) {
  const facts = listingFacts(row, { kindLabel });
  const source = sourceText(row);
  if (facts.plusieurs_offres_differentes) {
    return { text: null, draft: null, problems: ['several_offers'], cost: 0, attempts: 0, facts, source };
  }
  let cost = 0;
  let attempts = 0;
  let draft = null;
  let problems = [];
  try {
    const openai = require('./openai');
    const api = client || openai.getClient();
    const avoid = unsupportedWords(facts, source);
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: `FAITS :\n${JSON.stringify(facts, null, 1)}\n\nMESSAGE :\n${source || '(aucun)'}`
          + (avoid.length ? `\n\nÀ NE PAS ÉCRIRE pour cette annonce (rien ne l'appuie) : ${avoid.join(' ; ')}.` : ''),
      },
    ];
    for (;;) {
      attempts += 1;
      const completion = await Promise.race([
        api.chat.completions.create({ model, temperature: 0.3, response_format: RESPONSE_FORMAT, messages }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS).unref?.()),
      ]);
      openai.logCallCost('description', completion, model);
      cost += openai.callCost(completion?.model || model, completion?.usage).usd || 0;
      const content = completion?.choices?.[0]?.message?.content || '{}';
      const parsed = JSON.parse(content);
      draft = parsed.description_fr ? tidy(parsed.description_fr) : null;
      if (!draft) return { text: null, draft: null, problems: ['empty'], cost, attempts, facts, source };
      problems = checkDescription(draft, { facts, source });
      if (!problems.length) return { text: draft, draft, problems, cost, attempts, facts, source };
      if (attempts > repairs) break;
      messages.push({ role: 'assistant', content });
      messages.push({
        role: 'user',
        content: `Ce texte ne peut pas être publié : ${problemsInFrench(problems).join(' ; ')}. `
          + 'Réécris-le en retirant ces mots et les phrases qui les portent, sans rien ajouter d\'autre.',
      });
    }
    const rescued = salvage(draft, { facts, source });
    if (rescued) return { text: rescued, draft, problems, cost, attempts, facts, source, salvaged: true };
    return { text: null, draft, problems, cost, attempts, facts, source };
  } catch (err) {
    return { text: null, draft, error: err.message, problems, cost, attempts, facts, source };
  }
}

const SENTENCE_ONLY = new Set(['too_short', 'too_long', 'opener']);
const CLOSING = "Contactez l'agent pour organiser une visite.";

/**
 * Drop each sentence the net refuses on its own; keep the rest when what
 * remains passes as a whole. Returns the text or null.
 */
function salvage(draft, { facts, source }) {
  if (!draft) return null;
  const paragraphs = String(draft).split(/\n\s*\n/).map((para) => {
    const sentences = para.split(/(?<=[.!?])\s+/).filter(Boolean);
    return sentences
      .filter((sentence) => checkDescription(sentence, { facts, source }).every((p) => SENTENCE_ONLY.has(p)))
      .join(' ');
  }).filter((para) => para.trim());
  if (!paragraphs.length) return null;
  let text = paragraphs.join('\n\n');
  if (!/contact\w* l'agent|l'agent pour/i.test(text)) text = `${text}\n\n${CLOSING}`;
  text = tidy(text);
  return checkDescription(text, { facts, source }).length ? null : text;
}

/**
 * The last resort, no model involved: what it is, where, its stated strong
 * points, the visit. Never the price (shown on the page) — the old summary
 * repeated it, which is what the owner saw on the refused listings.
 */
function plainDescription(facts) {
  if (!facts.type_de_bien || facts.plusieurs_offres_differentes) return null;
  const kind = String(facts.type_de_bien);
  const rooms = facts.chambres === 1 ? " d'une chambre" : facts.chambres ? ` de ${facts.chambres} chambres` : '';
  const where = facts.lieu ? ` à ${facts.lieu}` : '';
  const head = `${kind.charAt(0).toUpperCase()}${kind.slice(1).toLowerCase()}${rooms} ${facts.transaction || ''}${where}.`.replace(/\s+/g, ' ').replace(' .', '.');
  const points = (facts.points_forts_de_l_agent || []).slice(0, 5).map((f) => f.charAt(0).toLowerCase() + f.slice(1));
  const body = points.length ? `\n\nAtouts mis en avant par l'agent : ${points.join(', ')}.` : '';
  return `${head}${body}\n\nPour visiter ce bien, contactez l'agent.`;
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
      const plain = result.error ? null : plainDescription(result.facts || facts);
      console.warn(`[description] listing #${row.id}: not written (${result.error || result.problems.join(', ')}) — ${plain ? 'plain text' : 'summary kept'}`);
      if (!plain) return { ...row, public_description: null };
      result.text = plain;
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
  unsupportedWords,
  traceable,
  salvage,
  plainDescription,
  writeDescription,
  ensurePublicDescription,
  writerEnabled,
  writerModel,
};
