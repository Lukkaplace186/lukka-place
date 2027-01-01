/**
 * services/availabilityWording.js
 *
 * Does an agent's short typed reply say the home is free, or gone?
 *
 * WHY THIS IS NOT ONE REGEX (2027-01-01)
 * contactTapReplies.js looked for "disponible / dispo / libre / c'est bon"
 * anywhere in the text. "Pas dispo", "Non c'est pas disponible" and "Ezali
 * libre te" (Lingala: it is NOT free) all contain one, so they were read as
 * available, and the storefront could show « Disponibilité confirmée » on a
 * home that was gone.
 *
 * THE TWO MISTAKES DO NOT COST THE SAME
 * A false "available" is published. A false "gone" only asks « Retirer
 * l'annonce ? ». Reading nothing costs nothing. So:
 *   'gone'      the availability word is negated, or a deal is announced
 *   'available' an availability word, no question, and every other word of the
 *               text is known to be harmless (PLAIN_YES)
 *   'unclear'   availability was mentioned, but neither of the above
 *   'not-now'   the negation may be about a day, a visit or a person, not the home
 *   null        nothing about availability
 *
 * Pure functions over a string: no I/O, no model call.
 */

/** Lowercase, no accents, apostrophes to spaces. Punctuation is kept for clauses(). */
function fold(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘'`´-]/g, ' ')
    .replace(/[❌🚫⛔👎✖]/gu, ' xnon ');
}

function editDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

/** "pasdispo", "plusdisponible", "nonlibre": the negation glued to the word. */
const GLUED = /^(pas|pa|plus|plu|non|in)(dispo\w*|libres?)$/;

/** Typed forms → one spelling, so the patterns below stay readable. */
const SPELLINGS = new Map(Object.entries({
  pas: 'ppas pa ps pass paz pad pqs pzs oas aps psa paas',
  plus: 'pplus plu pu pus puls pluus pluss plsu plys pls plis',
  non: 'nn nan no not',
  deja: 'dja dej dejas deha djea',
  cles: 'cle clef clefs clees',
  cest: 'c ces ses',
  libre: 'libres libr lible libe',
  dispo: 'dispos disp dipo dsipo disop dispoo dispot',
}).flatMap(([to, forms]) => forms.split(' ').map((form) => [form, to])));

function spell(token) {
  if (/^ind?i?spo/.test(token)) return 'indispo';
  if (/^disponibilites?$/.test(token)) return 'disponibilite';
  if (/^dispos(e|er|ez|ition|itions)$/.test(token)) return token;
  if (/^disponi?b?l?$/.test(token)) return 'dispo';
  // Not longer than a doubled letter: "disponiblete" is "disponible te".
  if (token.length >= 7 && token.length <= 11 && token[0] === 'd' && editDistance(token, 'disponible') <= 2) return 'dispo';
  return SPELLINGS.get(token) || token;
}

/** Set phrases whose "pas" / "te" negates nothing about the home. */
const IDIOMS = [
  /\b(il )?(n )?(y )?(a )?pas de (soucis?|problemes?|pb|quoi)\b/g,
  /\bn hesite[zr]? pas\b/g,
  /\bca va\b/g,
  /\bpourquoi pas\b/g,
  /\b(likambo|mokakatano|pasi) (eza|ezali)? ?te\b/g,
  /\b(eza|ezali) (likambo|mokakatano|pasi) te\b/g,
];

/** Object pronoun in French ("je te confirme"); every other "te" is the Lingala negation. */
const FRENCH_TE = /\b(je|j|il|elle|on|ils|elles|nous|vous|ca|cela|qui|ne|de|pour|vais|va|peux|peut|veux|doit|dois) te\b/g;

/**
 * The text as clauses of normalised words. A clause ending in "?" is a
 * question: it states nothing, and is marked so it can never count.
 */
function clauses(text) {
  return (fold(text).match(/[^,.;:!?\n()]+[,.;:!?\n()]*/g) || []).map((raw) => {
    const question = /\?/.test(raw);
    let words = raw.replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
      .flatMap((token) => {
        const glued = GLUED.exec(token);
        return glued && !/^in/.test(token) ? [spell(glued[1]), spell(glued[2])] : [spell(token)];
      })
      .join(' ')
      .replace(/\bin (dispo|libre)\b/g, 'indispo')
      .replace(/\bcest est\b/g, 'cest')
      .replace(FRENCH_TE, '$1');
    for (const idiom of IDIOMS) words = words.replace(idiom, ' ');
    words = words.replace(/\s+/g, ' ').trim();
    return { words, question };
  }).filter((clause) => clause.words);
}

const HOME = '(?:appartements?|apparts?|appartment|maisons?|logements?|studios?|parcelles?|villas?|biens?|ndako)';
const FREE = '(?:dispo|libres?)';
/** Words that may sit between a negation and "disponible" without changing what it negates. */
const FILLER = `(?:du|tout|trop|vraiment|malheureusement|actuellement|maintenant|aussi|ete|n|est|sont|cest|rien|de|d|${HOME})`;

/** "pas dispo", "non disponible", "n'est plus libre", "ezali libre te", "haiko dispo". */
const NOT_FREE = [
  /\bindispo\b/,
  new RegExp(`\\b(?:pas|plus|jamais|aucune?|rien|haiko|haipo)(?: ${FILLER}){0,4} ${FREE}\\b`),
  new RegExp(`\\bnon ${FREE}\\b`),
  /\b(?:pas|plus|aucune) (?:de )?disponibilite\b/,
  // Lingala negates at the end of the clause, or right after the word.
  new RegExp(`\\b${FREE} (?:(?:lisusu|mpenza|sikoyo|naino|kaka) )?te\\b`),
  new RegExp(`\\b${FREE}\\b.*\\bte$`),
  new RegExp(`^(?:(?:${HOME}|yango|oyo|non|te|desole) )*(?:ezali|eza|ezalaka) (?:lisusu )?te\\b`),
  /\bplus (?:a|en|sur|au) (?:louer|vendre|location|vente|le marche)\b/,
  /\bne (?:veut|loue|vend) plus(?: (?:louer|vendre))?\b/,
  /\b(?:n est|est|cest) plus(?: la)?$/,
  /\b(?:y|ya|n existe)(?: en)?(?: a)? plus$/,
];

/** An auxiliary that is not itself negated, then the participle with no negation in between. */
const HAS = '(?<!\\b(?:n|ne|n y|ne l|ne les|m) )(?:(?<!\\bnous )(?:a|ont)|avons|avez|vient de|viens de|viennent de)(?: (?!pas|plus|jamais|rien|te)\\w+){0,2}';
const ETRE = '(?<!\\b(?:n|ne) )(?:est|sont|cest|a ete|ont ete)(?: (?:deja|bien|maintenant|finalement))*';
const PAPER = '(?:bail|baux|contrats?|compromis|acte)';
/** Not directly negated: "pas encore loué", "non vendu" say the opposite. */
const UNNEGATED = '(?<!\\b(?:pas|non|jamais|ne)(?: (?:encore|deja|toujours|ete|bien|ete deja))*? )';

/** A deal announced without the word "disponible". */
const DEAL = [
  // Keys taken by the customer, or handed over. The agent holding them ("j'ai
  // pris les clés") or given back ("rendu") is not a deal.
  new RegExp(`\\b${HAS} (?:pris|recu|recupere|eu|remis|donne) (?:\\w+ ){0,2}cles\\b`),
  /\bj ai (?:deja |bien )?(?:remis|donne) (?:\w+ ){0,2}cles\b/,
  /\bcles (?:sont |ont ete )?(?:deja |bien )?(?:remises?|prises?|donnees?)\b/,
  /\bremise des cles (?:est |a ete )?(?:faite|effectuee)\b/,
  // Signed.
  new RegExp(`\\b${PAPER} (?:(?:est|a ete|deja|bien|de location|de vente) )*${UNNEGATED}signee?s?\\b`),
  new RegExp(`\\b(?:${HAS}|j ai(?: deja)?) signe\\b`),
  /\b(?:il|elle|on|client|cliente) a (?:deja )?signer\b/,
  // Paid for the home (never the visit fee, never a bare "il a payé").
  new RegExp(`\\b${HAS} (?:paye|payer|verse|regle|solde) (?:\\w+ ){0,3}(?:garantie|loyers?)\\b`),
  /\b(?:garantie|loyer) (?:est |a ete )?(?:deja |bien )?(?:payee?|versee?|reglee?)\b/,
  // Concluded.
  /\b(?:affaire|marche|deal|vente|location) (?:est )?(?:deja |bien )?(?:conclue?|faite?|bouclee?|done)\b/,
  new RegExp(`\\b(?:${ETRE}|${HAS}|deja) conclue?\\b(?! (?:un |une |le |la )?(?:rdv|rendez|visite))`),
  // Taken, bought, moved in.
  new RegExp(`\\b(?<!\\b(?:n|ne) )l a (?:deja |finalement )?(?:prise?|louee?|louer|achetee?)\\b(?! en )`),
  new RegExp(`\\b${HAS} (?:pris|prend|loue|achete) (?:l|la|le|cette|cet|ce|votre|notre|sa) ?${HOME}\\b`),
  new RegExp(`\\b${HAS} (?:emmenage|demenage dedans)\\b`),
  /\b(?:s est|client|cliente|locataire) (?:est )?(?:deja )?installee?\b/,
  /\b(?:trouve (?:deja )?(?:un |une )?(?:preneur|locataire|acheteur|acquereur)|(?:preneur|locataire|acheteur) (?:deja )?trouve)\b/,
  // Lingala: they have already taken / paid / sold it.
  /\b(?:basi|esi|basili|esili) (?:ba|e|ko)(?:zwi|zui|zwa|zua|zwaki|zuaki|zwami|zwama|futi|futa|futaki|teki|teka|tekaki|tekisi|tekami)\b/,
  /\b(?:bazwi|bazui|bazwaki|bazuaki|batekisi|batekaki) (?:yango|ndako)\b/,
];

/** "déjà loué", "c'est vendu", "a été pris". `louer` for "loué" is a common spelling. */
const TAKEN_AFTER = `(?! (?:en|note|contact|rdv|rendez|langue|son|sa|ses|des|le numero|connaissance|une? ))`;
const TAKEN = [
  new RegExp(`\\b${UNNEGATED}deja (?:ete )?(?:louee?s?|louer|vendue?s?|prise?s?|occupee?s?|attribuee?s?|achetee?s?)\\b${TAKEN_AFTER}`),
  new RegExp(`\\b(?:${ETRE}) (?:louee?s?|louer|vendue?s?|attribuee?s?)\\b`),
  new RegExp(`\\b(?:cest|a ete|ont ete|${HOME} est) (?:prise?s?|occupee?s?)\\b${TAKEN_AFTER}`),
  new RegExp(`\\b${HAS} (?:louee?s?|vendue?s?)\\b`),
  /\bj (?:ai|l ai) (?:deja |bien )?(?:louee?|vendue?)\b/,
];
/** "Loué", "Vendu hier": the word alone. "je loue" is the present tense, not a deal. */
const TAKEN_BARE = new RegExp(`(?<!\\b(?:je|on|tu|il|elle|ils|qui|nous|vous|se) )${UNNEGATED}\\b(?:louee?s?|vendue?s?)\\b`);

/** "pas encore loué": says nothing is concluded; its "pas" is not about "disponible". */
const NOT_TAKEN = /\b(?:(?:n|ne) )?(?:est |sont |cest )?(?:pas|non|jamais) (?:encore |deja |toujours )?(?:ete )?(?:louee?s?|louer|vendue?s?|prise?s?|occupee?s?|attribuee?s?)\b/g;

/** Somebody is (not) free — not the home. */
const PERSON = /\b(?:(?:je )?(?:ne )?(?:suis|serai|serais|sera)|chui|chuis|nazali|naza|tozali|toza|nous (?:ne )?(?:sommes|serons)|on (?:n )?est|(?:clients?|cliente|bailleur|bailleresse|proprietaire|proprio|locataire|occupant|gardien|sentinelle|patron|collegue|agent)(?: (?:n|ne))? (?:est|sont|sera|etait))\b/;

/** A condition, a doubt, a future or a past: not a statement about today. */
const DOUBT = /\b(?:si|peut etre|sera|seront|serait|etait|etaient|bientot|prochainement|presque|a partir|des (?:le|la|que|demain|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)|(?:je )?(?:crois|pense|suppose)|normalement|probablement|sans doute|verifier?|verifie|renseigner?|demander|est ce|esce|esque|va|vont|doit|doivent|(?<!\bne )veut|veulent|voudrait|souhaite|quand|en train|en cours|demain)\b/;

/** The customer took something else: this home is not concerned. */
const ELSEWHERE = /\b(?:ailleurs|(?:pris|loue|louer|signe|achete|trouve) (?:\w+ )?une? autre)\b/;

/** A day, an hour or a visit: "pas dispo demain 10h" is the agent's calendar. */
const CALENDAR = /\b(?:aujourd hui|demain|ce (?:soir|matin|midi)|cet apres|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|week ?end|\d{1,2} ?h(?: ?\d{2})?|visites?|visiter|rdv|rendez)\b/;
/** "il a pris les clés pour visiter" is a visit, not a deal. */
const FOR_VISIT = /\bpour (?:\w+ )?(?:visite|visiter|voir|montrer)\b/;

/**
 * Every word a clear "it is free" may be made of. "available" is read only
 * when NOTHING else is in the text: one letter off "pas", "plus" or "te"
 * ("ppas dispo", "ezali libre tr") is an unknown word, not a yes, and so is
 * "mais", "réservé" or "bientôt". A missed yes costs nothing; add a word here
 * only if it can never weaken or reverse the answer.
 */
const PLAIN_YES = new Set([
  'dispo libre oui ouais ui yes yep ok okay',
  'bonjour bonsoir bjr bsr bjour bsoir salut slt cc hello hey mbote',
  'mr mme monsieur madame maman papa chef boss frere soeur ndeko cher chere lukka place svp stp merci beaucoup bien recu',
  'cest est sont il elle ils elles ca cela reste ezali eza kaka yango ndako oyo ee',
  'toujours tjrs tjr tjs tjours tjrs tj encore actuellement effectivement bel absolument tout fait immediatement vraiment la',
  'je j vous lui leur confirme confirmer dis informe ai deja repondu ecrit contacte appele que qu',
  'le les l cette cet ce votre notre appart apparts maison maisons logement logements villa bien biens annonce',
].join(' ').split(' '));

/**
 * Known words where only a mistyped negation belongs: "la dispo" ("pa dispo"),
 * "ezali libre ce" ("te").
 */
const MISTYPED = new RegExp(`\\bla ${FREE}\\b|\\b${FREE} (?:\\w{1,2}$|(?!je |il )\\w{1,2}\\b)`);

const any = (patterns, words) => patterns.some((pattern) => pattern.test(words));

/**
 * @param {string} text what the agent typed
 * @param {{namesHome?: boolean}} [options] the text also carries a property word
 *   ("l'appartement…"): a bare "loué" is then too weak ("appartement loue" is an advert)
 * @returns {'gone'|'available'|'not-now'|'unclear'|null}
 */
function readAvailability(text, { namesHome = false } = {}) {
  const all = clauses(text);
  const whole = all.map((c) => c.words).join(' ');
  if (!whole) return null;

  let gone = false;
  let free = false;
  let unclear = false;
  let notNow = false;
  for (const { words, question } of all) {
    const notFree = any(NOT_FREE, words);
    const deal = any(DEAL, words);
    const taken = any(TAKEN, words) || (!namesHome && TAKEN_BARE.test(words));
    const isFree = new RegExp(`\\b${FREE}\\b`).test(words) || /\b(?:toujours|tjrs|tjr|encore) la\b/.test(words);
    if (!notFree && !deal && !taken && !isFree) continue;

    const calendar = CALENDAR.test(words) && !/\bdepuis\b/.test(words);
    if (question || DOUBT.test(words) || ELSEWHERE.test(words)) unclear = true;
    else if (deal && !FOR_VISIT.test(words)) gone = true;
    else if (PERSON.test(words)) unclear = true;
    else if (taken) gone = true;
    // "plus dispo" is the home whatever the day; "pas dispo demain" may be the agent.
    else if (notFree) { if (calendar && !/\bplus\b/.test(words)) unclear = true; else gone = true; }
    else if (isFree && !deal) free = true;
    else unclear = true;
    if (notFree) notNow = true;
  }
  if (gone) return 'gone';
  if (notNow) return 'not-now';
  if (!free) return unclear ? 'unclear' : null;

  const words = whole.replace(NOT_TAKEN, ' ').split(' ').filter(Boolean);
  return !unclear && !all.some((clause) => MISTYPED.test(clause.words)) && words.every((word) => PLAIN_YES.has(word)) ? 'available' : 'unclear';
}

module.exports = { readAvailability };
