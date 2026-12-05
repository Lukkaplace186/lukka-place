import { normaliseUtilities } from './utilityTags';
import { detailsOf } from './listingDetails';

/**
 * The listing page says some facts twice (2026-12-03, owner review): the
 * agent's own bullets under "Caractéristiques principales" ("Courant
 * prépayé", "Propriétaire sur place") and the "Équipements" chips built from
 * the structured fields ("Compteur Cash Power (prépayé)", "Bailleur sur
 * place"). The chip is kept — it is the structured fact, with its icon — and
 * the bullet that only restates it is dropped.
 *
 * Each concept: what makes it an equipment chip (a utility code or a
 * practical detail, the same sources as components/listings/ListingEquipment
 * .js) and the phrasing of a bullet that says the same thing. A bullet that
 * matches no chip on THIS listing is never touched, so nothing the agent said
 * disappears unless the page already says it.
 */
const CONCEPTS = [
  { id: 'meter_prepaye', chip: (c, d) => d.electricity_meter === 'prepaye', bullet: /pr[ée]pay|cash\s*-?\s*power/i },
  { id: 'meter_individuel', chip: (c, d) => d.electricity_meter === 'individuel', bullet: /compteur\s+(individuel|s[ée]par)/i },
  { id: 'meter_partage', chip: (c, d) => d.electricity_meter === 'partage', bullet: /compteur\s+(partag|commun)/i },
  { id: 'landlord_on', chip: (c, d) => d.landlord_on_site === true, bullet: /(propri[ée]taire|bailleur)s?\s+(habite\s+|vit\s+)?(sur\s+(place|la\s+parcelle)|dans\s+la\s+parcelle)/i },
  { id: 'landlord_off', chip: (c, d) => d.landlord_on_site === false, bullet: /(propri[ée]taire|bailleur)s?\s+(absent|non\s+r[ée]sident|n['’]habite\s+pas)/i },
  { id: 'generator', chip: (c, d) => c.includes('groupe') || d.has_generator === true, bullet: /groupe\s+([ée]lectrog|[ée]lectr)|g[ée]n[ée]rateur/i },
  { id: 'solar', chip: (c, d) => c.includes('solaire') || d.has_solar === true, bullet: /solaire/i },
  { id: 'snel', chip: (c) => c.includes('snel_stable'), bullet: /\bsnel\b|courant\s+(stable|permanent|24\s*h)/i },
  { id: 'regideso', chip: (c) => c.includes('regideso'), bullet: /regideso/i },
  { id: 'citerne', chip: (c) => c.includes('citerne'), bullet: /citerne|r[ée]servoir/i },
  { id: 'forage', chip: (c) => c.includes('forage'), bullet: /forage|\bpuits\b/i },
  { id: 'gardiennage', chip: (c) => c.includes('gardiennage'), bullet: /gardien|vigile/i },
  { id: 'cloture', chip: (c) => c.includes('cloture'), bullet: /cl[ôo]tur|mur\s+d['’]enceinte/i },
  { id: 'route', chip: (c) => c.includes('route_asphaltee'), bullet: /asphalt|goudronn/i },
  { id: 'acces', chip: (c) => c.includes('acces_facile'), bullet: /acc[eè]s\s+facile/i },
  { id: 'furnished', chip: (c, d) => d.furnished === true, bullet: /^\s*(enti[eè]rement\s+)?meubl[ée]s?\s*$/i },
  { id: 'unfurnished', chip: (c, d) => d.furnished === false, bullet: /non[\s-]*meubl/i },
  { id: 'pool', chip: (c, d) => d.has_pool === true, bullet: /piscine/i },
  { id: 'gym', chip: (c, d) => d.has_gym === true, bullet: /salle\s+de\s+(sport|gym)|\bgym\b/i },
];

/** The concept ids the listing's "Équipements" chips cover. */
export function equipmentConcepts(listing) {
  const codes = normaliseUtilities(listing?.utilities);
  const details = detailsOf(listing) || {};
  return new Set(CONCEPTS.filter((concept) => concept.chip(codes, details)).map((concept) => concept.id));
}

/** True when this bullet only restates a chip the page shows. */
export function repeatsEquipment(text, concepts) {
  const value = String(text || '');
  if (!value || !concepts?.size) return false;
  return CONCEPTS.some((concept) => concepts.has(concept.id) && concept.bullet.test(value));
}

/** `items` ([{ id, label }]) without the bullets the equipment chips already say. */
export function withoutEquipmentRepeats(items, listing) {
  const concepts = equipmentConcepts(listing);
  if (!concepts.size) return items;
  return items.filter((item) => !repeatsEquipment(item.label, concepts));
}
