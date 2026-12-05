/**
 * Conditions Générales d'Adhésion des Commissionnaires — version 1.4, written
 * by the owner and supplied as a document on 2026-12-05. Copied word for
 * word, like the CGU (lib/legal/termsFr.js): the company's legal text, never
 * rephrased and never translated (article 16: the French version counts).
 *
 * Two owner decisions on the document as supplied (2026-12-05):
 *  - the values the draft held in brackets ([1er janvier 2027], [30] jours,
 *    [7] jours, [72] heures, [15] jours) are final: brackets removed;
 *  - the template line « Avantages principaux : [Ex. accès complet aux
 *    fonctionnalités de la formule Standard] » under « Période d'essai » is
 *    left out until its real wording is supplied.
 *
 * Change it only from a new version of the document, and bump VERSION /
 * dates with it: AGENT_TERMS_VERSION is what an agent's acceptance records
 * (agents.agent_terms_version), so a new version is a new acceptance.
 *
 * A block is a paragraph (string), a bulleted list ({ list: [...] }) or a
 * small heading inside an article ({ heading: '...' }). A paragraph may open
 * with a bold lead (« 3.2 Vérification du numéro. ») as { lead, text }.
 */

export const AGENT_TERMS_VERSION = '1.4';
export const AGENT_TERMS_WRITTEN = '5 novembre 2026';
export const AGENT_TERMS_EFFECTIVE = '6 novembre 2026';

/** The checkbox wording the document's « Acceptation » section names. */
export const AGENT_TERMS_CHECKBOX_FR = "J'accepte les Conditions Générales d'Adhésion";

export const AGENT_TERMS_ARTICLES_FR = [
  {
    id: 'preambule',
    title: 'Préambule',
    blocks: [
      "LukkaPlace est une plateforme numérique de publication d'annonces immobilières (location, vente et terrains) en République Démocratique du Congo, exploitée par la société LukkaPlace TM SARL, société à responsabilité limitée immatriculée au Registre du Commerce et du Crédit Mobilier sous le numéro CD/KNG/RCCM/26-B-01668, dont le siège social est établi au n°34C, Immeuble SOMIP, appartement V2, 3e étage, avenue du Commerce, quartier Commerce, commune de la Gombe, Ville de Kinshasa (ci-après « LukkaPlace »).",
      "Les présentes Conditions Générales d'Adhésion (ci-après « les Conditions ») définissent les droits et obligations des commissionnaires et agents immobiliers qui s'inscrivent sur la plateforme pour y publier des biens. Leur objectif est de bâtir un marché immobilier plus transparent et plus sûr, où les chercheurs de logement peuvent faire confiance aux annonces qu'ils consultent.",
      "Toute inscription en qualité de Commissionnaire vaut acceptation pleine et entière des présentes Conditions.",
    ],
  },
  {
    title: 'Article 1 — Définitions',
    blocks: [
      { lead: 'Plateforme', text: " : le site web, les applications mobiles, le service WhatsApp et tout autre canal exploité par LukkaPlace." },
      { lead: 'Commissionnaire', text: " : toute personne physique ou morale, agissant à titre professionnel, qui s'inscrit sur la Plateforme pour publier des biens immobiliers pour le compte de propriétaires ou de mandants, moyennant une commission versée par ses clients." },
      { lead: 'Annonce', text: ' : toute publication décrivant un bien immobilier disponible à la location ou à la vente, avec ses photos, son prix et ses caractéristiques.' },
      { lead: 'Client', text: " : toute personne (locataire, acquéreur, propriétaire) entrant en relation avec un Commissionnaire par l'intermédiaire de la Plateforme." },
      { lead: 'Abonnement', text: ' : la formule payante ou gratuite souscrite par le Commissionnaire, qui détermine ses droits de publication et ses services.' },
      { lead: 'Badge « Vérifié »', text: " : l'indication affichée sur le profil d'un Commissionnaire dont le numéro de téléphone WhatsApp a été vérifié par LukkaPlace." },
    ],
  },
  {
    title: 'Article 2 — Objet',
    blocks: [
      "Les présentes Conditions régissent l'inscription du Commissionnaire, la souscription à un Abonnement, la publication et la gestion des Annonces, ainsi que les règles de conduite applicables envers les Clients et envers LukkaPlace.",
      "LukkaPlace agit exclusivement comme hébergeur et intermédiaire technique de mise en relation. Elle n'est partie à aucun contrat de bail, de vente ou de mandat conclu entre le Commissionnaire, les propriétaires et les Clients.",
    ],
  },
  {
    title: "Article 3 — Conditions d'inscription et vérification",
    blocks: [
      { lead: '3.1', text: " Pour s'inscrire, le Commissionnaire doit :" },
      {
        list: [
          "être âgé d'au moins 18 ans et avoir la capacité juridique de contracter ;",
          'fournir son nom complet et un numéro de téléphone actif, enregistré sur WhatsApp, dont il est le titulaire ;',
          "indiquer son adresse physique ou celle de son bureau, ainsi que les communes et villes dans lesquelles il exerce ;",
          'pour une agence ou société : indiquer en outre sa dénomination et, le cas échéant, son numéro RCCM.',
        ],
      },
      { lead: '3.2 Vérification du numéro.', text: " LukkaPlace vérifie que le numéro WhatsApp fourni est actif et qu'il est bien utilisé par le Commissionnaire, notamment par l'envoi d'un message ou d'un code de confirmation. À ce stade, LukkaPlace ne vérifie pas systématiquement l'identité des Commissionnaires." },
      { lead: '3.3 Badge « Vérifié ».', text: " Le Badge « Vérifié » est attribué une fois le numéro WhatsApp vérifié. Il atteste uniquement de cette vérification, et non de l'identité du Commissionnaire. Il peut être retiré à tout moment en cas de manquement aux présentes Conditions." },
      { lead: "3.4 Vérification d'identité ultérieure.", text: " LukkaPlace pourra mettre en place, à tout moment, une vérification d'identité complémentaire (pièce d'identité, photo, documents de société). Cette vérification sera alors signalée distinctement sur la Plateforme. Le Commissionnaire s'engage à fournir les documents demandés dans le délai indiqué ; à défaut, LukkaPlace pourra retirer son Badge ou suspendre son compte." },
      { lead: '3.5', text: " LukkaPlace se réserve le droit de vérifier les informations fournies, notamment par appel téléphonique, visite de terrain ou contrôle de références, et de refuser toute inscription sans avoir à motiver sa décision." },
      { lead: '3.6', text: " Le compte est strictement personnel. Le Commissionnaire est seul responsable de la confidentialité de ses identifiants et de toute activité réalisée depuis son compte. Le prêt, la vente ou le partage d'un compte sont interdits." },
      { lead: '3.7', text: " Le Commissionnaire s'engage à informer LukkaPlace sans délai de tout changement de ses informations (numéro, adresse, statut juridique)." },
    ],
  },
  {
    title: 'Article 4 — Statut du Commissionnaire',
    blocks: [
      "Le Commissionnaire exerce son activité en toute indépendance. Aucune disposition des présentes ne crée de lien de subordination, de contrat de travail, de mandat, d'agence ou d'association entre le Commissionnaire et LukkaPlace. Le Commissionnaire ne peut se présenter comme employé, représentant ou agent de LukkaPlace. Il demeure seul responsable du respect de ses obligations fiscales, sociales et administratives.",
    ],
  },
  {
    title: "Article 5 — Période d'essai, abonnement et paiement",
    blocks: [
      { lead: "5.1 Période d'essai.", text: " À son inscription, le Commissionnaire bénéficie d'une période d'essai gratuite, pendant laquelle il peut publier des Annonces dans les limites indiquées sur la Plateforme. Aucun paiement n'est demandé pendant cette période. Sa durée est la suivante :" },
      {
        list: [
          "Offre de lancement : tout Commissionnaire inscrit avant le 1er janvier 2027 bénéficie d'une période d'essai gratuite de deux (2) mois à compter de la date de son inscription ;",
          "À compter du 1er janvier 2027 : tout Commissionnaire nouvellement inscrit bénéficie d'une période d'essai gratuite d'un (1) mois à compter de la date de son inscription.",
        ],
      },
      "La période d'essai n'est accordée qu'une seule fois par Commissionnaire. La création d'un nouveau compte dans le but de bénéficier d'une nouvelle période d'essai est interdite et peut entraîner la suspension des comptes concernés. LukkaPlace se réserve le droit de modifier ou de mettre fin à l'offre de lancement, sans effet sur les périodes d'essai déjà en cours.",
      { lead: "5.2 Fin de la période d'essai.", text: " À l'expiration de la période d'essai, le Commissionnaire qui souhaite continuer à utiliser la Plateforme doit souscrire l'Abonnement mensuel payant. À la date des présentes, LukkaPlace propose une formule unique, la formule « Standard », dont le contenu et le prix en vigueur sont affichés sur la Plateforme :" },
      { heading: "Période d'essai" },
      { list: ['Prix / période : Gratuit — 2 mois (offre de lancement), puis 1 mois'] },
      { heading: 'Standard' },
      {
        list: [
          'Prix / période : 20 USD / mois, hors frais de transaction, soit 45 220 CDF au taux officiel de la Banque Centrale du Congo du 6 novembre 2026 (1 USD = 2 261 CDF)',
          "Avantages principaux : Jusqu'à 30 annonces actives simultanément ; accès au CRM LukkaPlace ; priorité dans la réception des demandes des Clients",
        ],
      },
      "LukkaPlace pourra proposer ultérieurement des formules supérieures, offrant davantage de services. Le Commissionnaire pourra alors passer librement à une formule supérieure ; le changement prend effet à la confirmation du paiement de la nouvelle formule et ouvre une nouvelle période d'un (1) mois, sans remboursement ni report du solde de la formule précédente.",
      "À défaut de paiement à la fin de la période d'essai, les Annonces du Commissionnaire sont désactivées, sans être supprimées, pendant 30 jours. Elles sont réactivées dès confirmation du paiement ; passé ce délai, elles peuvent être supprimées définitivement.",
      { lead: '5.3 Paiement.', text: " Les prix sont exprimés en francs congolais (CDF), conformément à la réglementation en vigueur ; toute équivalence en dollars américains n'est donnée qu'à titre indicatif. Le paiement s'effectue d'avance par Mobile Money (M-Pesa, Orange Money, Airtel Money) ou par tout autre moyen proposé par LukkaPlace, par l'intermédiaire d'un prestataire de paiement tiers." },
      { lead: '5.4 Frais de transaction.', text: " Le prix de l'Abonnement n'inclut pas les frais de transaction prélevés par l'opérateur de Mobile Money, la banque ou le prestataire de paiement. Ces frais, dont le montant est fixé par le prestataire et peut varier, sont entièrement à la charge du Commissionnaire et s'ajoutent au prix de l'Abonnement. Ils ne sont en aucun cas remboursables par LukkaPlace." },
      { lead: '5.5 Durée du service.', text: " Chaque paiement donne droit à un (1) mois de service, calculé à compter de la date de confirmation du paiement. L'Abonnement doit être renouvelé chaque mois par un nouveau paiement, effectué avant l'échéance ; à défaut, les dispositions de l'article 5.2 relatives à la désactivation des Annonces s'appliquent." },
      { lead: '5.6 Absence de remboursement.', text: " Tout paiement effectué est ferme, définitif et non remboursable, en tout ou en partie. En particulier, la résiliation du compte ou l'annulation de l'Abonnement par le Commissionnaire en cours de mois ne donne droit à aucun remboursement, ni total ni au prorata du temps restant : le service reste accessible jusqu'à la fin du mois payé, puis prend fin. Il en va de même lorsque le Commissionnaire cesse d'utiliser la Plateforme ou n'utilise pas l'intégralité de ses droits de publication au cours du mois payé. Seule une indisponibilité de la Plateforme imputable à LukkaPlace pendant plus de 7 jours consécutifs ouvre droit à une prolongation gratuite de l'Abonnement d'une durée équivalente, à l'exclusion de tout remboursement." },
      { lead: '5.7 Modification des tarifs.', text: ' LukkaPlace peut modifier ses tarifs moyennant un préavis de 30 jours. Les nouveaux tarifs s\'appliquent au renouvellement suivant.' },
      { lead: '5.8', text: " Une suspension ou une résiliation pour manquement grave (article 12) n'ouvre droit à aucun remboursement du mois en cours." },
    ],
  },
  {
    title: 'Article 6 — Obligations relatives aux Annonces',
    blocks: [
      { lead: '6.1', text: ' Chaque Annonce doit être exacte, complète et sincère, et notamment :' },
      {
        list: [
          'utiliser des photos réelles et récentes du bien publié, sans retouche trompeuse ni image empruntée à un autre bien ou à internet ;',
          'indiquer le prix réel du loyer ou de vente, la devise, le montant de la garantie locative demandée et le montant de la commission ou des frais de visite éventuels ;',
          "décrire fidèlement le bien : commune, quartier, nombre de pièces, accès à l'eau (REGIDESO, forage) et à l'électricité (SNEL, groupe, solaire), état de la route d'accès et toute autre caractéristique déterminante ;",
          "ne concerner qu'un seul bien par Annonce, sans doublon.",
        ],
      },
      { lead: '6.2', text: " Le Commissionnaire s'engage à retirer ou à marquer comme « Loué » ou « Vendu » toute Annonce dans un délai de 72 heures après que le bien n'est plus disponible. Les Annonces non mises à jour depuis 30 jours peuvent être automatiquement suspendues." },
      { lead: '6.3', text: ' LukkaPlace peut, sans préavis, modérer, modifier la présentation, suspendre ou supprimer toute Annonce qui ne respecte pas les présentes Conditions ou qui fait l\'objet de signalements.' },
    ],
  },
  {
    title: 'Article 7 — Relations avec les Clients et commissions',
    blocks: [
      { lead: '7.1', text: ' La commission du Commissionnaire est convenue librement entre lui et ses Clients, dans le respect de la loi et des usages. Son montant et la partie qui la supporte doivent être communiqués clairement au Client avant toute visite.' },
      { lead: '7.2', text: " Le Commissionnaire s'engage à respecter la législation applicable aux baux, notamment la loi n°15/025 du 31 décembre 2015 relative aux baux à loyer non professionnels, telle que modifiée le cas échéant, en particulier en ce qui concerne le plafond de la garantie locative, et à ne pas encourager le propriétaire à exiger des montants supérieurs aux plafonds légaux." },
      { lead: '7.3', text: " Le Commissionnaire traite tous les Clients avec courtoisie, sans discrimination fondée sur l'origine, l'ethnie, la religion, le sexe, la situation familiale ou le handicap, et respecte les rendez-vous fixés." },
      { lead: '7.4', text: " LukkaPlace ne perçoit aucune commission sur les transactions et n'est pas responsable des sommes échangées entre le Commissionnaire et ses Clients, sauf service de paiement sécurisé expressément proposé par LukkaPlace." },
    ],
  },
  {
    title: 'Article 8 — Pratiques interdites',
    blocks: [
      'Sont strictement interdits, et constituent des manquements graves :',
      {
        list: [
          "publier un bien fictif, déjà loué ou vendu, ou sans l'accord de son propriétaire ;",
          "utiliser une Annonce « appât » à prix artificiellement bas pour attirer des Clients vers d'autres biens ;",
          "exiger un paiement avant toute visite sans l'avoir annoncé, ou exiger des frais non mentionnés dans l'Annonce ;",
          'promettre ou attribuer un même bien à plusieurs Clients ;',
          "usurper l'identité d'un propriétaire, d'une autre agence ou de LukkaPlace ;",
          "copier les Annonces, photos ou textes d'un autre Commissionnaire ;",
          'contourner les mécanismes de la Plateforme (comptes multiples, faux avis, manipulation des classements) ;',
          "harceler, menacer ou intimider un Client, un propriétaire ou un membre de l'équipe LukkaPlace ;",
          "utiliser les données des Clients à d'autres fins que la transaction immobilière concernée.",
        ],
      },
    ],
  },
  {
    title: 'Article 9 — Avis, évaluations et signalements',
    blocks: [
      { lead: '9.1', text: ' Les Clients peuvent évaluer le Commissionnaire et signaler une Annonce ou un comportement. Le Commissionnaire peut répondre publiquement aux avis, de façon courtoise et factuelle.' },
      { lead: '9.2', text: " Tout signalement fait l'objet d'un examen par LukkaPlace, qui peut demander des explications et des pièces justificatives au Commissionnaire. Celui-ci dispose de 72 heures pour répondre, faute de quoi LukkaPlace statue sur la base des éléments disponibles." },
      { lead: '9.3', text: " Il est interdit de publier ou de solliciter de faux avis, ou d'offrir une contrepartie en échange d'un avis." },
    ],
  },
  {
    title: 'Article 10 — Données personnelles',
    blocks: [
      { lead: '10.1', text: " LukkaPlace traite les données personnelles du Commissionnaire (identité, coordonnées, documents, historique d'activité) aux fins de gestion du compte, de vérification, de facturation, de sécurité de la Plateforme et de prévention de la fraude, conformément à la législation congolaise en vigueur, notamment l'Ordonnance-loi n°23/010 du 13 mars 2023 portant Code du numérique. En s'inscrivant, le Commissionnaire consent expressément à ce traitement ; il peut retirer son consentement à tout moment, ce retrait entraînant la clôture de son compte." },
      { lead: '10.2', text: ' Le Commissionnaire accepte que son nom, sa photo, son numéro de contact, ses zones d\'activité et ses évaluations soient affichés publiquement sur la Plateforme.' },
      { lead: '10.3', text: " Le Commissionnaire qui reçoit des données de Clients s'engage à les traiter de manière confidentielle et à ne pas les céder, les revendre ni les utiliser pour de la prospection sans leur consentement." },
      { lead: '10.4', text: ' Certaines données peuvent être hébergées ou traitées par des prestataires techniques situés hors de la République Démocratique du Congo (hébergement, messagerie, paiement). LukkaPlace veille à ce que ces prestataires offrent un niveau de protection adéquat.' },
      { lead: '10.5', text: " Le Commissionnaire peut demander l'accès, la rectification ou la suppression de ses données en écrivant à info@lukkaplace.com, sous réserve des obligations de conservation légales et des besoins de traitement d'un litige en cours." },
    ],
  },
  {
    title: 'Article 11 — Propriété intellectuelle et licence sur le contenu',
    blocks: [
      { lead: '11.1', text: ' La Plateforme, la marque LukkaPlace, son logo, sa mascotte et ses contenus sont la propriété exclusive de LukkaPlace. Aucune utilisation n\'est autorisée sans accord écrit préalable.' },
      { lead: '11.2', text: " Le Commissionnaire garantit détenir les droits sur les photos, vidéos et textes qu'il publie. Il concède à LukkaPlace, pour la durée de publication et 24 mois après, une licence gratuite et non exclusive pour reproduire, adapter (recadrage, filigrane, compression) et diffuser ces contenus sur la Plateforme et dans ses communications promotionnelles, y compris sur les réseaux sociaux." },
    ],
  },
  {
    title: 'Article 12 — Sanctions, suspension et résiliation',
    blocks: [
      { lead: '12.1', text: ' En cas de manquement aux présentes Conditions, LukkaPlace peut, selon la gravité et la répétition des faits :' },
      {
        list: [
          'adresser un avertissement ;',
          'suspendre une ou plusieurs Annonces ;',
          'retirer le Badge « Vérifié » ;',
          'suspendre temporairement le compte ;',
          'résilier définitivement le compte et interdire toute nouvelle inscription.',
        ],
      },
      { lead: '12.2', text: ' En cas de manquement grave (article 8) ou de soupçon sérieux de fraude, LukkaPlace peut suspendre le compte immédiatement et sans préavis, et transmettre les informations pertinentes aux autorités compétentes.' },
      { lead: '12.3', text: " Le Commissionnaire peut résilier son compte à tout moment depuis son espace ou par écrit. La résiliation prend effet à la fin du mois d'Abonnement en cours, sans remboursement (article 5.6)." },
      { lead: '12.4', text: ' Le Commissionnaire peut contester une sanction par écrit dans un délai de 15 jours ; LukkaPlace réexamine le dossier et lui communique sa décision finale.' },
    ],
  },
  {
    title: 'Article 13 — Responsabilité',
    blocks: [
      { lead: '13.1', text: ' Le Commissionnaire est seul responsable du contenu de ses Annonces, de ses engagements envers les propriétaires et les Clients, et des sommes qu\'il perçoit. Il garantit LukkaPlace contre toute réclamation de tiers résultant de ses Annonces ou de ses agissements.' },
      { lead: '13.2', text: " LukkaPlace met en œuvre des moyens raisonnables pour assurer la disponibilité de la Plateforme, sans garantie d'accès ininterrompu, notamment en cas de coupure d'électricité, de réseau internet ou de maintenance." },
      { lead: '13.3', text: " LukkaPlace ne garantit ni un nombre de contacts, ni la conclusion de transactions. LukkaPlace ne répond envers le Commissionnaire que des dommages directs résultant d'une faute prouvée de sa part. Elle n'est pas responsable des pertes indirectes, telles qu'une perte de clients, de commissions ou de chiffre d'affaires." },
    ],
  },
  {
    title: 'Article 14 — Modification des Conditions',
    blocks: [
      "LukkaPlace peut modifier les présentes Conditions. Le Commissionnaire en est informé par notification sur la Plateforme, par SMS, WhatsApp ou e-mail au moins 15 jours avant leur entrée en vigueur. La poursuite de l'utilisation de la Plateforme après cette date vaut acceptation des nouvelles Conditions ; à défaut, le Commissionnaire peut résilier son compte.",
    ],
  },
  {
    title: 'Article 15 — Droit applicable et règlement des litiges',
    blocks: [
      "Les présentes Conditions sont régies par le droit de la République Démocratique du Congo. En cas de différend, les parties s'efforcent de le résoudre à l'amiable dans un délai de 45 jours à compter de sa notification écrite. À défaut d'accord, le litige est porté devant les juridictions compétentes de Kinshasa.",
    ],
  },
  {
    title: 'Article 16 — Dispositions finales',
    blocks: [
      "Si une clause des présentes est déclarée nulle, les autres clauses conservent leur plein effet. Le fait pour LukkaPlace de ne pas se prévaloir d'un manquement ne vaut pas renonciation à s'en prévaloir ultérieurement. Les présentes Conditions sont rédigées en français ; en cas de traduction, la version française fait foi.",
    ],
  },
  {
    id: 'acceptation',
    title: 'Acceptation',
    blocks: [
      "Je soussigné(e) déclare avoir lu, compris et accepté sans réserve les présentes Conditions Générales d'Adhésion des Commissionnaires LukkaPlace.",
      "Pour une inscription en ligne, l'acceptation est matérialisée par la case à cocher « J'accepte les Conditions Générales d'Adhésion » et horodatée par la Plateforme.",
    ],
  },
];
