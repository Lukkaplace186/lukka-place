/**
 * Charte des commissionnaires et agences — the commitments an agent accepts
 * by ticking the box on the agent sign-up form (owner request 2026-12-09).
 * Drafted by Claude from the platform's own rules (CLAUDE.md, the terms in
 * lib/legal/termsFr.js) and submitted to the owner for approval: change it
 * only from the owner's text, and bump CHARTER_VERSION / date with it.
 *
 * A block is a paragraph (string) or a bulleted list ({ list: [...] }).
 */

export const CHARTER_VERSION = '1.0';
export const CHARTER_EFFECTIVE = '9 décembre 2026';

export const CHARTER_SUMMARY_FR = [
  'Je publie uniquement des biens réels, disponibles, que leur propriétaire m’a confiés.',
  'Mes photos montrent le bien lui-même ; le prix, la garantie, l’avance et la commission sont indiqués séparément et sans frais cachés.',
  'Je retire ou marque « Loué / Vendu » un bien dès qu’il n’est plus disponible.',
  'Je réponds aux clients, je respecte les rendez-vous de visite et je ne demande aucun paiement avant la visite.',
  'Je respecte les données des clients et je ne les utilise que pour leur demande.',
];

export const CHARTER_ARTICLES_FR = [
  {
    title: 'Article 1 — Objet',
    blocks: [
      'La présente charte fixe les engagements de tout commissionnaire, agent immobilier ou agence (ci-après « l’Annonceur ») qui publie des annonces sur LukkaPlace. Elle complète les Conditions générales d’utilisation, qui restent applicables.',
      'L’Annonceur l’accepte en cochant la case prévue lors de la création de son compte. LukkaPlace est une plateforme d’annonces : elle n’est ni propriétaire, ni agence, ni partie aux contrats conclus entre l’Annonceur, les propriétaires et les clients.',
    ],
  },
  {
    title: 'Article 2 — Des annonces vraies',
    blocks: [
      'L’Annonceur s’engage à ce que chaque annonce corresponde à un bien réel et disponible au moment de sa publication. En particulier :',
      {
        list: [
          'les photos et vidéos montrent le bien lui-même, jamais un autre bien ni une image trouvée sur internet ;',
          'le prix est le prix réellement demandé, avec sa période (par mois, par jour…) et sa devise ;',
          'la commune, le quartier et la description sont exacts ; un repère est indiqué comme tel ;',
          'aucune information n’est inventée : une donnée inconnue est laissée vide plutôt que devinée.',
        ],
      },
    ],
  },
  {
    title: 'Article 3 — Des coûts d’entrée clairs',
    blocks: [
      'La garantie, l’avance de loyer et la commission sont indiquées séparément, chacune avec son montant ou son nombre de mois. L’Annonceur ne réclame au client aucun frais qui n’a pas été annoncé avant la visite.',
    ],
  },
  {
    title: 'Article 4 — Le mandat du propriétaire',
    blocks: [
      'L’Annonceur ne publie un bien que si son propriétaire, ou une personne autorisée par lui, le lui a confié pour la location ou la vente. Il ne publie pas deux fois le même bien sous des annonces différentes.',
    ],
  },
  {
    title: 'Article 5 — Des annonces à jour',
    blocks: [
      'Dès qu’un bien est loué, vendu ou retiré par son propriétaire, l’Annonceur le marque « Loué / Vendu » ou le retire de LukkaPlace. Il répond aux demandes de mise à jour (« Faites le point ») et corrige sans attendre un prix ou une information qui a changé.',
    ],
  },
  {
    title: 'Article 6 — Les clients',
    blocks: [
      {
        list: [
          'L’Annonceur répond aux clients dans les meilleurs délais, avec courtoisie.',
          'Il respecte les rendez-vous de visite convenus et prévient le client à l’avance s’il ne peut pas venir.',
          'Il ne demande aucun paiement (garantie, avance, commission ou autre) avant que le client ait visité le bien et pu identifier le propriétaire.',
          'Il ne refuse ni ne traite différemment un client en raison de son origine, de sa religion, de son sexe ou de sa situation familiale.',
        ],
      },
    ],
  },
  {
    title: 'Article 7 — Les données des clients',
    blocks: [
      'Le nom et le numéro d’un client transmis par LukkaPlace servent uniquement à répondre à sa demande. L’Annonceur ne les revend pas, ne les transmet pas à des tiers et ne les utilise pas pour d’autres sollicitations sans l’accord du client.',
    ],
  },
  {
    title: 'Article 8 — Manquements',
    blocks: [
      'LukkaPlace relit les annonces avant leur publication et reçoit les signalements des utilisateurs. En cas de manquement à la présente charte, LukkaPlace peut refuser ou retirer une annonce, retirer un badge de vérification, et suspendre ou fermer le compte de l’Annonceur, selon la gravité des faits.',
    ],
  },
  {
    title: 'Article 9 — Modification',
    blocks: [
      'LukkaPlace peut faire évoluer la présente charte. La version en vigueur est publiée sur cette page, avec sa date ; l’Annonceur en est informé et peut être invité à l’accepter à nouveau.',
      'Contact : info@lukkaplace.com.',
    ],
  },
];
