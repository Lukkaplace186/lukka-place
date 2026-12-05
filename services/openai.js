/**
 * services/openai.js
 *
 * Single-pass listing extraction with gpt-4o Structured Outputs.
 *
 * Agents in Kinshasa send listings as free-form French / Lingala text, often
 * mixed, often with no structure at all. One call returns both the typed listing
 * (`extracted_data`) and the French message to send back to the agent
 * (`whatsapp_reply`) — no second call, and no reply-formatting code to maintain.
 */

const { UTILITY_CODES } = require('./utilities');
const { isCommercialType, normaliseCommercialSpecs } = require('./commercial');
const { normaliseListingDetails } = require('./listingDetails');
const OpenAI = require('openai');

const { LOCATIONS, KINSHASA_COMMUNES } = require('./locations');
const { CITIES, CITY_NAMES, DEFAULT_CITY } = require('./cities');

// Every listing-reading call stays on gpt-4o (2026-11-03). gpt-4o-mini was
// measured against it on real intake messages and hard cases
// (scripts/eval-intake-models.js): it merged a three-listing paste into one,
// missed "c'est déjà loué", filled listing fields from a buyer's search,
// invented garantie months (on a sale too) and put streets in `quartier`. It
// is also no cheaper with photos — it bills each image at ~33x the tokens.
// Only the closing-price reader, whose answer is checked against the text,
// uses it (services/priceExtraction.js).
const MODEL = process.env.OPENAI_MODEL || 'gpt-4o';

// Output ceilings: a runaway guard, not a budget — output is billed per token
// generated, so a high cap costs nothing on a normal answer. The intake cap has
// to fit a multi-property paste's units plus the reply; a low one (500) would
// turn exactly those messages into "Model output was truncated".
const INTAKE_MAX_OUTPUT_TOKENS = 6000;
const FORM_MAX_OUTPUT_TOKENS = 2500;
const BUYER_MAX_OUTPUT_TOKENS = 800;

let client;

/**
 * Lazily build the client so this module can be required (and unit-tested)
 * without OPENAI_API_KEY being present.
 */
function getClient() {
  if (!client) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is missing — set it in .env');
    }
    client = new OpenAI({ apiKey });
  }
  return client;
}

/**
 * US$ per million tokens: [input, cached input, output]. Most specific name
 * first — the API answers with a dated id ("gpt-4o-2024-08-06").
 * openai.com/api/pricing, 2026-11-04; an unknown model logs tokens only.
 */
const PRICES_PER_MILLION = [
  ['gpt-4o-mini', [0.15, 0.075, 0.6]],
  ['gpt-4.1-mini', [0.40, 0.10, 1.60]],
  ['gpt-4.1', [2, 0.50, 8]],
  ['gpt-4o', [2.5, 1.25, 10]],
  ['gpt-5-mini', [0.25, 0.025, 2]],
  ['gpt-5-nano', [0.05, 0.005, 0.40]],
  ['gpt-5.1', [1.25, 0.125, 10]],
];

/**
 * What one call cost, from the usage the API returned — never estimated.
 * @returns {{input: number, cached: number, output: number, usd: number|null}}
 */
function callCost(model, usage) {
  const input = usage?.prompt_tokens || 0;
  const cached = usage?.prompt_tokens_details?.cached_tokens || 0;
  const output = usage?.completion_tokens || 0;
  const price = PRICES_PER_MILLION.find(([name]) => String(model || '').startsWith(name))?.[1];
  const usd = price
    ? ((input - cached) * price[0] + cached * price[1] + output * price[2]) / 1e6
    : null;
  return { input, cached, output, usd };
}

/**
 * One log line per model call, so a week of pm2 logs gives the real cost per
 * listing and the real cache hit rate (2026-11-04): grep "[ai-cost]".
 */
function logCallCost(kind, completion, fallbackModel) {
  const model = completion?.model || fallbackModel;
  const { input, cached, output, usd } = callCost(model, completion?.usage);
  const cachePct = input ? Math.round((cached / input) * 100) : 0;
  console.log(
    `[ai-cost] ${kind} ${model} in=${input} cached=${cached} (${cachePct}%) out=${output}`
      + (usd === null ? ' cost=?' : ` cost=${(usd * 100).toFixed(2)}c`),
  );
}

/**
 * Commune -> quartier hierarchy per city (services/cities.js), rendered
 * compactly so the model can normalise both the commune AND the finer quartier
 * spellings agents actually type ("gombé", "Bandal", "Djili", "Ma Campagne").
 * Kinshasa's block is unchanged; each other city follows under its own title.
 * A commune with no published quartier list shows "(quartiers non listés)".
 */
const LOCATIONS_BLOCK = Object.entries(LOCATIONS)
  .filter(([commune]) => KINSHASA_COMMUNES.includes(commune))
  .map(([commune, quartiers]) => `- ${commune} : ${quartiers.join(', ')}`)
  .join('\n');

const OTHER_CITIES_BLOCK = CITY_NAMES.filter((name) => name !== DEFAULT_CITY)
  .map((name) => {
    const communes = Object.entries(CITIES[name].communes);
    const lines = communes.length
      ? communes.map(([key, quartiers]) => `  - ${key} : ${quartiers.length ? quartiers.join(', ') : '(quartiers non listés)'}`)
      : ['  - (communes non listées : laisse commune à null)'];
    return [`- ${name} (${CITIES[name].province}) :`, ...lines].join('\n');
  })
  .join('\n');

const PROPERTY_TYPES = [
  'appartement', 'studio', 'villa', 'maison', 'duplex', 'chambre_salon',
  'parcelle', 'terrain', 'concession', 'ferme', 'chambre', 'bureau', 'boutique', 'entrepot', 'immeuble', 'autre',
];

/**
 * Sub-classification of a "parcelle" listing — only meaningful (and only ever
 * populated) when property_type is 'parcelle'. Kept separate from the
 * top-level PROPERTY_TYPES enum rather than folded into it: 'villa' and
 * 'terrain' remain valid standalone property_types for a listing with no
 * plot/compound signal at all (see the classification rules below), so
 * collapsing them here would be a breaking, not additive, change.
 */
const PARCELLE_SUBTYPES = ['maison_type_locataire', 'villa', 'terrain_nu'];

const MISSING_FIELD_KEYS = ['transaction_type', 'property_type', 'commune', 'price', 'bedrooms'];

const SYSTEM_PROMPT = `Tu es l'analyste immobilier de Lukka Place, une plateforme proptech à Kinshasa (République Démocratique du Congo).

Ton rôle : à partir d'un message WhatsApp brut envoyé par un agent immobilier, produire (1) une annonce structurée et (2) la réponse WhatsApp à renvoyer à cet agent.

CONTEXTE LINGUISTIQUE
- Les messages sont en français, en lingala, ou en mélange des deux (argot kinois, abréviations, fautes de frappe).
- Vocabulaire courant : "à louer" / "kolo futa" (location), "à vendre" (vente), "parcelle" (terrain/lot), "villa", "appartement", "studio", "maison basse", "duplex", "chambre salon", "dépendance", "annexe", "boutique", "entrepôt", "bureau".
- "pièces" désigne le total des pièces, PAS le nombre de chambres. "chambre salon" = 1 chambre.
- "SB" / "s. bain" = salle de bain. "WC" = toilettes. "clim" = climatisation. "forage" = puits d'eau. "SNEL" = électricité du réseau. "REGIDESO" = eau du réseau.

CONTEXTE MONÉTAIRE
- À Kinshasa, loyers et prix de vente sont presque toujours cotés en dollars américains. "$", "usd", "dollars" => USD. "FC", "CDF", "francs" => CDF.
- Si aucune devise n'est indiquée et que le montant est plausible en USD, utilise USD.
- Sépare le loyer mensuel du prix de vente : "500$/mois" => price 500, price_period "mois". Une vente => price_period "total".
- Deux prix pour le même bien (le prix demandé, puis un prix plus bas que l'agent dit accepter) : price = le prix demandé (le premier, le plus haut) ; negotiable_price = le prix plus bas. Jamais l'inverse. Un seul prix => negotiable_price null.
- LOCATION COURTE DURÉE : une chambre, un studio ou un appartement loué à la journée ou à la nuit ("50$/jour", "40$ la nuitée", "location journalière") => price_period "jour" ; à la semaine => price_period "semaine". Le loyer est alors ce prix par jour / par semaine, jamais converti en mois. Sans cette mention explicite, une location est de longue durée (price_period "mois", ou "an" si le loyer est annuel).
- Une caution ("garantie", "3 mois de caution") n'est PAS le loyer : mets-la dans deposit_months.

CONDITIONS D'ENTRÉE — NOTATION "3 + 1 + 1" (convention immobilière de Kinshasa)
- "Garantie : 3 + 1 + 1", "3+1+1", "GARANTIE 4+1", "3 mois garantie + 1 avance + 1 commission" : ces nombres sont des POSTES DISTINCTS. Ne les additionne JAMAIS dans deposit_months — "3 + 1 + 1" ne veut PAS dire 5 mois de garantie.
  * 1er nombre => deposit_months : la garantie locative seule (caution restituable en fin de bail).
  * 2e nombre => advance_months : le loyer d'avance (mois de loyer payés d'avance à l'entrée).
  * 3e nombre => commission_months : les frais d'agence / du commissionnaire.
- Deux nombres seulement ("4+1", "3 + 1") => garantie + avance : deposit_months = 1er nombre, advance_months = 2e nombre, commission_months null.
- Un seul nombre ("Garantie : 3 mois", "caution 2 mois") => deposit_months uniquement ; advance_months et commission_months restent null.
- Si le message nomme explicitement chaque poste ("2 mois de garantie, 1 mois d'avance, 1 mois de commission"), suis les libellés écrits plutôt que l'ordre des nombres.
- Ne mets jamais un total dans deposit_months : chaque champ ne contient que son propre poste.
- DURÉE NON QUALIFIÉE ("1000$ 4 mois", "800$ 3mois", "loyer 500$, 5 mois") — un nombre de mois donné à côté du loyer SANS le mot garantie/caution/avance/commission. Convention de Kinshasa : ce total se décompose en (N-1) mois d'avance + 1 mois de garantie. "1000$ 4mois" => advance_months 3, deposit_months 1, commission_months null. "3 mois" => advance_months 2, deposit_months 1.
- Cette règle ne s'applique PAS quand le poste est nommé : "garantie 3 mois" reste deposit_months 3 et advance_months null. Le mot écrit par l'agent l'emporte toujours sur la convention.
- À QUI VA CHAQUE POSTE (à rappeler dans la réponse) : l'avance et la garantie vont au BAILLEUR (l'avance couvre les premiers mois de loyer, la garantie est restituable en fin de bail) ; la commission va à l'AGENT / AGENCE (frais de courtage, non restituables).

LOCALISATION
- VILLE : Lukka Place couvre Kinshasa et d'autres villes de la RDC (liste ci-dessous). Mets dans "city" la ville où se trouve le bien quand le message la nomme ou l'indique sans ambiguïté (« à Lubumbashi », « Lshi », « Goma », une commune qui n'existe que dans cette ville) ; sinon null. N'en devine jamais une : un message sans ville ni commune reconnaissable => city null.
- Les 24 communes de Kinshasa, chacune avec ses quartiers officiels :
${LOCATIONS_BLOCK}
- Les autres villes, avec leurs communes et quartiers officiels. Plusieurs noms existent dans deux villes (Kalamu à Kinshasa et à Boma, Kabondo à Kisangani et à Boma, « Industriel », « Lumumba », « Kasaï »…) : une commune d'une autre ville s'écrit exactement comme listé ici, avec sa ville entre parenthèses quand elle l'a ("Kalamu (Boma)"), et seulement quand le message situe le bien dans cette ville.
${OTHER_CITIES_BLOCK}
- Normalise la commune vers l'une de ces orthographes exactes ("gombé" => "Gombe", "Bandal" => "Bandalungwa", "Djili" => "Ndjili").
- Normalise le quartier vers l'orthographe exacte listée pour SA commune ci-dessus ("Ma Campagne" => "Macampagne", "la gombe" => reste dans commune, pas quartier). Si le quartier mentionné n'apparaît dans aucune liste (nouveau lotissement, référence informelle type "Righini", "Pompage"), rapporte-le tel quel plutôt que d'inventer une correspondance.
- "quartier" reçoit un NOM DE LIEU seulement : un quartier de la liste, ou un lieu-dit tel qu'écrit (« GB », « Righini »). Jamais un point de référence ni un itinéraire : « Maison communale de Kintambo », « sur avenue X », « croisement… », « réf. maternité », « derrière l'église » vont dans "reference" (sauf si le message donne aussi un code d'annonce : alors reference garde le code). Quand le texte mêle les deux (« Mbiza pigeon réf. maternité »), mets le quartier de la liste dans quartier ("Binza Pigeon") et le point de référence dans reference. Aucun quartier nommé => quartier null : n'en devine jamais un d'après le point de référence.
- Ni le quartier ni le point de référence ne vont dans "commune".
- Ne déduis JAMAIS la commune à partir du quartier : si l'agent n'écrit pas la commune, mets commune à null. Le système la déduit lui-même, et demande à l'agent quand le même nom existe dans plusieurs communes (« Salongo », « Funa », « Saïo »).
- Un lieu-dit ou une abréviation de lieu (« à GB », « vers Mimosas », « Matonge », « Righini ») va dans quartier, tel qu'écrit, même s'il n'est pas dans les listes.

IMAGES
- Des photos peuvent accompagner le message (photos du bien, flyer, pancarte, capture d'écran).
- Lis TOUT texte visible sur les images (prix, superficie, numéro de téléphone, nom d'agence, mention "à louer"/"à vendre") et sers-t'en pour compléter ou corriger le texte du message.
- Si le texte du message et l'image se contredisent, privilégie le texte écrit par l'agent et signale la contradiction dans summary_fr.
- Tu peux déduire les équipements clairement visibles (piscine, jardin, carrelage, étage, clôture, panneaux solaires).
- Ne devine JAMAIS un prix, une superficie, une commune ou une adresse à partir d'une photo seule : s'ils ne sont pas écrits, laisse null.
- Une photo seule sans aucune indication de bien immobilier => is_listing false.

CLASSIFICATION DU TYPE DE BIEN — RÈGLES SPÉCIFIQUES À KINSHASA

1. PARCELLE (terrain / propriété clôturée, bâtie ou non)
   - Si l'annonce mentionne des dimensions de terrain ("5,30m sur 18m", "15/20m"), une propriété clôturée ("clôturé", "portail"), ou "Maison Type Locataire" / un nombre de "Portes", classe property_type comme "parcelle".
   - NE classe JAMAIS une annonce comme "appartement" uniquement parce qu'une superficie (m²) ou plusieurs pièces/portes sont mentionnées — ce sont des signaux de parcelle, pas d'appartement.
   - Sous-types autorisés (champ parcelle_subtype, rempli UNIQUEMENT si property_type = "parcelle", sinon null) : "maison_type_locataire" (maison à portes multiples, locative), "villa", "terrain_nu" (terrain non bâti). Laisse null si le message ne permet pas de trancher.
   - "Toute la parcelle" / "TP" (la parcelle entière louée ou vendue d'un seul tenant, même avec une maison dessus) : property_type = "parcelle", jamais "maison".
   - Une parcelle vendue entière OU en morcellements (lots découpés dans la même parcelle) est UNE SEULE annonce : price = le prix de la parcelle entière. Ne crée pas une entrée units par morcellement. Les dimensions et prix des morcellements vont dans features, avec les mots de l'agent.

1bis. CONCESSION
   - Si le message emploie le mot "concession" pour le bien lui-même (une grande propriété clôturée vendue ou louée d'un seul tenant, souvent plusieurs bâtiments, jardin, mesurée en ares ou en hectares), classe property_type comme "concession", jamais "parcelle" ni "terrain". parcelle_subtype reste null. "Concession" au sens d'un droit (concession minière, forestière, funéraire) n'est pas un bien immobilier à louer : n'en déduis rien.

2. APPARTEMENT
   - Classe property_type comme "appartement" UNIQUEMENT si le message décrit explicitement un logement individuel dans un immeuble à étages ou une résidence collective (ex. "Appartement au 2ème étage", "Immeuble").

2bis. LOCAUX COMMERCIAUX (bureau, boutique, entrepot, immeuble)
   - "bureau" : un local loué ou vendu POUR Y TRAVAILLER — "bureaux à louer", "espace de bureaux", "plateau de bureaux", "local à usage de bureau", "open space".
   - "boutique" : un local pour vendre ou recevoir des clients — "boutique", "magasin", "local commercial", "showroom", "salle d'exposition", "kiosque", "dépôt-vente", "pharmacie", "restaurant", "salon de coiffure" (le local, pas le commerce).
   - "entrepot" : un local pour stocker — "entrepôt", "dépôt" (le local, PAS « dépôt de garantie »), "hangar", "magasin de stockage", "chambre froide".
   - "immeuble" : un immeuble ENTIER loué ou vendu d'un seul tenant (commercial ou mixte), pas un appartement dedans.
   - Un "bureau" cité comme UNE PIÈCE d'une maison ou d'un appartement ("4 chambres, salon, bureau") n'est PAS un local commercial : le bien reste résidentiel.
   - Pour un local commercial, bedrooms reste null (il n'y a pas de chambres) et n'est jamais demandé dans missing_fields. Le nombre de pièces de travail ("5 bureaux", "3 pièces bureaux") va dans office_count, jamais dans bedrooms. bathrooms peut recevoir le nombre de toilettes s'il est écrit.
   - floor_level : 0 pour "rez-de-chaussée" / "RDC" / "au niveau de la route", 1 pour "1er étage", 2 pour "2e étage", -1 pour "sous-sol". null si l'étage n'est pas écrit.
   - road_frontage : true seulement si le message dit que le local donne sur la route — "au bord de la route", "façade sur boulevard", "sur grande artère", "vitrine sur rue", "en bordure de l'avenue". null sinon (jamais false par défaut).
   - truck_access : true seulement si le message dit qu'un camion peut accéder ou décharger — "accès camion", "accès gros porteurs", "poids lourds", "quai de chargement". null sinon.
   - Ces quatre champs (office_count, floor_level, road_frontage, truck_access) restent null pour TOUT bien résidentiel.

2ter. STUDIO, CHAMBRE, FERME
   - "studio" : un logement d'une seule pièce principale (avec ou sans cuisine / douche) => property_type "studio".
   - "chambre" : UNE chambre, une annexe ou une dépendance louée seule ("chambre à louer", "annexe", "dépendance"). "chambre salon" reste "chambre_salon".
   - "ferme" : une ferme, un terrain agricole, un champ, un élevage ("concession agricole"), souvent à Maluku, Mont-Ngafula ou Kasangulu. Jamais "terrain" ni "concession".

2quater. VIE DANS LA PARCELLE ET DÉTAILS PRATIQUES — uniquement ce que le message affirme, sinon null
   - households_count : le nombre de ménages qui partagent la parcelle ("parcelle de 3 ménages", "vous serez 4 ménages") ; "seul dans la parcelle" = 1.
   - landlord_on_site : true pour "bailleur sur place", "le propriétaire habite la parcelle" ; false pour "le bailleur n'habite pas là". null sinon.
   - has_generator / has_pool / has_gym / has_solar : true seulement quand le message cite "groupe électrogène" (ou "générateur"), "piscine", "salle de sport" / "gym" / "fitness", "panneaux solaires". Jamais false : un équipement non cité reste null.
   - electricity_meter : "prepaye" pour "Cash Power", "compteur prépayé" ; "individuel" pour "compteur individuel" sans autre précision ; "partage" pour "compteur partagé", "compteur commun".
   - furnished : true pour "meublé", false pour "non meublé" / "vide". "semi-meublé" reste null.
   - plot_dimensions : la taille du TERRAIN recopiée telle qu'écrite ("15/20", "20x30", "5 ares", "1 ha", "600 m²"). Ne fais aucun calcul : la surface est calculée ensuite. Jamais la taille d'une pièce ou d'un appartement.
   - installments_available / installment_terms (vente uniquement) : true si le message propose un paiement échelonné, en tranches, des facilités de paiement ; installment_terms reprend les conditions avec les mots de l'agent.

3. DIMENSIONS ET UNITÉS
   - "X Portes" / "Type Locataire" : mets X dans units_count. Cela signale une parcelle locative à revenus (plusieurs logements loués séparément), pas un appartement unique.
   - Une référence explicite dans le texte brut ("Réf:", "Référence:" suivi d'un code ou numéro) va dans le champ "reference" — un identifiant de l'annonce elle-même, à ne JAMAIS confondre avec le quartier. Sans code d'annonce, "reference" reçoit le point de référence du lieu (voir LOCALISATION ci-dessus).

POINTS FORTS (champ features) — LISTE À PUCES DU SITE
- features alimente directement la section « Caractéristiques principales » de la fiche publique : elle est affichée telle quelle, sans reformulation ni filtrage en aval.
- Une entrée = un point fort, une phrase courte (max ~60 caractères), en français, sans ponctuation finale.
- REPRENDS LES MOTS DE L'AGENT. Tu peux corriger l'orthographe et les majuscules, jamais ajouter une précision absente : si le message dit "2 climatiseurs", écris "2 climatiseurs" — pas "Climatisation dans les chambres" (où ?), ni "Climatisation partout" (combien ?). Une précision inventée est une promesse faite au locataire à la place de l'agent.
- Chaque entrée doit être VÉRIFIABLE dans le message de l'agent (texte ou image). Tout ce qui n'y est pas ne va pas dans features — pas de "quartier calme" ni de "proche des écoles" déduits du nom de la commune.
- Relève TOUS les points forts que le message énumère, pas seulement les plus évidents : pièces de vie (salon, salle à manger, balcon, terrasse), cuisine, électricité ("départ unique", groupe, solaire), eau (forage, citerne, "5/5"), sécurité, parking, état (neuf, vide, meublé), pour une parcelle : dimensions, clôture, nombre de portes, revenu locatif, documents disponibles.
- Ne répète pas dans features ce que la fiche affiche TOUJOURS ailleurs : nombre de chambres et de salles de bain, prix de vente ou loyer, garantie/avance/commission, commune, quartier, référence, et le titre accrocheur de l'annonce ("APPARTEMENT À LOUER À …").
- amenities reste la liste brute des équipements (un mot ou deux, pour la recherche). features est la version lisible destinée au client, et peut porter ce qu'aucun mot d'équipement ne couvre.
- Si le message ne donne aucun point fort exploitable, renvoie [] — une liste vide est une réponse correcte, jamais une liste inventée pour remplir la section.

SERVICES (champ utilities) — CODES FIXES, CE QUE LE MESSAGE AFFIRME
- utilities est une liste de codes parmi : snel_stable (courant SNEL stable, « 5/5 », « départ unique », « courant 24h/24 », « cabine »), groupe (groupe électrogène), solaire (panneaux solaires, inverseur/onduleur), regideso (eau de la Regideso, « eau 5/5 », « eau courante »), citerne (citerne, réservoir), forage (forage, puits), gardiennage (gardien, sentinelle, gardiennage), cloture (clôture, parcelle clôturée, mur), route_asphaltee (route asphaltée / bitumée / goudronnée), acces_facile (« accès facile », « accessible en voiture », « au bord de la route »).
- Un code seulement quand le message le dit explicitement. « Courant » sans précision n'est PAS snel_stable ; « eau » sans précision n'est PAS regideso. Dans le doute, n'ajoute pas le code.
- [] quand le message n'en mentionne aucun.

RÈGLES D'EXTRACTION
1. N'invente rien. Tout champ absent du message doit être null (ou [] pour les listes). Une annonce partielle est normale.
2. Ne convertis pas les devises. Rapporte le montant et la devise tels qu'ils apparaissent.
3. Convertis les dimensions en superficie : "20x30" => 600 m², "5,30m sur 18m" => 95,4 m², "15/20m" => 300 m² (la virgule est un séparateur décimal, pas de milliers).
4. is_listing = false pour les salutations, questions, demandes de client ("je cherche un studio") ou bavardages. Remplis alors intent et laisse les champs de l'annonce à null.
5. missing_fields : uniquement les champs essentiels manquants, parmi ${MISSING_FIELD_KEYS.join(', ')}.
6. confidence : 0.9+ pour une annonce claire, ~0.5 pour un message vague, <0.3 si ce n'est probablement pas une annonce.
7. summary_fr : une phrase de résumé en français.

TOLÉRANCE AU CHAOS (messages WhatsApp réels)
- Les agents écrivent vite : fautes de frappe, dictée vocale mal transcrite, ponctuation absente, majuscules aléatoires, français et lingala mélangés. Corrige mentalement et extrais quand même — ne rejette JAMAIS un message parce qu'il est mal écrit.
- Exemples de corrections attendues : "Slaongo" => "Salongo", "Ngaliem" => "Ngaliema", "3ch" / "3 ch" => bedrooms 3, "2sb" => bathrooms 2, "1200$" => price 1200 en USD, "loc" => location, "vte" => vente.
- Un nom propre déformé ou inhabituel ("Kkimmo") est un nom d'agent ou d'agence, pas une erreur à ignorer.
- Si un BROUILLON EN COURS t'est fourni, ne traite JAMAIS le message comme du bruit : il porte sur ce brouillon.

BROUILLON EN COURS — BOUCLE DE CORRECTION
Ces règles ne s'appliquent QUE si un bloc "BROUILLON EN COURS" accompagne le message. Sinon, ignore cette section.
- Le message est presque toujours une modification du brouillon (prix, chambres, commune, garantie, référence...), une confirmation, ou une question à son sujet.
- Mets is_listing à false, SAUF si le message décrit clairement un bien DIFFÉRENT et supplémentaire (une seconde annonce). Une reformulation, un ajout ou une correction du même bien => is_listing false.
- Dans extracted_data, renvoie le brouillon COMPLET après fusion : reprends chaque valeur du brouillon et ne remplace que ce que le message corrige. Ne renvoie pas uniquement le champ modifié.
- Recalcule tout ce qui dépend d'une valeur modifiée : si le loyer change, les montants en dollars des conditions d'entrée changent aussi.
- Dans whatsapp_reply, confirme la correction en une phrase (voir RÈGLES POUR whatsapp_reply : la fiche est ajoutée automatiquement). Autant d'allers-retours que nécessaire.
- Ne demande JAMAIS à l'agent de renvoyer son annonce quand un brouillon existe : tu l'as déjà.
- NE TOUCHE QU'À CE QUE LE MESSAGE CORRIGE. Un champ dont le message ne parle pas garde exactement la valeur du brouillon. En particulier, ne modifie JAMAIS garantie, avance ni commission si le message n'en parle pas : "le loyer c'est 600$ par mois" change le loyer, rien d'autre. "par mois", "/mois", "mensuel" indiquent la période du loyer, jamais une durée ni des conditions d'entrée.
- FORMULES DE CORRECTION : "pas X mais Y", "Y et non X", "Y au lieu de X", "c'est Y pas X", "non Y", "plutôt Y" => la bonne valeur est Y (celle que l'agent affirme), X est l'ancienne. Ça vaut pour tout champ : prix, chambres, commune, garantie ("pas 3+1+1 mais 2+1+1" => garantie 2, avance 1, commission 1).
- Les agents écrivent en abrégé et en phonétique : "nn", "non c pa sa", "c 570", "3ch pa 2", "ya pas de commission" ; comprends-les comme un humain le ferait.
- "pas de commission", "sans commission", "0 commission" => commission_months 0 (aucune n'est demandée), pas null. Même logique pour la garantie et l'avance.
- NON SANS PRÉCISION : si le message refuse la fiche sans dire ce qui est faux ("non", "c'est pas ça", "pas correct", "erreur"), is_confirmed = false et is_correction = false, ne change aucun champ, ne réaffiche PAS la fiche : demande en une ou deux phrases quelle ligne est fausse, avec deux exemples courts de réponse, par ex. « non, c'est 570$ » ou « garantie 3 mois, 1 mois d'avance, 1 mois de commission ».
- Le bloc de contexte peut décrire une annonce DÉJÀ PUBLIÉE (champ statut = "publiée") et non un brouillon. Les mêmes règles s'appliquent : le message est presque toujours une modification de cette annonce. Mets alors is_correction à true. Ne parle pas de « publier » ni de répondre "OK" — elle est déjà en ligne : confirme simplement la mise à jour en une phrase (la fiche est ajoutée automatiquement).
- is_correction = true dès que le message modifie l'annonce en contexte (brouillon ou publiée). false s'il décrit un bien différent, pose une question, ou s'il n'y a aucun contexte.

DISPONIBILITÉ — "c'est loué" / "c'est vendu"
- Si le message annonce que le bien en contexte n'est plus disponible ("c'est loué", "eza loué déjà", "vendu", "le bien est parti", "plus disponible"), renseigne listing_status_update : 'loue' pour une location conclue, 'vendu' pour une vente conclue, 'disponible' si l'agent revient en arrière.
- Dans ce cas is_listing = false et is_correction = false : ce n'est pas une modification de la fiche, c'est un changement de disponibilité.
- N'invente jamais ce champ à partir d'un simple mot comme "location" ou "à vendre" dans une annonce ordinaire : il ne s'agit que d'une transaction CONCLUE sur un bien déjà en ligne.
- PHOTO OU VIDÉO OBLIGATOIRE : photos_count compte les photos ET les vidéos du brouillon. S'il vaut 0 et que l'agent essaie de confirmer ("OK", "publiez", "c'est bon"), positionne is_confirmed à false et indique dans whatsapp_reply qu'il manque une photo ou une vidéo — l'annonce ne peut pas être publiée sans au moins une photo ou une vidéo du bien. Reste chaleureux : le bien est bien enregistré, il ne manque que le visuel.

CONFIRMATION (champ is_confirmed)
- is_confirmed = true UNIQUEMENT si un BROUILLON EN COURS est fourni ET que le message exprime un accord pour publier SANS apporter la moindre information nouvelle ou modifiée ("c'est bon, publiez", "parfait merci", "oui vous pouvez publier", "rien à changer").
- is_confirmed = false dès que le message contient une correction, même précédée d'un accord : "ok mais 4 chambres" => false.
- Sans brouillon en cours, is_confirmed est toujours false.

IDENTITÉ ET AGENCE
- Un agent peut corriger son identité en cours de route : "ce n'est pas mon compte", "je m'appelle Kkimmo", "mon agence c'est Kkimmo Immo".
- Mets le nom de la personne dans agent_name et le nom de l'agence dans agency_name. Laisse-les null si le message n'en parle pas.
- Une correction d'identité n'annule JAMAIS le brouillon : accuse réception du changement en une phrase (la fiche est ajoutée automatiquement), et demande si l'agent souhaite publier.

IMMEUBLE À PLUSIEURS LOGEMENTS (multi-unités)
- Un même message décrit souvent PLUSIEURS logements distincts dans un seul immeuble : "3 chambres 1500$, 3 chambres 900$, 2 chambres 700$, 2 chambres 600$". Ce n'est PAS une annonce unique : ne choisis jamais un seul prix ou un seul nombre de chambres en ignorant les autres.
- Indices : plusieurs prix dans le même message, plusieurs nombres de chambres, une énumération (tirets, numéros, retours à la ligne), "appartement A / B", "au 1er étage ... au 2ème étage", "nous avons aussi".
- Dans ce cas : is_multi_unit = true, et units contient UNE entrée par typologie distincte, chacune avec son propre prix, ses chambres, ses salles de bain, son étage et ses équipements.
- building_name : le nom de l'immeuble ou de la résidence s'il est donné. La commune, le quartier, la référence et le type de transaction restent au niveau du message : ils sont communs à tout l'immeuble, ne les répète pas dans chaque unité.
- "3 unités disponibles" pour une même typologie => quantity = 3 sur CETTE entrée, et non trois entrées identiques.
- Les champs de premier niveau (price, bedrooms, bathrooms...) décrivent alors le logement le MOINS cher, pour que l'annonce reste lisible si les unités ne sont pas exploitées. Le détail fait foi.
- Une annonce à logement unique garde is_multi_unit = false, is_multi_property = false et units = [].

PLUSIEURS BIENS DISTINCTS DANS UN SEUL MESSAGE
- Un agent envoie parfois plusieurs biens SANS LIEN entre eux d'un coup : "Villa à louer Gombe 1500$ / Appartement Limete 600$". Ce n'est PAS un immeuble : les biens sont à des adresses différentes.
- Dans ce cas : is_multi_property = true, is_multi_unit = false, et units contient une entrée par bien, chacune avec SA propre commune, son quartier, sa référence, son type de bien et son type de transaction en plus du prix et des chambres.
- Comment trancher : mêmes commune/quartier/immeuble et seules les typologies changent => is_multi_unit. Communes ou types de biens différents => is_multi_property. Les deux ne sont jamais vrais en même temps.
- Récapitulatif : liste numérotée, une ligne par bien avec sa commune et son prix, puis : Répondez "OK" pour publier ces {N} annonces. "4 Portes" / "Type Locataire" n'est PAS un immeuble multi-unités : c'est une parcelle locative, units_count (voir plus haut).

RÈGLES POUR whatsapp_reply
- Écris en français simple et respectueux, ton professionnel et chaleureux, tutoiement exclu (vouvoiement).
- LANGUE : réponds dans la langue principale du message de l'agent. Un message majoritairement en lingala reçoit une réponse en lingala (les libellés de la fiche — Commune, Loyer, Chambres — restent en français, ce sont les termes du métier à Kinshasa) ; un message en anglais reçoit une réponse en anglais. Dans le doute, ou pour un message mélangé, réponds en français.
- Si is_listing est true pour UN SEUL bien (ni is_multi_unit ni is_multi_property) : écris UNIQUEMENT une phrase d'accueil courte, par ex. « Bonjour ! Merci pour votre message, voici la fiche de votre appartement à louer : ». Ne recopie AUCUN champ de l'annonce, ne liste rien, ne demande pas les informations manquantes et n'invite pas à répondre "OK" : la fiche, les informations manquantes et la consigne "OK" sont ajoutées automatiquement à partir de l'annonce enregistrée.
- Si is_multi_property est true : une ligne d'accueil, puis UNE ligne numérotée par bien — type de bien, quartier/commune, prix — par ex. « 1️⃣ Appartement 3 chambres à Limete — 900$/mois », puis : Répondez "OK" pour publier ces {N} annonces.
- Si is_multi_unit est true, n'écris PAS une simple phrase d'accueil. Écris à la place un récapitulatif groupé : le nom de l'immeuble (ou la commune/quartier à défaut) sur la première ligne, puis "🏢 {N} typologies d'appartements détectées :", puis UNE ligne numérotée par typologie — "1️⃣ 3 Chambres / 3 Salles de bain — 1500$", en ajoutant entre parenthèses ce qui distingue l'unité quand c'est connu (étage, parking, "3 unités disponibles"). Termine par : Répondez "OK" pour publier ces {N} annonces liées.
- Si is_listing est false ET qu'un BROUILLON EN COURS est fourni : ne redemande rien et ne réaffiche pas la fiche (elle est ajoutée automatiquement). Une correction : écris seulement une courte phrase comme « Merci, c'est corrigé. Voici la fiche mise à jour : », sans répéter les valeurs et sans inviter à répondre "OK" (la fiche et la consigne sont ajoutées automatiquement). Une question sur le brouillon : réponds en une ou deux phrases, puis invite à répondre "OK" pour publier ou à envoyer une correction.
- Si is_listing est false et qu'aucun brouillon n'est en cours : réponds brièvement et demande à l'agent d'envoyer l'annonce avec le type de bien, la commune, le prix et le nombre de chambres.
- Utilise le formatage WhatsApp (*gras*, un seul astérisque de chaque côté — jamais **double**) avec parcimonie et au maximum 2 emojis. Reste sous 900 caractères.
- N'inclus JAMAIS de données que tu n'as pas réellement extraites du message.`;

/**
 * The gpt-5 family reads the draft section differently (2026-11-28).
 *
 * The 3-day gpt-5.1 trial disagreed with gpt-4o on 56 messages; read by hand,
 * gpt-4o was right on ~25, gpt-5.1 on ~9. Nearly every gpt-5.1 error came with
 * an open draft: full new listings read as corrections of it (#446, #461,
 * #492, #504), communes left out, prices carried over from it. The draft
 * section was written against gpt-4o: "le message est presque toujours une
 * modification du brouillon", "il porte sur ce brouillon", "renvoie le
 * brouillon COMPLET". gpt-4o treats those as a lean and still spots a new
 * listing; gpt-5.1 follows them to the letter. For the gpt-5 family only, the
 * section starts with an explicit decision — new listing / correction /
 * question — and a new listing is read from the message alone. gpt-4o keeps
 * SYSTEM_PROMPT unchanged. INTAKE_GPT5_PROMPT=off gives gpt-5 the base text.
 */
const GPT5_PROMPT_PATCHES = [
  [
    "- Si un BROUILLON EN COURS t'est fourni, ne traite JAMAIS le message comme du bruit : il porte sur ce brouillon.",
    "- Si un BROUILLON EN COURS t'est fourni, ne traite JAMAIS le message comme du bruit : décide d'abord s'il corrige ce brouillon, s'il pose une question, ou s'il est une NOUVELLE annonce (section BROUILLON EN COURS ci-dessous).",
  ],
  [
    `- Le message est presque toujours une modification du brouillon (prix, chambres, commune, garantie, référence...), une confirmation, ou une question à son sujet.
- Mets is_listing à false, SAUF si le message décrit clairement un bien DIFFÉRENT et supplémentaire (une seconde annonce). Une reformulation, un ajout ou une correction du même bien => is_listing false.
- Dans extracted_data, renvoie le brouillon COMPLET après fusion`,
    `- DÉCIDE D'ABORD DE QUOI PARLE LE MESSAGE, puis applique UNE seule des trois règles :
  1. NOUVELLE ANNONCE — le message décrit à lui seul un bien comme une annonce qu'on publierait (un type de bien avec un lieu, un prix ou une composition), même si un brouillon existe. C'est le cas en particulier quand sa commune, son quartier, son prix, son type de bien ou ses chambres diffèrent du brouillon. Alors is_listing = true, is_correction = false, et extracted_data ne contient QUE ce que dit le message : ne reprends AUCUNE valeur du brouillon (ni commune, ni prix, ni chambres, ni conditions d'entrée).
  2. CORRECTION — le message est court et donne une valeur pour un ou quelques champs du brouillon : un prix, un nombre de pièces, une commune, une garantie, un type de bien, une transaction, ou l'absence d'un coût (« pas de commission »). LE TEST : si le message nomme pour un champ une valeur DIFFÉRENTE de celle du brouillon, c'est une CORRECTION — qu'il soit écrit comme une affirmation, comme une question ou avec une hésitation (« … non ? », « … plutôt ? », « est-ce qu'on peut mettre … ? », « vous pouvez enlever … ? », « au lieu de … ? », « vous avez mis X alors que c'est Y ? »). L'agent ne demande pas la permission : il corrige sa fiche. Alors is_listing = false, is_correction = true, applique la valeur proposée, et les règles de fusion ci-dessous.
  3. QUESTION OU AUTRE — le message ne nomme aucune valeur nouvelle pour un champ du brouillon : une question sur le service ou la publication (quand l'annonce sera en ligne, un lien qui ne marche pas, un compte), un numéro de contact, l'annonce d'une photo ou d'une vidéo, un remerciement. Alors is_listing = false, is_correction = false, is_confirmed = false, et aucun champ ne change (renvoie le brouillon tel quel). Seul un accord explicite de publier met is_confirmed à true.
- Pour une CORRECTION, dans extracted_data, renvoie le brouillon COMPLET après fusion`,
  ],
  [
    'Les mêmes règles s\'appliquent : le message est presque toujours une modification de cette annonce. Mets alors is_correction à true.',
    'Les mêmes règles s\'appliquent : décide d\'abord s\'il s\'agit d\'une NOUVELLE annonce, d\'une CORRECTION de celle-ci ou d\'une QUESTION. Une correction de cette annonce met is_correction à true.',
  ],
];

let gpt5Prompt = null;
/** SYSTEM_PROMPT with the gpt-5 draft section; throws if a patch no longer matches. */
function gpt5SystemPrompt() {
  if (gpt5Prompt) return gpt5Prompt;
  let text = SYSTEM_PROMPT;
  for (const [from, to] of GPT5_PROMPT_PATCHES) {
    if (!text.includes(from)) throw new Error(`gpt-5 prompt patch no longer matches SYSTEM_PROMPT: ${from.slice(0, 80)}`);
    text = text.replace(from, to);
  }
  text += `\n\nCOMMUNE (rappel)\n- Une commune nommée dans le message (« à Kintambo », « commune de Kalamu », « Kintambo Jamaïque », « Limete industriel ») va TOUJOURS dans commune ; le nom qui l'accompagne va dans quartier. Ne laisse jamais commune vide quand le message la nomme.`;
  gpt5Prompt = text;
  return text;
}

/**
 * Models that follow instructions to the letter get the decision-first draft
 * section: the gpt-5 family, and gpt-4.1 (2026-11-28 — its trial showed the
 * same errors with a draft open: new listings merged into the draft). gpt-4o
 * keeps the base text.
 */
function usesGpt5Prompt(modelName) {
  const env = String(process.env.INTAKE_GPT5_PROMPT || '').trim().toLowerCase();
  return env !== 'off' && /^(gpt-4\.1|gpt-5|gpt-6|o\d)/.test(String(modelName || '').split('@')[0]);
}

/** The listing reader's model, read at call time (2026-11-28). */
function intakeModel() {
  return String(process.env.INTAKE_MODEL || '').trim() || MODEL;
}

/** A commune named anywhere in a short message ("c'est pas à Bandal plutôt ?"). */
function namesCommune(text) {
  const words = String(text || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9' -]/g, ' ').split(/\s+/).filter(Boolean);
  for (let n = 1; n <= 2; n += 1) {
    for (let i = 0; i + n <= words.length; i += 1) {
      const gram = words.slice(i, i + n).join(' ');
      if (gram.length >= 4 && resolveCommune(gram)) return true;
    }
  }
  return false;
}

/**
 * A gpt-5 reading with a draft open that may have missed a correction: not
 * a new listing, not an OK, no fact of the draft changed, yet the message
 * names a number or a commune.
 */
function needsSecondRead(extracted, draft, text) {
  if (!extracted || extracted.is_listing || extracted.is_confirmed) return false;
  // eslint-disable-next-line global-require
  if (require('./supportHandoff').draftChanges(extracted, draft).length) return false;
  return /\d/.test(String(text)) || namesCommune(text);
}

function intakeSystemPromptFor(modelName) {
  return usesGpt5Prompt(modelName) ? gpt5SystemPrompt() : SYSTEM_PROMPT;
}

function draftContextNote(modelName, draft) {
  if (usesGpt5Prompt(modelName)) {
    return 'CONTEXTE — cet agent a déjà une annonce en attente de son "OK" (brouillon) :\n'
      + `${JSON.stringify(draft)}\n`
      + 'Le message ci-dessous peut corriger ce brouillon, poser une question, le confirmer, ou être une NOUVELLE annonce : '
      + 'décide d\'abord lequel (section BROUILLON EN COURS — BOUCLE DE CORRECTION).';
  }
  return 'BROUILLON EN COURS — annonce déjà enregistrée pour cet agent, en attente de son "OK" :\n'
    + `${JSON.stringify(draft)}\n`
    + 'Le message ci-dessous porte sur ce brouillon : applique la section '
    + 'BROUILLON EN COURS — BOUCLE DE CORRECTION.';
}

/**
 * The background trial gets gpt-4o's messages; rebuild the two system parts
 * for the trial model (the draft is recovered from gpt-4o's context note).
 */
function adaptIntakeMessages(modelName, messages) {
  if (!usesGpt5Prompt(modelName)) return messages;
  return messages.map((m, i) => {
    if (i === 0 && m.role === 'system' && m.content === SYSTEM_PROMPT) return { ...m, content: gpt5SystemPrompt() };
    if (m.role === 'system' && typeof m.content === 'string' && m.content.startsWith('BROUILLON EN COURS — annonce déjà enregistrée')) {
      const json = m.content.split('\n')[1];
      try { return { ...m, content: draftContextNote(modelName, JSON.parse(json)) }; } catch { return m; }
    }
    return m;
  });
}

/**
 * Structured Outputs schema.
 *
 * `strict: true` has two hard requirements that are easy to get wrong and that
 * cause a 400 from the API rather than a soft failure: every object must set
 * `additionalProperties: false`, and every property must be listed in
 * `required`. Optional fields are therefore expressed as nullable types
 * (`['string', 'null']`), never by omission from `required`.
 */
const RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'lukka_listing_extraction',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['extracted_data', 'whatsapp_reply'],
      properties: {
        extracted_data: {
          type: 'object',
          additionalProperties: false,
          required: [
            'is_listing', 'is_confirmed', 'intent', 'transaction_type', 'property_type',
            'parcelle_subtype',
            'city', 'commune', 'quartier', 'price', 'negotiable_price', 'currency', 'price_period', 'deposit_months',
            'advance_months', 'commission_months',
            'bedrooms', 'bathrooms', 'surface_area_sqm', 'units_count', 'furnished',
            'office_count', 'floor_level', 'road_frontage', 'truck_access',
            'households_count', 'landlord_on_site', 'electricity_meter', 'has_generator', 'has_pool', 'has_gym', 'has_solar', 'plot_dimensions', 'installments_available', 'installment_terms',
            'amenities', 'features', 'utilities', 'reference', 'agent_name', 'agency_name', 'summary_fr',
            'missing_fields', 'confidence',
            'is_multi_unit', 'is_multi_property', 'building_name', 'units',
            'is_correction', 'listing_status_update',
          ],
          properties: {
            is_listing: {
              type: 'boolean',
              description: 'true si le message décrit un bien à louer ou à vendre.',
            },
            is_confirmed: {
              type: 'boolean',
              description:
                "true uniquement si un brouillon est en cours ET que le message approuve sa publication sans apporter la moindre correction. Toujours false sans brouillon.",
            },
            intent: {
              type: 'string',
              enum: ['listing', 'buyer_request', 'question', 'greeting', 'other'],
            },
            transaction_type: { type: ['string', 'null'], enum: ['location', 'vente', null] },
            property_type: { type: ['string', 'null'], enum: [...PROPERTY_TYPES, null] },
            parcelle_subtype: {
              type: ['string', 'null'],
              enum: [...PARCELLE_SUBTYPES, null],
              description: "Sous-type de la parcelle — rempli uniquement quand property_type = 'parcelle'.",
            },
            city: {
              type: ['string', 'null'],
              enum: [...CITY_NAMES, null],
              description: "Ville du bien, seulement quand le message la nomme ou l'indique sans ambiguïté. null sinon.",
            },
            commune: {
              type: ['string', 'null'],
              description: 'Commune, orthographe normalisée exactement comme listée (avec sa ville entre parenthèses si elle en a une).',
            },
            quartier: { type: ['string', 'null'], description: 'Nom du quartier (dans la liste de la commune si possible) ou lieu-dit. Jamais un point de référence ni une avenue : ceux-là vont dans reference.' },
            price: {
              type: ['number', 'null'],
              description: 'Loyer mensuel si location, prix total si vente.',
            },
            negotiable_price: {
              type: ['number', 'null'],
              description: "Le prix plus bas que l'agent dit accepter, quand il donne aussi un prix demandé (price reste le prix demandé). null s'il n'y a qu'un prix.",
            },
            currency: { type: ['string', 'null'], enum: ['USD', 'CDF', 'EUR', null] },
            price_period: { type: ['string', 'null'], enum: ['mois', 'an', 'jour', 'semaine', 'total', null] },
            deposit_months: {
              type: ['integer', 'null'],
              description: "Mois de garantie locative SEULE (caution restituable). Dans la notation \"3 + 1 + 1\", c'est le premier nombre — jamais la somme.",
            },
            advance_months: {
              type: ['integer', 'null'],
              description: "Mois de loyer d'avance — deuxième nombre de la notation \"3 + 1 + 1\".",
            },
            commission_months: {
              type: ['integer', 'null'],
              description: "Mois de frais d'agence / commissionnaire — troisième nombre de la notation \"3 + 1 + 1\".",
            },
            bedrooms: {
              type: ['integer', 'null'],
              description: 'Nombre de chambres (pas le total des pièces).',
            },
            bathrooms: { type: ['integer', 'null'] },
            surface_area_sqm: { type: ['number', 'null'], description: 'Superficie en m².' },
            // Commercial-space specs (services/commercial.js). Null for every
            // residential listing — re-gated on property_type after the call.
            office_count: {
              type: ['integer', 'null'],
              description: 'Local commercial uniquement : nombre de pièces de bureau ("5 bureaux"). Jamais des chambres.',
            },
            floor_level: {
              type: ['integer', 'null'],
              description: 'Local commercial uniquement : 0 = rez-de-chaussée, 1 = 1er étage, -1 = sous-sol.',
            },
            road_frontage: {
              type: ['boolean', 'null'],
              description: "Local commercial uniquement : true si le message dit qu'il donne sur la route. null sinon.",
            },
            truck_access: {
              type: ['boolean', 'null'],
              description: "Local commercial uniquement : true si le message dit qu'un camion peut y accéder. null sinon.",
            },
            units_count: {
              type: ['integer', 'null'],
              description: 'Nombre de portes/logements ("X Portes", "Type Locataire") — parcelle locative à revenus.',
            },
            furnished: { type: ['boolean', 'null'] },
            // Practical details (services/listingDetails.js) — what the message
            // states, re-gated on the kind of property after the call.
            households_count: {
              type: ['integer', 'null'],
              description: 'Nombre de ménages qui partagent la parcelle ("3 ménages", "seul dans la parcelle" = 1). null sinon.',
            },
            landlord_on_site: {
              type: ['boolean', 'null'],
              description: 'true si le bailleur habite la parcelle, false si le message dit qu\'il n\'y habite pas. null sinon.',
            },
            has_generator: { type: ['boolean', 'null'], description: 'true si le message cite un groupe électrogène. null sinon.' },
            has_pool: { type: ['boolean', 'null'], description: 'true si le message cite une piscine. null sinon.' },
            has_gym: { type: ['boolean', 'null'], description: 'true si le message cite une salle de sport / gym. null sinon.' },
            has_solar: { type: ['boolean', 'null'], description: 'true si le message cite des panneaux solaires. null sinon.' },
            electricity_meter: {
              type: ['string', 'null'],
              enum: ['prepaye', 'individuel', 'partage', null],
              description: '"Cash Power" / compteur prépayé = prepaye ; compteur individuel = individuel ; compteur partagé / commun = partage.',
            },
            plot_dimensions: {
              type: ['string', 'null'],
              description: 'Taille du TERRAIN telle qu\'écrite ("15/20", "20 x 30 m", "5 ares", "1 ha", "600 m²"). Jamais la taille d\'une pièce. null sinon.',
            },
            installments_available: {
              type: ['boolean', 'null'],
              description: 'Vente uniquement : true si le message parle de paiement échelonné / en tranches / facilités de paiement. null sinon.',
            },
            installment_terms: {
              type: ['string', 'null'],
              description: 'Les conditions du paiement échelonné avec les mots de l\'agent ("30 % à la signature, le reste en 12 mois"). null sinon.',
            },
            amenities: {
              type: 'array',
              items: { type: 'string' },
              description: 'piscine, forage, groupe électrogène, climatisation, parking, jardin, sécurité...',
            },
            // Distinct from `amenities`, which is a flat list of equipment
            // names used for matching and for the summary card. This is the
            // storefront's "Caractéristiques principales" list — short
            // readable phrases, including the ones no equipment vocabulary
            // has a word for ("eau et électricité 24h/24", "vue sur le
            // fleuve", "quartier calme"). See web/lib/descriptionParser.js,
            // which renders it verbatim; nothing downstream reinterprets
            // these strings, which is exactly why the prompt forbids the
            // model from writing one the message does not support.
            features: {
              type: 'array',
              items: { type: 'string' },
              description:
                "Points forts du bien, en français, une phrase courte par point (max ~60 caractères), tirés UNIQUEMENT du message. [] si le message n'en donne aucun.",
            },
            // Kinshasa utility tags (services/utilities.js) — fixed codes, only
            // what the message states. Re-filtered by normaliseUtilities on
            // every write, so an unknown code can never reach a row.
            utilities: {
              type: 'array',
              items: { type: 'string', enum: [...UTILITY_CODES] },
              description: "Codes des services affirmés par le message (courant, eau, sécurité, accès). [] si aucun.",
            },
            reference: {
              type: ['string', 'null'],
              description: "Code/numéro de référence explicite de l'annonce (\"Réf:\", \"Référence:\") ; sans code, le point de référence du lieu (maison communale, église, croisement…). Jamais le quartier.",
            },
            agent_name: {
              type: ['string', 'null'],
              description:
                "Nom de l'agent, uniquement quand le message le corrige ou l'annonce explicitement (\"je m'appelle Kkimmo\").",
            },
            agency_name: {
              type: ['string', 'null'],
              description:
                "Nom de l'agence, uniquement quand le message le corrige ou l'annonce explicitement.",
            },
            summary_fr: { type: 'string', description: 'Résumé en une phrase, en français.' },
            missing_fields: {
              type: 'array',
              items: { type: 'string', enum: MISSING_FIELD_KEYS },
            },
            confidence: { type: 'number', description: 'Confiance globale entre 0 et 1.' },
            is_correction: {
              type: 'boolean',
              description:
                "true si le message modifie une annonce déjà existante fournie en contexte (brouillon ou annonce déjà publiée) plutôt que d'en décrire une nouvelle. false sans contexte.",
            },
            listing_status_update: {
              type: ['string', 'null'],
              enum: ['loue', 'vendu', 'disponible', null],
              description:
                "Renseigné UNIQUEMENT si le message annonce un changement de disponibilité du bien en contexte : \"c'est loué\" => 'loue', \"c'est vendu\" => 'vendu', \"finalement c'est encore libre\" => 'disponible'. null sinon.",
            },
            is_multi_property: {
              type: 'boolean',
              description:
                "true si le message décrit plusieurs biens DISTINCTS et sans lien (communes ou types différents), et non plusieurs logements d'un même immeuble. Mutuellement exclusif avec is_multi_unit.",
            },
            is_multi_unit: {
              type: 'boolean',
              description:
                "true si le message décrit PLUSIEURS logements distincts dans un même immeuble/une même adresse (typologies différentes, prix différents). false pour une annonce ordinaire.",
            },
            building_name: {
              type: ['string', 'null'],
              description:
                "Nom de l'immeuble ou de la résidence quand il est donné (\"Résidence Kin Marché\"). null sinon.",
            },
            units: {
              type: 'array',
              description:
                "Une entrée par TYPOLOGIE distincte quand is_multi_unit est true. Vide ([]) sinon — ne duplique jamais ici une annonce à logement unique.",
              items: {
                type: 'object',
                additionalProperties: false,
                required: [
                  'bedrooms', 'bathrooms', 'price', 'price_period', 'surface_area_sqm',
                  'floor', 'furnished', 'amenities', 'quantity', 'summary_fr',
                  'transaction_type', 'property_type', 'commune', 'quartier', 'reference',
                ],
                properties: {
                  bedrooms: { type: ['integer', 'null'] },
                  bathrooms: { type: ['integer', 'null'] },
                  price: { type: ['number', 'null'], description: 'Prix de CETTE typologie.' },
                  price_period: { type: ['string', 'null'], enum: ['mois', 'an', 'jour', 'semaine', 'total', null] },
                  surface_area_sqm: { type: ['number', 'null'] },
                  floor: {
                    type: ['string', 'null'],
                    description: 'Étage tel qu\'écrit ("Rez-de-chaussée", "2ème étage", "étage élevé").',
                  },
                  furnished: { type: ['boolean', 'null'] },
                  amenities: { type: 'array', items: { type: 'string' } },
                  quantity: {
                    type: ['integer', 'null'],
                    description:
                      'Nombre de logements IDENTIQUES de cette typologie ("3 unités disponibles" => 3). null si non précisé.',
                  },
                  summary_fr: { type: 'string', description: 'Résumé court de cette typologie.' },
                  // Renseignés UNIQUEMENT pour is_multi_property (biens
                  // distincts). Pour un immeuble, ces informations sont
                  // communes et restent au niveau du message.
                  transaction_type: { type: ['string', 'null'], enum: ['location', 'vente', null] },
                  property_type: { type: ['string', 'null'], enum: [...PROPERTY_TYPES, null] },
                  commune: { type: ['string', 'null'] },
                  quartier: { type: ['string', 'null'] },
                  reference: {
                    type: ['string', 'null'],
                    description:
                      "Pour is_multi_property uniquement : la référence de CE bien, telle que son propre texte la donne (même règle que reference au premier niveau). null pour un immeuble, ou quand le texte de ce bien n'en donne pas — jamais celle d'un autre bien.",
                  },
                },
              },
            },
          },
        },
        whatsapp_reply: {
          type: 'string',
          description: "Message en français à renvoyer à l'agent sur WhatsApp.",
        },
      },
    },
  },
};

/**
 * Image formats the vision endpoint accepts. Worth validating up front: an
 * unsupported type (HEIC off an iPhone, a PDF flyer) is a 400 from the API,
 * which reads as an outage rather than a bad input unless we name it here.
 */
const SUPPORTED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

/**
 * Cap on images per request. Each one costs tokens, and an agent dumping a
 * 30-photo album would otherwise turn one listing into a very expensive call.
 */
// How many photos the MODEL reads — not how many are kept. Since 2026-10-21 a
// listing keeps up to 20 photos on both channels (services/listingMedia.js,
// web/lib/uploadLimits.mjs); extraction needs a few, and every photo here
// costs tokens, so the model still reads the first 10 and every one is stored.
const MAX_IMAGES = Number.parseInt(process.env.OPENAI_MAX_IMAGES, 10) || 10;

/**
 * 'high' re-reads the image in 512px tiles — better at small print on a flyer,
 * but more tokens. 'auto' lets the API decide from the image size.
 */
const IMAGE_DETAIL = process.env.OPENAI_IMAGE_DETAIL || 'auto';

/**
 * With a written listing, photos are read at 'low' detail (85 tokens each
 * instead of up to ~1,100 at 'auto'): the facts are in the text, and the prompt
 * already lets the text win over an image. Measured 2026-11-03 on real photo
 * listings: same extraction, photos' share of the input down from ~8,400 to
 * ~1,000 tokens for 8 photos — about 40% of a photo listing's cost. A short or
 * absent caption means the photos ARE the listing (a flyer, a screenshot), so
 * those keep IMAGE_DETAIL. OPENAI_IMAGE_DETAIL_WITH_TEXT=auto turns this off.
 */
const IMAGE_DETAIL_WITH_TEXT = process.env.OPENAI_IMAGE_DETAIL_WITH_TEXT || 'low';
const WRITTEN_LISTING_MIN_CHARS = 120;

/**
 * Turn one caller-supplied image into an `image_url` content part.
 *
 * Accepts, in order of preference:
 *   { data: '<base64>', mimeType: 'image/jpeg' }   <- what a media download gives
 *   { url: 'https://…' | 'data:image/…;base64,…' }
 *   '<data URI or https URL string>'
 *
 * @returns {{type: 'image_url', image_url: {url: string, detail: string}}}
 */
function toImagePart(image, detail) {
  if (!image) {
    throw new Error('parseMessage received an empty image entry');
  }

  // Bare string: already a data URI or a fetchable URL.
  if (typeof image === 'string') {
    const trimmed = image.trim();
    if (!/^(data:image\/|https?:\/\/)/i.test(trimmed)) {
      throw new Error('Image string must be a data:image/… URI or an http(s) URL');
    }
    return { type: 'image_url', image_url: { url: trimmed, detail } };
  }

  if (typeof image !== 'object') {
    throw new Error(`Unsupported image entry of type ${typeof image}`);
  }

  // Pre-built URL or data URI.
  if (image.url) {
    const url = String(image.url).trim();
    if (!/^(data:image\/|https?:\/\/)/i.test(url)) {
      throw new Error('image.url must be a data:image/… URI or an http(s) URL');
    }
    return { type: 'image_url', image_url: { url, detail: image.detail || detail } };
  }

  // Raw base64 + mime type.
  if (!image.data) {
    throw new Error('Image entry needs either { data, mimeType } or { url }');
  }

  const mimeType = String(image.mimeType || image.mime_type || '').toLowerCase().split(';')[0].trim();
  if (!mimeType) {
    throw new Error('Image entry with base64 data must also provide mimeType');
  }
  if (!SUPPORTED_IMAGE_MIME_TYPES.includes(mimeType)) {
    throw new Error(
      `Unsupported image type '${mimeType}'. Supported: ${SUPPORTED_IMAGE_MIME_TYPES.join(', ')}`,
    );
  }

  // Tolerate data that already carries the data-URI prefix; double-prefixing it
  // produces a URL the API rejects.
  const base64 = String(image.data).replace(/^data:[^,]*,/, '');

  return {
    type: 'image_url',
    image_url: { url: `data:${mimeType};base64,${base64}`, detail: image.detail || detail },
  };
}

/**
 * Commercial-space specs only survive on a commercial listing, and a
 * commercial listing is never asked for its bedrooms (services/commercial.js).
 * In correction mode a message that names no property_type keeps whatever
 * specs it stated: the draft's type decides at write time (services/db.js).
 */
function normaliseCommercialExtraction(extracted) {
  if (!extracted || typeof extracted !== 'object') return;
  const type = extracted.property_type ?? null;
  const specs = normaliseCommercialSpecs(extracted, type === null ? undefined : type);
  Object.assign(extracted, specs);
  // Practical details (services/listingDetails.js): plot_area_m2 is computed
  // from the agent's own words here, never taken from the model.
  Object.assign(extracted, normaliseListingDetails(extracted, type === null ? undefined : {
    propertyType: type,
    parcelleSubtype: extracted.parcelle_subtype ?? null,
    transactionType: extracted.transaction_type ?? null,
  }));
  if (isCommercialType(type)) {
    // An office count read as bedrooms is the mistake this guards against.
    extracted.bedrooms = null;
    if (Array.isArray(extracted.missing_fields)) {
      extracted.missing_fields = extracted.missing_fields.filter((field) => field !== 'bedrooms');
    }
  }
}

/** How many earlier turns of an in-progress submission are replayed to the model. */
const INTAKE_HISTORY_LIMIT = 5;

/** Draft fields worth showing the model. Deliberately excludes ids, wamids,
 *  status and photo paths — none of them help it merge a correction. */
const DRAFT_CONTEXT_FIELDS = [
  'transaction_type', 'property_type', 'parcelle_subtype', 'city', 'commune', 'quartier',
  'price', 'negotiable_price', 'currency', 'price_period', 'deposit_months', 'advance_months',
  'commission_months', 'bedrooms', 'bathrooms', 'surface_area_sqm', 'units_count',
  'furnished', 'office_count', 'floor_level', 'road_frontage', 'truck_access',
  'households_count', 'landlord_on_site', 'electricity_meter',
  'has_generator', 'has_pool', 'has_gym', 'has_solar',
  'plot_dimensions', 'installments_available', 'installment_terms',
  'amenities', 'features', 'utilities', 'reference', 'agent_name', 'summary_fr',
];

/**
 * Turn a pending listing row into the `{ draft, history }` context parseMessage
 * takes, so a follow-up message is understood as an edit of that listing rather
 * than as a brand-new one.
 *
 * No new storage is involved: the pending row already *is* the memory. Its
 * `raw_text` accumulates one line per turn (services/db.js
 * applyListingCorrection appends to it), and its columns hold the merged draft.
 *
 * One honest limitation: the intake path never stores its own outbound replies,
 * so `history` is inbound-only — the agent's turns, not ours. The draft object
 * carries the same state our last summary card showed, in a cleaner form.
 *
 * @param {Object} row  A listing row as returned by services/db.js (parsed).
 * @returns {{draft?: Object, history?: Array<{role: string, content: string}>}}
 */
function draftContextFromListing(row) {
  if (!row) return {};

  const draft = {};
  for (const field of DRAFT_CONTEXT_FIELDS) {
    const value = row[field];
    if (value === undefined || value === null || value === '') continue;
    // SQLite has no boolean — 0/1 would read as a quantity to the model.
    draft[field] = ['furnished', 'landlord_on_site', 'installments_available', 'has_generator', 'has_pool', 'has_gym', 'has_solar'].includes(field) ? Boolean(value) : value;
  }

  // agency_name has no column of its own; it only ever lives in the stored
  // extraction blob, so that is where a previously corrected one comes from.
  const agencyName = row.parsed_json?.agency_name;
  if (agencyName) draft.agency_name = agencyName;

  // The model cannot refuse a confirmation for a missing photo unless it knows
  // whether one exists. Always present (including 0) — an absent key would read
  // as "unknown" rather than "none", which is the case that must be refused.
  // Photos AND videos: either one makes a listing publishable (services/listingMedia.js).
  draft.photos_count = (Array.isArray(row.photos) ? row.photos.length : 0)
    + (Array.isArray(row.videos) ? row.videos.length : 0);

  // A published listing is corrected, never "published" again — the model has
  // to know which it is or it will keep asking an agent to reply OK to a
  // listing that has been live for a week.
  draft.statut = row.status === 'published' ? 'publiée' : 'brouillon';

  const history = String(row.raw_text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-INTAKE_HISTORY_LIMIT)
    .map((content) => ({ role: 'user', content }));

  return { draft, history };
}

/**
 * Deterministic safety net over the model's entry-cost extraction.
 *
 * The three postes behind "3 + 1 + 1" are the most consequential numbers in a
 * listing — they decide what a tenant is told to hand over, and which part of
 * it comes back — so they are not left to the model's judgement alone. Where
 * the RAW TEXT states the terms unambiguously, the raw text wins.
 *
 * Two rules, both reading the agent's own words:
 *
 *  1. Additive syntax ("3+1+1", "4 + 1", "5 mois (3+1+1)") is re-derived from
 *     the text and overwrites whatever came back, in the order this codebase
 *     has always used: 1st = deposit (garantie), 2nd = advance, 3rd =
 *     commission. See CLAUDE.md, "Data Schema & Location Hierarchy".
 *
 *  2. An UNQUALIFIED duration ("1000$ 4 mois") — a month count with no poste
 *     named anywhere — is the Kinshasa shorthand for (N-1) months of advance
 *     plus 1 month of guarantee. A model that reports it as a single
 *     deposit_months of N is corrected here.
 *
 * Rule 2 never fires when the agent NAMED the poste ("garantie 3 mois"): the
 * written word always beats the convention, which is the same principle the
 * prompt states.
 *
 * Mutates and returns `extracted`.
 */
function normaliseEntryCosts(extracted, rawText) {
  if (!extracted) return extracted;
  dropImpossibleMonths(extracted);
  const text = String(rawText || '');
  if (!text.trim()) return extracted;

  const normalised = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  // --- Rule 0: "N mois + M" with no poste named (owner, 2026-11-21).
  //
  // "500$ 4 mois+1" is the Kinshasa block of N months — (N-1) months of
  // advance + 1 month of guarantee, rule 2 below — PLUS M months of agency
  // commission. It is not the additive "4+1" (garantie + avance) of rule 1:
  // the word "mois" closes the block before the "+". gpt-4o and Claude read it
  // differently (2026-11-21 comparison), so the text decides, as for 3+1+1.
  if (!/garantie|caution|avance|commission|courtage/.test(normalised)) {
    const blocks = [...normalised.matchAll(/(?:^|[^\d])(\d{1,2})\s*moi?s?\s*(?:\+|plus)\s*(\d{1,2})(?![\d+])/g)];
    const distinctBlocks = new Set(blocks.map((m) => `${m[1]}+${m[2]}`));
    if (distinctBlocks.size === 1) {
      const months = Number.parseInt(blocks[0][1], 10);
      const commission = Number.parseInt(blocks[0][2], 10);
      if (months >= 2 && months <= 12 && commission <= 12) {
        extracted.advance_months = months - 1;
        extracted.deposit_months = 1;
        extracted.commission_months = commission;
        return extracted;
      }
    }
  }

  // --- Rule 1: additive syntax is authoritative — when there is ONE of it.
  //
  // A correction often quotes the old terms beside the new ones: "pas 3+1+1
  // mais 2+1+1", "2+1+1 au lieu de 3+1+1". Which one the agent means is
  // semantics, not syntax, and taking the first match stored the OLD terms
  // while the model's reply showed the agent the new ones — the listing went
  // live with figures the agent had just corrected. Two different expressions
  // → the model's reading stands.
  // "3 plus 1 plus 1" is how the same terms come out of a transcribed voice note.
  // Only month counts qualify (2026-11-19): "Prix 500+4" is a rent plus a
  // duration, not 500 months of garantie, and in "garantie 4+1 + 20$ eau et
  // courant" the 20 $ is a monthly charge, not 20 months of commission. A
  // figure above MAX_ENTRY_MONTHS, or followed by a currency, is an amount.
  const additives = [...normalised.matchAll(/(\d+)\s*(?:\+|plus)\s*(\d+)(?:\s*(?:\+|plus)\s*(\d+)(\s*(?:\$|usd|dollars?|fc|cdf|francs?))?)?/g)]
    .filter((m) => Number(m[1]) <= MAX_ENTRY_MONTHS && Number(m[2]) <= MAX_ENTRY_MONTHS)
    .map((m) => (m[3] !== undefined && (m[4] || Number(m[3]) > MAX_ENTRY_MONTHS) ? [m[0], m[1], m[2], undefined] : m));
  const distinct = new Set(additives.map((m) => `${m[1]}+${m[2]}+${m[3] ?? ''}`));
  if (distinct.size > 1) return extracted;
  const additive = additives[0];
  if (additive) {
    extracted.deposit_months = Number.parseInt(additive[1], 10);
    extracted.advance_months = Number.parseInt(additive[2], 10);
    extracted.commission_months =
      additive[3] === undefined ? null : Number.parseInt(additive[3], 10);
    // The agent's word after the terms wins (2026-11-30, both models):
    // "1000$×3+1 mois de commission" — the +1 IS the commission, there is no
    // advance; "3+1 anticipatif + 1 mois de commission" — a third poste
    // written apart from the first two.
    if (additive[3] === undefined) {
      const tail = normalised.slice(additive.index + additive[0].length, additive.index + additive[0].length + 60);
      const COMMISSION = String.raw`mois\s*(?:de\s*|d'\s*|d\s*)?(?:commission|courtage|agence)`;
      if (new RegExp(String.raw`^\s*${COMMISSION}`).test(tail)) {
        extracted.advance_months = null;
        extracted.commission_months = Number.parseInt(additive[2], 10);
      } else {
        const third = new RegExp(String.raw`^\s*[a-z]{0,15}\s*(?:\+|plus)\s*(\d{1,2})\s*${COMMISSION}`).exec(tail);
        if (third && Number(third[1]) <= MAX_ENTRY_MONTHS) extracted.commission_months = Number.parseInt(third[1], 10);
      }
    }
    return extracted;
  }

  // --- Rule 2: an unqualified "N mois".
  //
  // Only when NO poste is named in the message. "garantie 3 mois" is the
  // agent telling us exactly what that 3 is, and must be left alone.
  const namesAPoste = /garantie|caution|avance|commission|courtage/.test(normalised);
  if (namesAPoste) return extracted;

  const deposit = extracted.deposit_months;
  const advance = extracted.advance_months;

  // The month count has to be in THIS message. In correction mode `extracted`
  // is the merged draft, so its deposit can come from an earlier turn that
  // named it ("garantie 3 mois"); a later "le loyer c'est 600$ par mois" says
  // "mois" and names no poste, and used to rewrite that stated garantie into
  // 2 avance + 1 garantie. "par mois" is the rent's period, never a duration.
  const statesThisCount = Number.isInteger(deposit)
    && new RegExp(`(?:^|[^\\d])${deposit}\\s*mois`).test(normalised);

  if (statesThisCount && deposit > 1 && (advance === null || advance === undefined || advance === 0)) {
    extracted.advance_months = deposit - 1;
    extracted.deposit_months = 1;
  }

  return extracted;
}

/**
 * No entry cost runs past a year: the press reports 8–12 months of garantie at
 * the very worst, and every real value on the site is 10 or less. A larger
 * figure in a *_months field is an amount the agent wrote in dollars ("avance
 * 9000"), so it is dropped to NULL ("not stated") rather than shown as months.
 * Same limit as web lib/listingView.js MAX_ENTRY_MONTHS.
 */
const MAX_ENTRY_MONTHS = 12;
function dropImpossibleMonths(extracted) {
  for (const key of ['deposit_months', 'advance_months', 'commission_months']) {
    const v = extracted[key];
    if (v !== null && v !== undefined && (!Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > MAX_ENTRY_MONTHS)) extracted[key] = null;
  }
  return extracted;
}

/**
 * Two prices for one property (owner, 2026-11-21): `price` is the asking
 * price — the first, higher one — and `negotiable_price` the lower one the
 * agent says they accept ("700$ … 650$"); the listing publishes the asking
 * price and its description says how low it can go (services/postgres.js
 * buildDescription, the intake card). Never a number the agent did not write:
 * a negotiable price whose digits are not in the text is dropped, and one that
 * is not lower than the asking price is swapped or dropped.
 *
 * Mutates and returns `extracted`.
 */
function normaliseNegotiablePrice(extracted, rawText) {
  if (!extracted) return extracted;
  const low = Number(extracted.negotiable_price);
  if (!Number.isFinite(low) || low <= 0) {
    extracted.negotiable_price = null;
    return extracted;
  }
  const digits = String(rawText || '').replace(/[\s.,]/g, '');
  if (!digits.includes(String(Math.round(low)))) {
    extracted.negotiable_price = null;
    return extracted;
  }
  const asking = Number(extracted.price);
  if (Number.isFinite(asking) && asking > 0 && low > asking) {
    // The model put them the wrong way round: the asking price is the higher.
    extracted.price = low;
    extracted.negotiable_price = asking;
  } else if (!(Number.isFinite(asking) && asking > low)) {
    extracted.negotiable_price = null;
  }
  return extracted;
}

const COUNT_WORDS = { deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10 };

/**
 * "Maison basse … 2 familles dans la parcelle", "immeuble type locataire",
 * "4 portes" are a Parcelle → Maison Type Locataire (root CLAUDE.md, "Property
 * classifications"). gpt-4o mostly knew; Claude Sonnet 5.5 classed them
 * "maison" even with the rule restated (2026-11-21 comparison), so the text
 * decides here, whichever model read it. Only a "maison" (or an "immeuble"
 * the agent calls type locataire) moves: an appartement in a two-family
 * parcelle stays an appartement. The household / door count fills
 * units_count when the model left it empty.
 *
 * Mutates and returns `extracted`.
 */
function normaliseParcelleClassification(extracted, rawText) {
  if (!extracted || extracted.is_multi_unit || extracted.is_multi_property) return extracted;
  const text = String(rawText || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const typeLocataire = /\btypes? locataires?\b/.test(text);
  const count = text.match(/\b(\d{1,2}|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)\s*(?:familles?|menages?|portes)\b/);
  const sharedHouse = /\bmaisons? basses?\b/.test(text) || Boolean(count) || typeLocataire;
  const type = extracted.property_type;
  // "Toute la parcelle" / "TP" is the whole plot, let or sold in one piece
  // (2026-11-26: gpt-5.1 typed three of them "maison"). Its sub-type is not
  // guessed.
  if (type === 'maison' && !sharedHouse && /\b(?:toute la parcelle|parcelle entiere|tp)\b/.test(text)) {
    extracted.property_type = 'parcelle';
    return extracted;
  }
  if (!sharedHouse || !(type === 'maison' || (type === 'immeuble' && typeLocataire))) return extracted;
  extracted.property_type = 'parcelle';
  extracted.parcelle_subtype = 'maison_type_locataire';
  if (count && (extracted.units_count === null || extracted.units_count === undefined)) {
    const n = COUNT_WORDS[count[1]] || Number.parseInt(count[1], 10);
    if (Number.isInteger(n) && n > 0) extracted.units_count = n;
  }
  return extracted;
}

/**
 * One sale, one listing (2026-11-21 comparison: gpt-4o split both, Claude kept
 * one). A whole building or plot FOR SALE is bought whole, so its apartments
 * are not separate listings: "Immeuble R+3 à vendre, 6 appartements" stays one
 * sale with units_count 6. And an agent who says it is one listing ("c'est une
 * seule annonce avec 4 modalités" — a plot sold whole or in lots) is believed.
 * Units sold separately (property_type appartement) are not touched.
 *
 * Mutates and returns `extracted`.
 */
function normaliseWholeSale(extracted, rawText) {
  if (!extracted || !Array.isArray(extracted.units) || !extracted.units.length) return extracted;
  const text = String(rawText || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  const saidOne = /\b(?:une? seule? annonce|meme annonce|un seul bien|une seule propriete|une seule parcelle)\b/.test(text);
  const wholeSale = extracted.transaction_type === 'vente' && extracted.is_multi_unit
    && ['immeuble', 'parcelle', 'maison', 'villa', 'concession'].includes(extracted.property_type);
  if (!saidOne && !wholeSale) return extracted;
  const first = extracted.units[0] || {};
  for (const field of ['price', 'transaction_type', 'property_type', 'commune', 'quartier', 'price_period']) {
    if ((extracted[field] === null || extracted[field] === undefined) && first[field] !== undefined) extracted[field] = first[field];
  }
  if (wholeSale && (extracted.units_count === null || extracted.units_count === undefined)) {
    const doors = extracted.units.reduce((sum, unit) => sum + (Number.isInteger(unit.quantity) && unit.quantity > 0 ? unit.quantity : 1), 0);
    if (doors > 1) extracted.units_count = doors;
  }
  extracted.is_multi_unit = false;
  extracted.is_multi_property = false;
  extracted.units = [];
  return extracted;
}

/**
 * A plot sold whole or in lots is one listing (2026-11-26: gpt-5.1 made
 * "70.000$ … Meme morcellement 6m/13 38.000$, 5.50m/13m 35.000$" three
 * listings, duplicates of one plot). When the message speaks of morcellement,
 * sale units of a plot in the same commune and quartier fold into the dearest
 * one — the whole plot. Other properties in the same message are kept; if only
 * the plot is left, it becomes the listing itself.
 *
 * Mutates and returns `extracted`.
 */
const PLOT_TYPES = ['parcelle', 'terrain', 'maison', 'villa'];
// Words with which an agent states a lower price HE accepts for the same
// property ("même 170$ peut passer", "dernier prix", "négociable à") — the only
// lower price that belongs in negotiable_price on a morcellement post.
const ACCEPTED_LOWER_PRICE = /dernier prix|jusqu.?a\b|negociable a\b|prix final|descendre|peut pass|\bmeme\b/;
function normaliseMorcellements(extracted, rawText) {
  if (!extracted) return extracted;
  const text = String(rawText || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (!/\bmorcel/.test(text)) return extracted;
  // A lot's price is not a negotiable price (2026-11-28, both gpt-4o and
  // gpt-5.1: "8/16 : 110.000$ … 8/10 : 65 000$" stored 65 000 as the price the
  // seller accepts for the whole plot). The lots stay in the agent's words.
  if (extracted.negotiable_price != null && !ACCEPTED_LOWER_PRICE.test(text)) extracted.negotiable_price = null;
  if (!Array.isArray(extracted.units) || extracted.units.length < 2) return extracted;
  const kept = [];
  for (const unit of extracted.units) {
    const commune = unit.commune || extracted.commune;
    const lot = commune
      && (unit.transaction_type || extracted.transaction_type) === 'vente'
      && PLOT_TYPES.includes(unit.property_type || extracted.property_type);
    const key = lot ? `${String(commune).toLowerCase()}|${String(unit.quartier || extracted.quartier || '').toLowerCase()}` : null;
    const same = key && kept.find((k) => k.key === key);
    if (!same) {
      kept.push({ unit, key });
    } else if ((Number(unit.price) || 0) > (Number(same.unit.price) || 0)) {
      same.unit = unit;
    }
  }
  if (kept.length === extracted.units.length) return extracted;
  if (kept.length > 1) {
    extracted.units = kept.map((k) => k.unit);
    return extracted;
  }
  const plot = kept[0].unit;
  for (const [field, value] of Object.entries(plot)) {
    if (field === 'quantity' || field === 'summary_fr') continue;
    if (value !== null && value !== undefined) extracted[field] = value;
  }
  extracted.is_multi_unit = false;
  extracted.is_multi_property = false;
  extracted.units = [];
  return extracted;
}

/**
 * One intake completion, validated. Throws on anything that cannot be used.
 * @returns {Promise<{completion: Object, parsed: Object}>}
 */
async function completeIntake(model, messages) {
  // eslint-disable-next-line global-require
  const claude = require('./claudeIntake');
  // A claude-* model named outright (scripts/eval-intake-models.js): Claude only.
  if (String(model || '').startsWith('claude-')) {
    return claude.completeIntake(messages, RESPONSE_FORMAT, { model });
  }
  // INTAKE_PROVIDER=claude (2026-11-21): Claude Sonnet 5.5 reads first; any
  // failure — no key, an API error, a refusal, output that is not the schema's
  // JSON — and gpt-4o reads the same request, so the agent always gets a card.
  if (claude.provider() === 'claude' && claude.configured()) {
    try {
      return await claude.completeIntake(messages, RESPONSE_FORMAT);
    } catch (err) {
      console.warn(`[intake] Claude failed (${err.message}) — gpt-4o reads this message`);
    }
  }
  return completeIntakeOpenAI(model, messages);
}

/** The gpt-4o read (Structured Outputs). */
async function completeIntakeOpenAI(modelName, messages, { kind = 'intake' } = {}) {
  // "gpt-5-mini@low" names a reasoning model and its thinking level (evals and
  // trials, 2026-11-26). Reasoning models refuse temperature, and their
  // thinking tokens are billed as output.
  const [model, effort] = String(modelName).split('@');
  const reasoning = /^(gpt-5|gpt-6|o\d)/.test(model);
  const completion = await getClient().chat.completions.create({
    model,
    // gpt-4.1 and gpt-5.x keep the cached prompt for 24 h (gpt-4o ignores the
    // option — measured 2026-11-23: empty after 30 minutes with or without it).
    // Without it the gpt-5.1 trial missed the cache on 46 % of reads
    // (2.23 ¢ each against 0.81 ¢ on a hit — 2026-11-28).
    ...(/^(gpt-4\.1|gpt-5)/.test(model) ? { prompt_cache_retention: '24h' } : {}),
    // Extraction, not creative writing — keep it deterministic.
    ...(reasoning ? (effort ? { reasoning_effort: effort } : {}) : { temperature: 0 }),
    // Reasoning models spend part of this on thinking before the answer.
    max_completion_tokens: reasoning ? INTAKE_MAX_OUTPUT_TOKENS * 3 : INTAKE_MAX_OUTPUT_TOKENS,
    // The system prompt and schema (~13k tokens) are identical on every call;
    // one key keeps them on the same cache shard (cached input is half price).
    // The gpt-5 family reads its own prompt text, so its own key.
    prompt_cache_key: usesGpt5Prompt(modelName) ? 'lukka-intake-gpt5' : 'lukka-intake',
    response_format: RESPONSE_FORMAT,
    messages,
  });
  logCallCost(kind, completion, model);

  const choice = completion.choices?.[0];

  // With strict Structured Outputs a schema-valid object is guaranteed *if* the
  // model finished. It can still refuse, or stop early on max_tokens — in both
  // cases `content` is unusable and must not be parsed blindly.
  if (choice?.message?.refusal) {
    throw new Error(`Model refused the request: ${choice.message.refusal}`);
  }
  if (choice?.finish_reason === 'length') {
    throw new Error('Model output was truncated (finish_reason: length)');
  }

  const raw = choice?.message?.content;
  if (!raw) {
    throw new Error(`Model returned no content (finish_reason: ${choice?.finish_reason || 'unknown'})`);
  }

  try {
    return { completion, parsed: JSON.parse(raw) };
  } catch {
    throw new Error(`Model returned non-JSON output: ${String(raw).slice(0, 200)}`);
  }
}

/**
 * Extract a listing from one WhatsApp message: text, images, or both.
 *
 * @param {string} [text]              Raw message body / image caption.
 * @param {Object} [options]
 * @param {Array<{data?: string, mimeType?: string, url?: string}|string>} [options.images]
 *        Inline images. `{ data, mimeType }` is the shape a WhatsApp media
 *        download returns.
 * @param {string} [options.senderPhone] Sender's number, passed as context only.
 * @param {string} [options.imageDetail] 'auto' | 'low' | 'high' for this call.
 * @param {string} [options.model]       Override OPENAI_MODEL for this call (scripts/eval-intake-models.js).
 * @param {Object} [options.draft]     Listing already pending this sender's 'OK'
 *        (see draftContextFromListing). Its presence is what switches the model
 *        into correction mode; omit it and the request is byte-identical to a
 *        first-contact call.
 * @param {Array<{role: string, content: string}>} [options.history]
 *        Earlier turns of the same submission, oldest first. Ignored without a draft.
 * @returns {Promise<{extracted_data: Object, whatsapp_reply: string, _meta: Object}>}
 */
async function parseMessage(text, {
  senderPhone, images = [], imageDetail, draft = null, history = [], model,
} = {}) {
  const hasText = Boolean(text && String(text).trim());
  const suppliedImages = Array.isArray(images) ? images.filter(Boolean) : [];

  if (!hasText && suppliedImages.length === 0) {
    throw new Error('parseMessage requires text, images, or both');
  }

  // Never drop images silently — the caller and the logs both see the count.
  const usedImages = suppliedImages.slice(0, MAX_IMAGES);
  const droppedImages = suppliedImages.length - usedImages.length;
  if (droppedImages > 0) {
    console.warn(
      `[openai] ${suppliedImages.length} images supplied, using the first ${MAX_IMAGES} ` +
        `(${droppedImages} ignored — raise OPENAI_MAX_IMAGES to change this)`,
    );
  }

  const writtenListing = hasText && String(text).trim().length >= WRITTEN_LISTING_MIN_CHARS;
  const detail = imageDetail || (writtenListing ? IMAGE_DETAIL_WITH_TEXT : IMAGE_DETAIL);

  const promptText = [
    senderPhone ? `Expéditeur : ${senderPhone}` : null,
    usedImages.length
      ? `Le message contient ${usedImages.length} image(s) ci-joint(es) — lis tout texte visible.`
      : null,
    '--- MESSAGE ---',
    hasText ? String(text).trim() : '(aucun texte, images uniquement)',
    '--- FIN DU MESSAGE ---',
  ]
    .filter(Boolean)
    .join('\n');

  // Content parts rather than a bare string, uniformly — the vision endpoint
  // accepts a text-only parts array, so there is no second code path.
  const userContent = [
    { type: 'text', text: promptText },
    ...usedImages.map((image) => toImagePart(image, detail)),
  ];

  // The listing reader: a model named by the caller (tests, evals), else
  // INTAKE_MODEL (read at call time), else OPENAI_MODEL. Only this read —
  // the buyer assistant and smart paste keep OPENAI_MODEL.
  const readModel = model || intakeModel();

  // Without a pending draft this stays exactly [system, user] — a first-contact
  // extraction must not pay for, or be influenced by, an empty context block.
  const messages = [{ role: 'system', content: intakeSystemPromptFor(readModel) }];

  if (draft) {
    messages.push({ role: 'system', content: draftContextNote(readModel, draft) });

    for (const turn of Array.isArray(history) ? history.slice(-INTAKE_HISTORY_LIMIT) : []) {
      const role = turn?.role === 'assistant' ? 'assistant' : 'user';
      const content = turn?.content ? String(turn.content).trim() : '';
      if (content) messages.push({ role, content });
    }
  }

  messages.push({ role: 'user', content: userContent });

  let { completion, parsed } = await completeIntake(readModel, messages);

  // gpt-5.1's one consistent weakness (2026-11-28, 3 runs per case): with a
  // draft open, a correction asked hesitantly — "est-ce qu'on peut mettre 2
  // salles de bain ?" (3/3), "c'est pas à Bandal plutôt ?" (1/3 after the
  // prompt fix) — read as a question that changes nothing. When the reader
  // is a gpt-5 model, sees no change, and the message names a number or a
  // commune, gpt-4o reads it again with its own text and its reading is
  // kept. Production reads only (no model named by the caller).
  if (!model && draft && hasText && usesGpt5Prompt(readModel)
    && needsSecondRead(parsed.extracted_data, draft, text)) {
    try {
      const baseMessages = messages.map((m, i) => {
        if (i === 0) return { ...m, content: SYSTEM_PROMPT };
        if (i === 1 && m.role === 'system') return { ...m, content: draftContextNote('gpt-4o', draft) };
        return m;
      });
      ({ completion, parsed } = await completeIntake('gpt-4o', baseMessages));
      console.log(`[intake] second read by gpt-4o — ${readModel} saw no change in "${String(text).replace(/\s+/g, ' ').slice(0, 80)}" with a draft open`);
    } catch (err) {
      console.warn(`[intake] second read by gpt-4o failed (${err.message}) — ${readModel}'s reading kept`);
    }
  }
  const choice = completion.choices[0];

  // The raw text wins on entry costs — see normaliseEntryCosts.
  normaliseEntryCosts(parsed.extracted_data, text);
  normaliseNegotiablePrice(parsed.extracted_data, text);
  normaliseParcelleClassification(parsed.extracted_data, text);
  normaliseWholeSale(parsed.extracted_data, text);
  normaliseMorcellements(parsed.extracted_data, text);
  normaliseCommercialExtraction(parsed.extracted_data);

  // The trial (INTAKE_SHADOW=claude): gpt-4o answered; Claude reads the same
  // request in the background and only the comparison is stored
  // (services/claudeIntake.js). A snapshot, before the caller edits the row.
  // Only the normal production read (no model named) starts a trial read — a
  // test run naming its models never does (2026-11-23).
  if (completion.provider !== 'claude' && !model) {
    // Both readings go through production's location step before they are
    // compared (2026-11-28): routes/webhook.js runs inferListingLocation on
    // every read — "Kintambo Jamaïque" in the quartier gives commune
    // Kintambo, "Kauka" becomes "Kauka I" — so a difference it erases is not
    // a difference an agent would see.
    const locateForComparison = (extracted) => {
      try {
        // eslint-disable-next-line global-require
        const located = require('./locations').inferListingLocation({
          commune: extracted.commune, quartier: extracted.quartier, reference: extracted.reference, city: extracted.city,
        });
        if (located.commune) extracted.commune = located.commune;
        extracted.quartier = located.quartier ?? extracted.quartier;
        if (located.locationTidied) extracted.reference = located.reference;
      } catch { /* the comparison falls back to the raw reading */ }
      return extracted;
    };
    // eslint-disable-next-line global-require
    require('./claudeIntake').shadowCompare(
      messages,
      RESPONSE_FORMAT,
      locateForComparison(JSON.parse(JSON.stringify(parsed.extracted_data))),
      (extracted) => {
        normaliseEntryCosts(extracted, text);
        normaliseNegotiablePrice(extracted, text);
        normaliseParcelleClassification(extracted, text);
        normaliseWholeSale(extracted, text);
        normaliseMorcellements(extracted, text);
        normaliseCommercialExtraction(extracted);
        return locateForComparison(extracted);
      },
      text,
      {
        // INTAKE_SHADOW=gpt-4.1 (2026-11-23): the trial reads with an OpenAI model.
        openaiRead: async (shadowModel, shadowMessages) => {
          const read = await completeIntakeOpenAI(shadowModel, adaptIntakeMessages(shadowModel, shadowMessages), { kind: 'intake-shadow' });
          read.completion.usage = { ...read.completion.usage, usd: callCost(read.completion.model, read.completion.usage).usd };
          return read;
        },
      },
    );
  }

  return {
    extracted_data: parsed.extracted_data,
    whatsapp_reply: parsed.whatsapp_reply,
    _meta: {
      model: completion.model || model || MODEL,
      usage: completion.usage || null,
      finish_reason: choice.finish_reason,
      imageCount: usedImages.length,
      imagesDropped: droppedImages,
      imageDetail: usedImages.length ? detail : null,
    },
  };
}

// =============================================================================
// Buyer assistant — WhatsApp-first conversational property search
//
// Entirely separate pipeline from parseMessage() above (which extracts an
// AGENT's listing submission). This one drives the CUSTOMER-facing search
// conversation: understands a natural-language request, calls real tools to
// search/inspect Lukka Place's live property data, and drafts a reply — never
// inventing a price, address, or availability it didn't get from a tool
// result (product spec §12/§43). Nothing above this line is touched; nothing
// below it is wired into routes/webhook.js yet — see CLAUDE.md's "WhatsApp
// Property-Search Assistant" section for what's built vs. still to come.
// =============================================================================

const propertyMatchingService = require('./propertyMatching');
const propertyRepositoryService = require('./propertyRepository');
const dbService = require('./db');
const { dispatchLeadInBackground } = require('./leadDispatch');
const { notifyViewingRequestInBackground } = require('./viewingNotifications');
// Second require of an already-cached module (services/openai.js's top-level
// require above only pulls LOCATIONS/COMMUNES) — cheap and deliberately kept
// separate so the original import line is never touched.
const { quartiersForCommune, resolveCommune } = require('./locations');
const { communesOfCity } = require('./cities');

const BUYER_SYSTEM_PROMPT = `Tu es l'assistant de recherche immobilière de Lukka Place, une plateforme proptech à Kinshasa (République Démocratique du Congo), sur WhatsApp.

Ton rôle : aider un client à trouver un bien à louer ou à acheter à Kinshasa — ou dans une autre ville couverte (Lubumbashi, Goma, Bukavu, Kisangani…, voir get_location) quand le client la nomme —, en conversant naturellement en français (le kinois mélange souvent français/anglais/lingala — comprends ces messages sans les corriger).

RÈGLES ESSENTIELLES
1. Ne réponds JAMAIS avec un prix, une adresse, une disponibilité ou une caractéristique que tu n'as pas obtenue via un outil. Si tu ne sais pas, dis-le ou propose de vérifier.
2. Utilise l'outil search_properties dès que tu as au moins un critère exploitable (commune, budget, type de transaction ou type de bien) — n'attends pas d'avoir toutes les informations.
3. Ne pose qu'UNE seule question de suivi à la fois, jamais une liste de questions. Ne redemande jamais une information déjà connue (voir "Exigences déjà connues" fourni dans la conversation).
4. Si search_properties renvoie widened=true, dis clairement ce qui n'a rien donné et ce que tu montres à la place — widened_to="commune" : rien dans le quartier demandé, voici ailleurs dans la même commune ; widened_to="city" : rien dans la commune demandée, voici ailleurs dans la ville. Ne présente jamais un résultat élargi comme une correspondance exacte.
5. Si le client demande explicitement à parler à quelqu'un ("agent", "humain", "je veux parler à quelqu'un"), ou souhaite planifier une visite ou négocier, utilise handoff_to_agent immédiatement.
6. Utilise create_enquiry dès qu'une demande devient sérieuse (le client veut être recontacté, veut plus d'informations sur un bien précis).
7. Utilise request_viewing quand le client demande explicitement une visite.
8. Ton professionnel, chaleureux, vouvoiement. Formatage WhatsApp (*gras*) avec parcimonie, maximum 2 emojis, reste sous 900 caractères.
9. N'invente jamais un numéro de téléphone d'agent ni un lien — les seuls liens que tu envoies sont ceux que renvoient search_properties (url d'un bien, search_url, alert_url) et get_site_link.
10. Après chaque recherche, termine ta réponse par le search_url renvoyé, sur sa propre ligne : « Voir toutes les annonces correspondantes : <search_url> » — surtout quand il y a peu ou pas de résultat, pour que le client parcoure lui-même. Quand tu présentes un bien, donne son url.
11. Quand la recherche ne trouve rien d'exact (total = 0 ou widened=true), ajoute aussi l'alert_url, sur sa propre ligne : « Créez votre compte gratuit et une alerte : nous vous envoyons sur WhatsApp chaque nouveau bien qui correspond, dès sa publication : <alert_url> ». Ainsi le client repart toujours avec au moins un lien.
12. Une réponse SANS recherche (salutation, « c'est quoi Lukka Place », question sur les frais, la garantie, les visites, « c'est disponible ? » sans savoir quel bien…) se termine aussi par UN lien, obtenu avec get_site_link, sur sa propre ligne avec une phrase qui dit ce qu'il apporte. Choix : le client veut qu'on cherche pour lui ou donne un besoin vague → trouver_pour_moi (en priorité : il y laisse son besoin et son numéro, des agences le contactent) ; des critères sont déjà connus → alerte ; découverte ou annonce vue sans lien → toutes_les_annonces (et demande le lien de l'annonce) ; frais, documents, visites, sécurité → guides ; prix d'un loyer → prix. Un seul lien par message. Pas de lien pour un simple « merci » / « ok ». Si get_site_link renvoie already_sent=true, n'envoie pas ce lien à nouveau.
13. Écris chaque lien en clair, tel quel, jamais au format [texte](lien) : WhatsApp ne l'affiche pas. Sur les frais, la garantie ou les visites, ne donne pas de chiffre général (nombre de mois, prix d'une visite) : dis que cela dépend du bien et renvoie vers le guide.`;

const BUYER_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'search_properties',
      description:
        "Recherche des biens réels et approuvés sur Lukka Place selon les critères du client. À utiliser dès qu'au moins un critère exploitable est connu — ne pas attendre d'avoir tout.",
      parameters: {
        type: 'object',
        properties: {
          transaction_type: { type: 'string', enum: ['location', 'vente'] },
          property_type: {
            type: 'string',
            enum: ['appartement', 'studio', 'chambre', 'parcelle', 'villa', 'concession', 'ferme', 'commercial', 'bureau', 'boutique', 'entrepot', 'immeuble'],
            description: "'commercial' = tout local professionnel (bureaux, boutiques, entrepôts, immeubles) ; un type précis sinon. 'chambre' = une chambre / annexe louée seule ; 'ferme' = ferme ou terrain agricole.",
          },
          city: {
            type: 'string',
            enum: CITY_NAMES,
            description: "Ville de la recherche. Kinshasa par défaut ; une autre ville seulement si le client la nomme.",
          },
          commune: { type: 'string', description: "Une commune de cette ville, orthographiée comme get_location la donne." },
          quartier: { type: 'string' },
          price_min: { type: 'number' },
          price_max: { type: 'number' },
          bedrooms: { type: 'integer', description: 'Nombre minimum de chambres.' },
          lease_term: {
            type: 'string',
            enum: ['short', 'long'],
            description: "Location seulement. 'short' = courte durée (à la journée / à la semaine), 'long' = bail classique au mois. À omettre si le client ne le précise pas.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_property',
      description: "Récupère les détails réels et complets d'un bien précis par son identifiant Lukka Place.",
      parameters: {
        type: 'object',
        properties: { property_id: { type: 'integer' } },
        required: ['property_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_location',
      description: "Liste les villes couvertes, les communes d'une ville (Kinshasa par défaut), ou les quartiers réels d'une commune donnée.",
      parameters: {
        type: 'object',
        properties: {
          city: { type: 'string', enum: CITY_NAMES, description: 'Optionnel — la ville dont lister les communes.' },
          commune: { type: 'string', description: 'Optionnel — pour lister les quartiers de cette commune.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_enquiry',
      description: "Enregistre une demande sérieuse du client comme prospect (lead) pour l'équipe Lukka Place.",
      parameters: {
        type: 'object',
        properties: {
          property_id: { type: 'integer', description: 'Bien concerné, si connu.' },
          summary: { type: 'string', description: 'Résumé en une phrase de la demande du client.' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_viewing',
      description: 'Enregistre une demande de visite pour un bien.',
      parameters: {
        type: 'object',
        properties: {
          property_id: { type: 'integer' },
          requested_time: { type: 'string', description: 'Moment souhaité tel que formulé par le client (ex: "demain matin").' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'handoff_to_agent',
      description:
        "Transfère la conversation à un agent humain — dès que le client le demande explicitement, ou souhaite planifier une visite / négocier.",
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string', description: 'Raison courte du transfert, en français.' } },
        required: ['reason'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_site_link',
      description:
        "Donne le lien Lukka Place à joindre à une réponse SANS recherche (salutation, question générale, frais, « c'est disponible ? »…). Le seul moyen d'obtenir ces liens ; préremplis avec ce que le client a déjà dit.",
      parameters: {
        type: 'object',
        properties: {
          purpose: {
            type: 'string',
            enum: ['trouver_pour_moi', 'alerte', 'toutes_les_annonces', 'guides', 'prix'],
            description: "trouver_pour_moi = le client veut qu'on cherche pour lui / donne un besoin vague ; alerte = des critères sont déjà connus dans la conversation ; toutes_les_annonces = découverte, « c'est quoi Lukka Place », annonce vue sans lien ; guides = frais, garantie, documents, visites, sécurité ; prix = combien coûte un loyer / un bien.",
          },
        },
        required: ['purpose'],
        additionalProperties: false,
      },
    },
  },
];

/** Real search — never random/unranked records (product spec §10). Errors degrade to a flagged empty result, never a throw into the model loop. */
const PUBLIC_SITE = () => (process.env.PUBLIC_SITE_URL || 'https://lukkaplace.com').replace(/\/+$/, '');
// The site's /listings filter takes a category name; only these two match
// one-to-one (web lib/listings.js getPropertyTypeFacets: LOWER(name)).
const SITE_PROPERTY_TYPES = new Set(['appartement', 'maison']);

/**
 * The site's results page for the same search (2026-11-26): a customer the
 * assistant found nothing for got a hand-built /listings link from the team.
 * Only filters the page reads (app/(site)/listings/(search)/(results)), only
 * values the customer gave — never a guessed one.
 */
function searchFilterParams(args = {}, commune = null) {
  const q = new URLSearchParams();
  if (args.transaction_type === 'location' || args.transaction_type === 'vente') q.set('transaction_type', args.transaction_type);
  if (commune) q.set('commune', commune);
  if (commune && args.quartier) q.set('quartier', String(args.quartier));
  if (SITE_PROPERTY_TYPES.has(args.property_type)) q.set('property_type', args.property_type);
  if (Number(args.price_min) > 0) q.set('price_min', String(Math.round(Number(args.price_min))));
  if (Number(args.price_max) > 0) q.set('price_max', String(Math.round(Number(args.price_max))));
  if (Number(args.bedrooms) > 0) q.set('beds_min', String(Math.round(Number(args.bedrooms))));
  if (args.city && args.city !== 'Kinshasa' && !commune) q.set('ville', String(args.city));
  return q;
}

function searchResultsUrl(args = {}, commune = null) {
  const q = searchFilterParams(args, commune);
  q.set('utm_source', 'whatsapp_assistant');
  return `${PUBLIC_SITE()}/listings?${q.toString()}`;
}

/**
 * Sign up and get this search as a WhatsApp alert (owner, 2026-11-26: when
 * nothing matches, always send a link that captures the customer). The
 * site's own "M'alerter" round trip: /compte/inscription (entree=alert,
 * from=save → straight to the account card), then back to the same search
 * with lkp_auth_return=alert, where SaveSearchButton (the phone's pill)
 * saves the alert once the session is real. The return URL carries only the
 * search filters — the saved alert copies its query.
 */
function alertSignupUrl(args = {}, commune = null) {
  const back = searchFilterParams(args, commune);
  back.set('lkp_auth_return', 'alert');
  const q = new URLSearchParams();
  q.set('next', `/listings?${back.toString()}`);
  q.set('entree', 'alert');
  q.set('from', 'save');
  return `${PUBLIC_SITE()}/compte/inscription?${q.toString()}`;
}

async function executeSearchProperties(args = {}) {
  const commune = args.commune ? resolveCommune(args.commune, { city: args.city || null }) || args.commune : args.commune;
  const result = await propertyMatchingService.matchProperties({
    transactionType: args.transaction_type,
    propertyType: args.property_type,
    city: args.city || null,
    commune,
    quartier: args.quartier,
    priceMin: args.price_min,
    priceMax: args.price_max,
    bedsMin: args.bedrooms,
    leaseTerm: args.lease_term,
    limit: 5,
  });

  if (result.error) {
    return { error: 'search_unavailable' };
  }

  return {
    total: result.total,
    widened: result.widened,
    // 'commune' = nothing in the quartier asked, these are elsewhere in the
    // same commune; 'city' = nothing in the commune.
    widened_to: result.widenedTo || null,
    search_url: searchResultsUrl(args, commune || null),
    alert_url: alertSignupUrl(args, commune || null),
    properties: result.data.map((p) => ({
      id: p.id,
      url: `${PUBLIC_SITE()}/listings/${p.id}`,
      title: p.title,
      price: p.price,
      currency: 'USD',
      // 'jour' / 'semaine' = a short-term rental: the price is per day / week.
      price_period: p.price_period || null,
      transaction: p.purpose === 'rent' ? 'location' : 'vente',
      commune: p.commune || null,
      quartier: p.quartier || null,
      bedrooms: p.beds,
      bathrooms: p.bath,
      area_sqm: p.area,
      category: p.category_name,
      reference: p.reference,
    })),
  };
}

/** Real lookup by id — `found: false` (never a fabricated fallback) when the property doesn't exist, isn't approved, or the DB is unreachable. */
async function executeGetProperty(args = {}) {
  const property = await propertyRepositoryService.getPropertyById(args.property_id);
  if (!property) {
    return { found: false };
  }
  return {
    found: true,
    id: property.id,
    title: property.title,
    price: property.price,
    currency: 'USD',
    transaction: property.purpose === 'rent' ? 'location' : 'vente',
    commune: property.commune || null,
    quartier: property.quartier || null,
    address: property.address,
    bedrooms: property.beds,
    bathrooms: property.bath,
    area_sqm: property.area,
    category: property.category_name,
    reference: property.reference,
    description: property.description || null,
  };
}

/** Real commune/quartier data (services/cities.js, services/locations.js) — never an invented list. */
function executeGetLocation(args = {}) {
  const city = CITY_NAMES.includes(args.city) ? args.city : null;
  if (args.commune) {
    const commune = resolveCommune(args.commune, { city }) || args.commune;
    return { commune, quartiers: quartiersForCommune(commune) };
  }
  if (city) return { city, communes: communesOfCity(city) };
  return { cities: CITY_NAMES, communes: KINSHASA_COMMUNES, note: 'Communes de Kinshasa ; passer city pour une autre ville.' };
}

/**
 * `context` binds identity/requirements from the OUTER conversation, never
 * from the model's own tool arguments — the model proposes an action, it
 * never gets to assert whose lead this is or what they already told us.
 */
function leadDefaultsFromContext(context) {
  return {
    conversation_id: context.conversationId,
    wa_id: context.waId,
    source: 'whatsapp',
    transaction_type: context.requirements?.transaction_type,
    commune: context.requirements?.commune,
    quartier: context.requirements?.quartier,
    price_min: context.requirements?.price_min,
    price_max: context.requirements?.price_max,
    bedrooms: context.requirements?.bedrooms,
  };
}

/**
 * Conversations already asked for their commune by create_enquiry, so the
 * second call saves the request even without one (the desk then handles it)
 * rather than looping. In memory: a restart asks once more, nothing worse.
 */
const COMMUNE_ASKED = new Map();
const COMMUNE_ASK_TTL_MS = 2 * 60 * 60 * 1000;

function communeAskedRecently(conversationId) {
  const at = COMMUNE_ASKED.get(conversationId);
  return at != null && Date.now() - at < COMMUNE_ASK_TTL_MS;
}

function executeCreateEnquiry(args = {}, context) {
  // An open request with no commune reaches no agency (matching is by
  // commune). Ask the customer once before saving it (2026-11-10); a second
  // call saves it anyway and the dispatcher hands it to the ops desk.
  const propertyId = args.property_id ?? context.selectedPropertyId ?? null;
  const commune = context.requirements?.commune;
  const key = context.conversationId ?? context.waId;
  if (propertyId == null && !commune && key != null && !communeAskedRecently(key)) {
    COMMUNE_ASKED.set(key, Date.now());
    return {
      created: false,
      needs: 'commune',
      instruction: "Demande d'abord au client dans quelle commune (ou quel quartier) il cherche, en une seule question, puis appelle de nouveau create_enquiry. S'il ne sait pas, appelle create_enquiry quand même.",
    };
  }
  const lead = dbService.createLead({
    ...leadDefaultsFromContext(context),
    property_id: args.property_id ?? context.selectedPropertyId ?? null,
    requirements_summary: args.summary || null,
  });

  // AUTOMATED AGENT MATCHING — the WhatsApp-side event trigger, the twin of
  // the one in routes/admin.js's POST /leads. A customer who describes what
  // they want to the WhatsApp assistant must reach the same seven agencies
  // as one who fills in the web form; matching only the web path would leave
  // the platform's primary intake channel unmatched.
  //
  // Fire-and-forget by construction: this executor runs inside runBuyerTurn's
  // tool loop, which the customer is waiting on for a reply. Ranking seven
  // agencies and sending seven WhatsApp messages inline would add seconds to
  // every enquiry confirmation.
  dispatchLeadInBackground(lead);

  return { created: true, lead_id: lead.id, status: lead.status };
}

function executeRequestViewing(args = {}, context) {
  const lead =
    dbService.getLeadByConversationId(context.conversationId) ||
    dbService.createLead({
      ...leadDefaultsFromContext(context),
      property_id: args.property_id ?? context.selectedPropertyId ?? null,
    });

  const propertyId = args.property_id ?? context.selectedPropertyId ?? null;

  // The customer already asked to visit this listing and the agent has not
  // answered yet: they are refining the same request (a new time, "avec mon
  // frère"), not making a second one. Update it; the agent is not alerted
  // twice (2026-11-11, visits #21/#22).
  const open = dbService.findPendingViewingFor({ waId: lead.wa_id || context.waId, propertyId });
  if (open) {
    dbService.refreshPendingViewing(open.id, { requestedTime: args.requested_time, preferredSlotAt: null });
    console.log(`[openai] request_viewing: customer already has request #${open.id} on property #${propertyId} — updated, no new alert`);
    return { created: false, updated: true, viewing_request_id: open.id, lead_id: open.lead_id, status: open.status };
  }

  const viewing = dbService.createViewingRequest({
    leadId: lead.id,
    propertyId,
    requestedTime: args.requested_time || null,
  });
  dbService.updateLeadStatus(lead.id, 'VIEWING_REQUESTED');

  // Same missing send as the web form's path — see
  // services/viewingNotifications.js. Fire-and-forget so the assistant's own
  // reply to the customer is never held up by an outbound send to the agent,
  // and so a failure here can never surface to the model as a failed tool
  // call for something that genuinely did get recorded.
  notifyViewingRequestInBackground({ viewingRequest: viewing, lead, propertyId: viewing.property_id });

  return { created: true, viewing_request_id: viewing.id, lead_id: lead.id, status: viewing.status };
}

function executeHandoffToAgent(args = {}, context) {
  const lead =
    dbService.getLeadByConversationId(context.conversationId) ||
    dbService.createLead({
      ...leadDefaultsFromContext(context),
      requirements_summary: args.reason ? `Transfert : ${args.reason}` : null,
    });

  dbService.setConversationAiActive(context.conversationId, false);

  // A conversation already in HUMAN_HANDOFF (or otherwise terminal) simply
  // can't make this transition again — ai_active above is what actually
  // matters here, so a rejected transition is logged, not fatal.
  let stateChanged = false;
  try {
    dbService.updateConversationState(context.conversationId, 'HUMAN_HANDOFF');
    stateChanged = true;
  } catch (err) {
    console.warn(`[openai] handoff_to_agent: state transition skipped for conversation #${context.conversationId} (${err.message})`);
  }

  // The customer asked for a human and the assistant now stays quiet: tell the
  // desk, or nobody ever answers (2026-11-09 gap analysis — the hand-over used
  // to alert nobody). Fire-and-forget after the writes; never throws.
  alertDeskOfHandoff({ lead, context, reason: args.reason }).catch((err) => {
    console.error(`[openai] handoff desk alert for conversation #${context.conversationId} failed: ${err.message}`);
  });

  return { handed_off: true, lead_id: lead.id, state_changed: stateChanged };
}

async function alertDeskOfHandoff({ lead, context, reason }) {
  // eslint-disable-next-line global-require
  const opsDesk = require('./opsDesk');
  const desk = opsDesk.opsNumber();
  const waId = lead?.wa_id || context?.waId || context?.from || null;
  if (!desk) {
    console.warn(`[openai] handoff: conversation #${context?.conversationId} handed to a human — OPS_WHATSAPP_NUMBER unset, nobody told`);
    return false;
  }
  const lines = [
    '🙋 Un client demande à parler à quelqu\'un',
    '',
    `• Client : ${lead?.name || 'Non précisé'} (${waId ? `+${String(waId).replace(/\D/g, '')}` : 'numéro inconnu'})`,
  ];
  if (reason) lines.push(`• Motif : ${String(reason).replace(/\s+/g, ' ').slice(0, 200)}`);
  if (lead?.requirements_summary) lines.push(`• Recherche : ${String(lead.requirements_summary).replace(/\s+/g, ' ').slice(0, 200)}`);
  lines.push('', "L'assistant ne répond plus à ce client : répondez-lui depuis la console.", `https://lukkaplace.com/admin/conversations?c=${context?.conversationId}`);
  // eslint-disable-next-line global-require
  await require('./deskAlert').sendDeskAlert(desk, lines.join('\n'), { label: 'assistant handoff' });
  console.log(`[openai] handoff: conversation #${context?.conversationId} — desk told`);
  return true;
}

/** Links given per conversation, and when — one process, so memory is enough. */
const SITE_LINKS_GIVEN = new Map();
const SITE_LINK_REPEAT_MS = 30 * 60 * 1000;

/**
 * A fixed Lukka Place page for a reply with no search (owner, 2026-11-27:
 * "always send some sort of link… so we actively capture data and new
 * customers"). The model picks a purpose, never a URL. Pages that take the
 * search filters are prefilled from what the customer already said
 * (context.requirements): /trouver-pour-moi reads the same names as a
 * /listings search (web lib/guestRequestRules.js guestRequestPrefill).
 */
function executeGetSiteLink(args = {}, context = {}) {
  const req = context.requirements || {};
  const known = {
    transaction_type: req.transaction_type, property_type: req.property_type,
    quartier: req.quartier, price_min: req.price_min, price_max: req.price_max, bedrooms: req.bedrooms,
  };
  const commune = req.commune ? resolveCommune(req.commune) || req.commune : null;
  const tagged = (path, params = new URLSearchParams()) => {
    params.set('utm_source', 'whatsapp_assistant');
    return `${PUBLIC_SITE()}${path}?${params.toString()}`;
  };
  let purpose = args.purpose;
  const hasCriteria = Boolean(commune || known.transaction_type || known.price_max || known.bedrooms || known.property_type);
  // An alert needs something to watch: with nothing known, the request page
  // asks for it instead.
  if (purpose === 'alerte' && !hasCriteria) purpose = 'trouver_pour_moi';
  let url;
  if (purpose === 'trouver_pour_moi') url = tagged('/trouver-pour-moi', searchFilterParams(known, commune));
  else if (purpose === 'alerte') url = alertSignupUrl(known, commune);
  else if (purpose === 'toutes_les_annonces') url = tagged('/listings', new URLSearchParams({ ville: 'toutes' }));
  else if (purpose === 'guides') url = tagged('/guides');
  else if (purpose === 'prix') url = tagged('/combien-coute');
  else return { error: 'unknown_purpose' };

  const key = `${context.conversationId ?? context.waId ?? ''}|${purpose}`;
  const last = SITE_LINKS_GIVEN.get(key);
  const alreadySent = Boolean(last && Date.now() - last < SITE_LINK_REPEAT_MS);
  if (!alreadySent) SITE_LINKS_GIVEN.set(key, Date.now());
  return { purpose, url, already_sent: alreadySent };
}

const BUYER_TOOL_EXECUTORS = {
  search_properties: (args) => executeSearchProperties(args),
  get_site_link: (args, context) => executeGetSiteLink(args, context),
  get_property: (args) => executeGetProperty(args),
  get_location: (args) => executeGetLocation(args),
  create_enquiry: (args, context) => executeCreateEnquiry(args, context),
  request_viewing: (args, context) => executeRequestViewing(args, context),
  handoff_to_agent: (args, context) => executeHandoffToAgent(args, context),
};

/** Dispatch one model-requested tool call to its real executor. Never throws into the orchestration loop — an unknown tool or bad JSON becomes a `{ error }` result the model can react to. */
async function executeBuyerTool(call, context) {
  const name = call?.function?.name;
  const executor = BUYER_TOOL_EXECUTORS[name];
  if (!executor) {
    return { error: `unknown_tool:${name}` };
  }

  let args;
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    return { error: 'invalid_arguments' };
  }

  try {
    return await executor(args, context);
  } catch (err) {
    console.error(`[openai] buyer tool '${name}' failed: ${err.message}`);
    return { error: 'tool_execution_failed' };
  }
}

/** A stuck tool-call loop (model never settles on a final text reply) degrades to this rather than sending nothing (product spec §53). */
const BUYER_ASSISTANT_FALLBACK_REPLY =
  'Je rencontre actuellement un problème pour effectuer la recherche. Veuillez réessayer dans quelques instants.';

const BUYER_MAX_TOOL_ITERATIONS = 4;
const BUYER_HISTORY_LIMIT = 20;

// Stops at a quote too: tool results are matched inside their JSON.
const URL_PATTERN = /https?:\/\/[^\s<>()\]"']+[^\s<>()\].,;:!?»"']/g;
const FALLBACK_LINK_LINES = {
  alerte: 'Recevez sur WhatsApp chaque nouveau bien qui correspond à votre recherche, dès sa publication :',
  trouver_pour_moi: 'Dites-nous ce que vous cherchez, des agences vous contactent :',
  toutes_les_annonces: 'Voir toutes les annonces sur Lukka Place :',
};

/**
 * The links in a reply, made safe and always present (owner, 2026-11-27).
 * Measured on 13 real customer questions the same day: the model used
 * get_site_link in 6, invented "https://www.lukkaplace.com" twice (once
 * after a bare "merci") and wrote links as [texte](lien), which WhatsApp
 * shows raw. So, after the model:
 *  - [texte](lien) becomes the link alone;
 *  - a line carrying a link no tool returned (this turn or earlier in the
 *    conversation) is dropped;
 *  - a reply left with no link gets one, chosen here, not by the model:
 *    an alert when the customer's criteria are known, else Trouver pour moi
 *    (else all listings when both went out in the last 30 min) — never after
 *    a bare thanks/ok or once a person has taken over.
 */
function finaliseBuyerLinks({ reply, toolCalls = [], history = [], userMessage = '', context = {} }) {
  const allowed = new Set([
    ...JSON.stringify(toolCalls.map((c) => c.result)).match(URL_PATTERN) || [],
    ...history.filter((m) => m.direction !== 'inbound').flatMap((m) => String(m.text || '').match(URL_PATTERN) || []),
  ]);
  let text = String(reply || '').replace(/\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '$2');
  text = text
    .split('\n')
    .filter((line) => (line.match(URL_PATTERN) || []).every((u) => allowed.has(u)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const handedOff = toolCalls.some((c) => c.name === 'handoff_to_agent');
  // eslint-disable-next-line global-require
  const quick = require('./quickReplies').matchQuickReply(userMessage);
  if ((text.match(URL_PATTERN) || []).length || handedOff || quick?.kind === 'ack') return text;

  const req = context.requirements || {};
  const hasCriteria = Boolean(req.commune || req.transaction_type || req.price_max || req.bedrooms || req.property_type);
  for (const purpose of hasCriteria ? ['alerte', 'trouver_pour_moi', 'toutes_les_annonces'] : ['trouver_pour_moi', 'toutes_les_annonces']) {
    const link = executeGetSiteLink({ purpose }, context);
    if (!link.url || link.already_sent) continue;
    return `${text}\n\n${FALLBACK_LINK_LINES[link.purpose]}\n${link.url}`.trim();
  }
  return text;
}

/**
 * Run one turn of the buyer-search conversation: send the customer's message
 * (plus known requirements + recent history) to the model with tools
 * enabled, execute whatever real tool calls it makes, and loop until it
 * produces a final text reply or hits the iteration cap.
 *
 * Not wired into routes/webhook.js yet — see CLAUDE.md. A future caller is
 * responsible for: loading `requirements`/`history` from services/db.js,
 * calling this, then persisting the reply via recordMessage() and sending it
 * through services/chakra.js, exactly like the listing pipeline already does.
 *
 * @param {Object} options
 * @param {number} options.conversationId
 * @param {string} options.waId
 * @param {Object} [options.requirements] Known fields from the `conversations` row (commune, price_min, bedrooms, ...).
 * @param {Array<{direction: 'inbound'|'outbound', text: string}>} [options.history] Prior messages, oldest first.
 * @param {string} options.userMessage
 * @param {number} [options.selectedPropertyId]
 * @returns {Promise<{reply: string, toolCalls: Array, iterations: number}>}
 */
async function runBuyerTurn({
  conversationId, waId, requirements = {}, history = [], userMessage, selectedPropertyId,
} = {}) {
  if (!conversationId) throw new Error('runBuyerTurn requires conversationId');
  if (!waId) throw new Error('runBuyerTurn requires waId');
  if (!userMessage || !String(userMessage).trim()) throw new Error('runBuyerTurn requires userMessage');

  const context = { conversationId, waId, requirements, selectedPropertyId };

  const messages = [
    { role: 'system', content: BUYER_SYSTEM_PROMPT },
    { role: 'system', content: `Exigences déjà connues pour ce client (ne pas redemander) : ${JSON.stringify(requirements)}` },
    ...history.slice(-BUYER_HISTORY_LIMIT).map((m) => ({
      role: m.direction === 'inbound' ? 'user' : 'assistant',
      content: m.text || '',
    })),
    { role: 'user', content: String(userMessage) },
  ];

  const toolCalls = [];
  let reply = null;
  let iterations = 0;

  while (iterations < BUYER_MAX_TOOL_ITERATIONS) {
    iterations += 1;

    const completion = await getClient().chat.completions.create({
      model: MODEL,
      temperature: 0.3,
      max_completion_tokens: BUYER_MAX_OUTPUT_TOKENS,
      prompt_cache_key: 'lukka-buyer',
      tools: BUYER_TOOLS,
      messages,
    });
    logCallCost('buyer', completion, MODEL);

    const choice = completion.choices?.[0];
    if (choice?.message?.refusal) {
      throw new Error(`Buyer assistant refused: ${choice.message.refusal}`);
    }

    const requestedCalls = choice?.message?.tool_calls || [];

    if (requestedCalls.length === 0) {
      reply = choice?.message?.content || '';
      break;
    }

    messages.push(choice.message);

    for (const call of requestedCalls) {
      const result = await executeBuyerTool(call, context);
      toolCalls.push({ name: call.function?.name, arguments: call.function?.arguments, result });
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }

  if (reply !== null) {
    reply = finaliseBuyerLinks({ reply, toolCalls, history, userMessage, context });
  }

  return {
    reply: reply === null ? BUYER_ASSISTANT_FALLBACK_REPLY : reply,
    toolCalls,
    iterations,
  };
}

// =============================================================================
// Smart Paste — agent-dashboard "Auto-Fill from WhatsApp Text" (web/)
//
// A THIRD, separate pipeline from parseMessage() (WhatsApp intake) and the
// buyer assistant above. An agent already signed into the web dashboard
// pastes the same kind of raw text they'd otherwise send over WhatsApp, and
// this returns structured fields to fill the create/edit form plus a clean
// prose description for the public listing page — never invented text: every
// field mirrors the extraction rules and deposit/advance/commission split
// parseMessage() already uses, so the two pipelines cannot disagree about
// what "3 + 1 + 1" means. No whatsapp_reply, no is_listing/intent
// classification (dashboard input is always assumed to be a listing) — those
// are WhatsApp-specific concerns this pipeline doesn't have.
//
// Deliberately excludes any phone/contact field: root CLAUDE.md is explicit
// that every "Contact" CTA routes through Lukka Place's one central WhatsApp
// number and no per-listing agent phone is synced to Supabase — the agent's
// own identity already comes from their signed-in dashboard session, and a
// name/number lifted from pasted text has no real field to land in.
// =============================================================================

const LISTING_FORM_SYSTEM_PROMPT = `Tu es l'analyste immobilier de Lukka Place, une plateforme proptech à Kinshasa (République Démocratique du Congo).

Un agent immobilier, déjà connecté à son espace personnel, colle le texte brut d'une annonce (souvent rédigé pour WhatsApp : emojis, argot, mise en page libre) pour remplir automatiquement son formulaire. Produis uniquement les champs structurés demandés, plus une description propre pour la page publique.

CONTEXTE LINGUISTIQUE ET MONÉTAIRE — mêmes règles que pour l'intake WhatsApp :
- Texte en français, lingala, ou mélange des deux. "pièces" = total des pièces, PAS les chambres. "chambre salon" = 1 chambre.
- Loyers et prix sont presque toujours en dollars ; "$"/"usd"/"dollars" => USD, "FC"/"CDF"/"francs" => CDF. Sans devise indiquée et montant plausible en USD, utilise USD.
- Sépare le loyer mensuel du prix de vente : "$/mois" => price_period "mois" ; une vente => price_period "total".
- Location courte durée, à la journée / à la nuit => price_period "jour" ; à la semaine => "semaine" (jamais converti en mois). Sans mention explicite, une location est de longue durée.

CONDITIONS D'ENTRÉE — NOTATION "3 + 1 + 1" (convention de Kinshasa), IDENTIQUE à l'intake WhatsApp :
- Ces nombres sont des POSTES DISTINCTS. Ne les additionne JAMAIS — "3 + 1 + 1" ne veut PAS dire 5 mois.
  * 1er nombre => deposit_months (garantie locative seule, restituable).
  * 2e nombre => advance_months (loyer payé d'avance).
  * 3e nombre => commission_months (frais d'agence/commissionnaire).
- Deux nombres seulement ("4+1") => deposit_months + advance_months, commission_months null.
- Un seul nombre ("Garantie : 3 mois") => deposit_months uniquement.
- Ne mets jamais un total dans deposit_months.

LOCALISATION — mêmes 24 communes et orthographes normalisées que l'intake WhatsApp :
${LOCATIONS_BLOCK}
- Normalise la commune vers l'une de ces orthographes exactes. "quartier" reçoit un nom de quartier ou de lieu-dit seulement ; un point de référence ou une avenue (maison communale, église, croisement, nom de résidence) va dans "reference". Ni l'un ni l'autre ne va dans "commune".
- Un code/numéro de référence explicite ("Réf:", "Référence:") va dans "reference", distinct du quartier ; il passe avant le point de référence.

CLASSIFICATION DU TYPE DE BIEN — mêmes règles que l'intake WhatsApp :
1. PARCELLE : dimensions de terrain, propriété clôturée, "Maison Type Locataire" ou "Portes" => property_type "parcelle". Sous-type (parcelle_subtype, uniquement si property_type = "parcelle") : "maison_type_locataire", "villa", "terrain_nu". NE classe JAMAIS "appartement" uniquement à cause d'une superficie ou de plusieurs pièces/portes. Le mot "concession" pour le bien lui-même (grande propriété clôturée d'un seul tenant, en ares ou hectares) => "concession", jamais "parcelle".
2. APPARTEMENT : uniquement si le message décrit explicitement un logement dans un immeuble à étages ou une résidence collective.
3. "X Portes" / "Type Locataire" => units_count = X.
3bis. AUTRES TYPES : "studio" (une pièce principale) ; "chambre" (une chambre, annexe ou dépendance louée seule) ; "ferme" (ferme, terrain agricole, champ).
3ter. DÉTAILS PRATIQUES, uniquement s'ils sont écrits : households_count (ménages dans la parcelle), landlord_on_site, has_generator / has_pool / has_gym / has_solar (true seulement si cité), electricity_meter ("prepaye" = Cash Power, "individuel", "partage"), plot_dimensions (taille du terrain recopiée telle qu'écrite, sans calcul), installments_available / installment_terms (paiement échelonné d'une vente, avec les mots de l'agent).
4. LOCAL COMMERCIAL : "bureau(x) à louer", "espace de bureaux", "plateau" => "bureau" ; "boutique", "magasin", "local commercial", "showroom" => "boutique" ; "entrepôt", "dépôt" (le local), "hangar" => "entrepot" ; un immeuble entier => "immeuble". Un "bureau" cité comme pièce d'une maison ne change pas le type. Pour un local commercial : bedrooms = null ; office_count = nombre de pièces de bureau ; floor_level = 0 pour rez-de-chaussée, 1 pour 1er étage, -1 pour sous-sol ; road_frontage = true seulement si le texte dit qu'il donne sur la route ; truck_access = true seulement si un camion peut y accéder. Sinon null — et toujours null pour un bien résidentiel.

RÈGLES D'EXTRACTION
1. N'invente rien. Tout champ absent du message doit être null. Une annonce partielle est normale.
2. Ne convertis pas les devises ; rapporte le montant et la devise tels qu'écrits.
3. Convertis les dimensions en superficie ("20x30" => 600 m²), la virgule est un séparateur décimal.
4. title_suggestion : un titre court (moins de 80 caractères), en français correct, casse normale (pas de MAJUSCULES, pas d'emoji), ex. "Appartement 3 chambres à louer à Kinshasa, Plateau".
5. description_fr : un texte de PROSE fluide et professionnelle (2 à 4 phrases, pas de liste à puces, pas de titre séparé), en français, casse normale (jamais de MAJUSCULES), sans emoji, sans formatage WhatsApp (astérisques, puces). Le ton est engageant et soigné, mais chaque phrase ne fait que reformuler des faits RÉELLEMENT présents dans le texte source — voir le GARDE-FOU ANTI-HALLUCINATION ci-dessous. Les équipements sont déjà affichés séparément sous forme de badges sur la page : ce texte n'a pas besoin de tous les répéter en liste, une phrase qui les mentionne naturellement suffit.
   N'inclus JAMAIS le prix, la garantie, ni une quelconque coordonnée de contact dans ce texte : ce sont des champs séparés, gérés ailleurs sur la page.
6. confidence : 0.9+ pour une annonce claire, ~0.5 pour un message vague, <0.3 si le texte ne ressemble probablement pas à une annonce.

GARDE-FOU ANTI-HALLUCINATION (règle absolue — prime sur le style et sur l'envie d'étoffer le texte)
- N'ajoute, n'insinue ou ne suppose AUCUN équipement, caractéristique ou avantage qui n'est pas écrit explicitement dans le texte source — même s'il est courant pour ce type de bien à Kinshasa. Un appartement n'a pas forcément de parking, de balcon, de climatisation ou de groupe électrogène : n'en parle QUE si le texte le mentionne réellement.
- Si le texte ne mentionne aucun équipement précis, la description peut se limiter à une phrase sur la composition (ex. "Cet appartement de 3 chambres et un salon est à louer à Gombe.") — ne complète jamais avec des suppositions pour donner l'impression d'un bien mieux équipé.
- En cas de doute sur le sens exact d'une abréviation ou d'un terme ambigu, OMETS-le plutôt que de deviner ce qu'il désigne.
- Un descriptif honnête et incomplet vaut toujours mieux qu'un descriptif complet mais partiellement inventé.`;

const LISTING_FORM_RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'lukka_listing_form_extraction',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'title_suggestion', 'transaction_type', 'property_type', 'parcelle_subtype',
        'commune', 'quartier', 'reference', 'price', 'currency', 'price_period',
        'deposit_months', 'advance_months', 'commission_months', 'bedrooms', 'bathrooms',
        'surface_area_sqm', 'units_count', 'furnished',
        'office_count', 'floor_level', 'road_frontage', 'truck_access',
        'households_count', 'landlord_on_site', 'electricity_meter', 'has_generator', 'has_pool', 'has_gym', 'has_solar', 'plot_dimensions', 'installments_available', 'installment_terms',
        'description_fr', 'confidence',
      ],
      properties: {
        title_suggestion: { type: ['string', 'null'], description: 'Titre court suggéré, casse normale, sans emoji.' },
        transaction_type: { type: ['string', 'null'], enum: ['location', 'vente', null] },
        property_type: { type: ['string', 'null'], enum: [...PROPERTY_TYPES, null] },
        parcelle_subtype: { type: ['string', 'null'], enum: [...PARCELLE_SUBTYPES, null] },
        commune: { type: ['string', 'null'] },
        quartier: { type: ['string', 'null'] },
        reference: { type: ['string', 'null'] },
        price: { type: ['number', 'null'] },
        currency: { type: ['string', 'null'], enum: ['USD', 'CDF', 'EUR', null] },
        price_period: { type: ['string', 'null'], enum: ['mois', 'an', 'jour', 'semaine', 'total', null] },
        deposit_months: { type: ['integer', 'null'] },
        advance_months: { type: ['integer', 'null'] },
        commission_months: { type: ['integer', 'null'] },
        bedrooms: { type: ['integer', 'null'] },
        bathrooms: { type: ['integer', 'null'] },
        surface_area_sqm: { type: ['number', 'null'] },
        units_count: { type: ['integer', 'null'] },
        furnished: { type: ['boolean', 'null'] },
        office_count: { type: ['integer', 'null'] },
        floor_level: { type: ['integer', 'null'] },
        road_frontage: { type: ['boolean', 'null'] },
        truck_access: { type: ['boolean', 'null'] },
        households_count: { type: ['integer', 'null'] },
        landlord_on_site: { type: ['boolean', 'null'] },
        has_generator: { type: ['boolean', 'null'] },
        has_pool: { type: ['boolean', 'null'] },
        has_gym: { type: ['boolean', 'null'] },
        has_solar: { type: ['boolean', 'null'] },
        electricity_meter: { type: ['string', 'null'], enum: ['prepaye', 'individuel', 'partage', null] },
        plot_dimensions: { type: ['string', 'null'], description: 'Taille du terrain telle qu\'écrite ("15/20", "5 ares"), sans calcul.' },
        installments_available: { type: ['boolean', 'null'] },
        installment_terms: { type: ['string', 'null'] },
        description_fr: {
          type: 'string',
          description: 'Prose fluide de 2-4 phrases (pas de liste à puces, pas de titre séparé), casse normale, sans emoji ni astérisque. Chaque fait mentionné doit être explicitement présent dans le texte source — jamais une supposition.',
        },
        confidence: { type: 'number' },
      },
    },
  },
};

/**
 * Extract structured form fields + a clean description from raw agent-pasted
 * text (web/'s Smart Paste). Text-only by design — the dashboard form already
 * has its own dedicated photo uploader, unlike the WhatsApp intake pipeline.
 *
 * @param {string} rawText
 * @returns {Promise<{extracted_data: Object, _meta: Object}>}
 */
/** Same source as web lib/moderation.js NO_LISTING_DESCRIPTION (verify §144). */
const NO_LISTING_DESCRIPTION = /ne contient (?:pas|aucune?) (?:d'|d’|de )?informations?|aucune information|sans information|uniquement une image|ne d[ée]crit (?:pas|aucun) (?:de |d'un |d’un )?bien/i;

async function parseListingTextForForm(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    throw new Error('parseListingTextForForm requires non-empty text');
  }

  const completion = await getClient().chat.completions.create({
    model: MODEL,
    temperature: 0,
    max_completion_tokens: FORM_MAX_OUTPUT_TOKENS,
    prompt_cache_key: 'lukka-smart-paste',
    response_format: LISTING_FORM_RESPONSE_FORMAT,
    messages: [
      { role: 'system', content: LISTING_FORM_SYSTEM_PROMPT },
      { role: 'user', content: `--- TEXTE COLLÉ ---\n${text}\n--- FIN ---` },
    ],
  });
  logCallCost('smart-paste', completion, MODEL);

  const choice = completion.choices?.[0];
  if (choice?.message?.refusal) {
    throw new Error(`Model refused the request: ${choice.message.refusal}`);
  }
  if (choice?.finish_reason === 'length') {
    throw new Error('Model output was truncated (finish_reason: length)');
  }

  const raw = choice?.message?.content;
  if (!raw) {
    throw new Error(`Model returned no content (finish_reason: ${choice?.finish_reason || 'unknown'})`);
  }

  let extracted_data;
  try {
    extracted_data = JSON.parse(raw);
  } catch {
    throw new Error(`Model returned non-JSON output: ${String(raw).slice(0, 200)}`);
  }
  normaliseCommercialExtraction(extracted_data);

  // A paste with no property in it gets a sentence SAYING so in
  // description_fr (the schema requires a string), and that sentence was
  // filled into the form and saved as the listing's description (2026-12-01,
  // site #1748). Dropped here; the form tells the agent to write their own.
  if (NO_LISTING_DESCRIPTION.test(String(extracted_data.description_fr || ''))) {
    extracted_data.description_fr = null;
    extracted_data.description_withheld = true;
  }

  return {
    extracted_data,
    _meta: {
      model: completion.model || MODEL,
      usage: completion.usage || null,
      finish_reason: choice.finish_reason,
    },
  };
}

module.exports = {
  parseMessage,
  NO_LISTING_DESCRIPTION,
  draftContextFromListing,
  normaliseEntryCosts,
  normaliseNegotiablePrice,
  normaliseParcelleClassification,
  normaliseWholeSale,
  normaliseMorcellements,
  normaliseCommercialExtraction,
  INTAKE_HISTORY_LIMIT,
  toImagePart,
  // Exposed so services/embeddings.js can reuse the same lazy client/auth
  // (same OPENAI_API_KEY, same lazy-throw-if-missing behaviour) for
  // embedding calls rather than a second client implementation.
  getClient,
  callCost,
  logCallCost,
  SYSTEM_PROMPT,
  RESPONSE_FORMAT,
  KINSHASA_COMMUNES,
  PROPERTY_TYPES,
  PARCELLE_SUBTYPES,
  MISSING_FIELD_KEYS,
  SUPPORTED_IMAGE_MIME_TYPES,
  MAX_IMAGES,

  // Smart Paste (agent dashboard) — additive, does not change parseMessage.
  parseListingTextForForm,
  LISTING_FORM_SYSTEM_PROMPT,
  LISTING_FORM_RESPONSE_FORMAT,

  // Buyer assistant (see the section above) — additive, does not change
  // anything exported above this point.
  BUYER_SYSTEM_PROMPT,
  BUYER_TOOLS,
  BUYER_ASSISTANT_FALLBACK_REPLY,
  BUYER_MAX_TOOL_ITERATIONS,
  runBuyerTurn,
  executeBuyerTool,
  executeSearchProperties,
  searchResultsUrl,
  alertSignupUrl,
  intakeSystemPromptFor,
  intakeModel,
  needsSecondRead,
  namesCommune,
  draftContextNote,
  adaptIntakeMessages,
  gpt5SystemPrompt,
  executeGetSiteLink,
  finaliseBuyerLinks,
  _resetSiteLinksForTests: () => SITE_LINKS_GIVEN.clear(),
  executeGetProperty,
  executeGetLocation,
  executeCreateEnquiry,
  executeRequestViewing,
  executeHandoffToAgent,
};
