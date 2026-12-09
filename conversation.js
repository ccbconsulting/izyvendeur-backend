// IzyVendeur - Moteur de conversation "catalogue" (vente de produits par variantes)
//
// Reproduit la logique du prototype "Simulateur WhatsApp" : reconnaissance de l'article/couleur/taille
// demandes dans le message du client, verification du stock virtuel (stock reel moins les commandes deja
// Confirmee/Expediee), panier multi-articles, demande des infos de livraison, recapitulatif, confirmation.
//
// Depuis le passage au multi-marchand : ce module exporte une FACTORY (createCatalogEngine(merchantKey))
// au lieu d'un singleton. Chaque marchand "catalogue" possede sa propre instance, avec son propre etat
// (catalogue + commandes + parametres) et ses propres sessions de conversation en cours - aucun risque de
// melanger les clients ou le stock de deux marchands differents, meme s'ils ecrivent au meme moment.

const { PROD_KEYWORDS, DEFAULT_AUTO_CONFIRM_MESSAGE, DEFAULT_AUTO_CONFIRM_MESSAGE_EN, SEED_CATALOG } = require("./catalog");
const remisesLib = require("./remises");
const venteGros = require("./venteGros");
const transferts = require("./transferts"); // Etape 95
const mouvementsLib = require("./mouvements"); // Etape 100 : journal des mouvements de stock
const enseigne = require("./enseigne");
const db = require("./db");
const sessionsPersistantes = require("./sessionsPersistantes");
const sh = require("./shared");
const paiementsLib = require("./paiements"); // Etape 88 : paiement mixte
const cuisineLib = require("./cuisine"); // Etape 104 : cuisine a la commande
const { formatFcfa, piocheParmi, parseAffirmative, parseNegative, parseWantsSomethingElse } = sh;

// Sentinelle "stock illimite" (voir virtualStock ci-dessous) : un article marche "Stock illimite" depuis
// /admin (case a cocher, demandee le 15 septembre 2026 pour les marchands sans inventaire fixe - style
// dropshipping, qui trouvent un article et le postent au coup par coup sans suivre de vraie quantite) est
// traite comme ayant ce nombre de pieces disponibles, plutot que son stockReel reel. Delibermenet enorme
// pour traverser TOUTES les comparaisons existantes (quantite demandee, seuil d'alerte, tri des ruptures a
// surveiller...) sans avoir a modifier chaque site d'appel individuellement : aucune commande realiste ne
// pourra jamais l'atteindre.
const STOCK_ILLIMITE_SENTINELLE = 999999;

// "Commandée" (ajoutee le 16 septembre 2026, pour les marchands style dropshipping - voir plus bas) se
// place entre "Confirmée" et "Expédiée" : le marchand a confirme avec le client PUIS commande l'article
// chez son propre fournisseur. Elle reste une statut "reservant" comme les deux autres, sinon le stock
// redeviendrait disponible pour un autre client pendant que l'article est chez le fournisseur - ce serait
// une regression par rapport au comportement actuel.
const RESERVING_STATUSES = ["Confirmée", "Commandée", "Expédiée"];
const STATUT_LIST = ["Nouvelle", "Confirmée", "Commandée", "Expédiée", "Livrée", "Annulée"];

// Modes de paiement acceptes pour une vente Caisse POS (29 septembre 2026, voir creerVentePos plus bas) -
// volontairement une liste fermee courte pour la V1 (espèces/Mobile Money/carte bancaire, demande
// utilisateur), le reste (credit client, virement...) viendra au fur et a mesure si demande.
const MODES_PAIEMENT_POS_VALIDES = ["especes", "om", "momo", "carte", "cheque"];

// Session de caisse (ouverture/fermeture + billetage, 29 sept 2026) : chaque marchand peut definir SES
// propres reglages (coupures manipulees, seuil de tolerance sur l'ecart, un seul tiroir a la fois ou
// plusieurs simultanes) - voir configCaisse() plus bas. Valeurs de depart raisonnables pour un marchand qui
// n'a encore rien configure, PAS des valeurs figees : coupures FCFA les plus courantes (billets et pieces),
// seuil de tolerance 500 FCFA en dessous duquel aucune justification n'est demandee a la fermeture, et un
// seul tiroir actif a la fois par defaut (le cas le plus frequent : une boutique = un tiroir physique).
const COUPURES_CAISSE_PAR_DEFAUT = [10000, 5000, 2000, 1000, 500, 200, 100, 50, 25];
const CONFIG_CAISSE_PAR_DEFAUT = { seuilEcart: 500, coupures: COUPURES_CAISSE_PAR_DEFAUT.slice(), sessionUnique: true };

// Notifications client automatiques sur changement de statut (ajoutees le 16 septembre 2026, option
// payante superadmin - voir server.js option "optionNotificationsStatut" sur le marchand). Le marchand
// active/desactive independamment chacun de ces 4 statuts (pas "Nouvelle" - creation automatique, ni
// "Confirmée" - deja couverte par le message de confirmation automatique existant) et peut personnaliser
// son propre texte par statut (bilingue) ; un texte par defaut est utilise si le marchand laisse le champ
// vide alors que le statut est active. "{ref}" dans un texte personnalise est remplace par la reference
// de la commande (ex: CMD-0042).
const CLES_STATUT_NOTIF = { "Commandée": "commandee", "Expédiée": "expediee", "Livrée": "livree", "Annulée": "annulee" };
const NOTIF_STATUT_DEFAUT = {
  commandee: {
    fr: "Bonjour ! Votre commande {ref} vient d'être passée auprès de notre fournisseur. Nous vous tiendrons informé(e) de la suite.",
    en: "Hello! Your order {ref} has just been placed with our supplier. We'll keep you posted."
  },
  expediee: {
    fr: "Bonne nouvelle ! Votre commande {ref} a été expédiée. Elle est en route vers vous.",
    en: "Good news! Your order {ref} has been shipped and is on its way."
  },
  livree: {
    fr: "Votre commande {ref} a été livrée. Merci pour votre confiance !",
    en: "Your order {ref} has been delivered. Thank you for your trust!"
  },
  annulee: {
    fr: "Votre commande {ref} a été annulée.",
    en: "Your order {ref} has been cancelled."
  }
};
const STOPWORDS = ["de", "du", "des", "la", "le", "les", "en", "à", "au", "aux", "et", "un", "une", "2", "3"];

// Garde-fou anti-inondation : au-dela de ce nombre de commandes "Nouvelle" (jamais confirmees) creees
// par le MEME numero WhatsApp reel dans cette fenetre de temps, on refuse d'en creer une de plus tant
// qu'une commande precedente n'a pas ete traitee. Fenetre courte pour ne viser que le spam rapide, pas
// un client fidele qui revient a plusieurs reprises sur plusieurs jours/semaines.
const MAX_PENDING_ORDERS_PER_PHONE = 3;
const PENDING_ORDERS_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 heures

const OUVERTURES_PRODUIT = ["Excellent choix !", "Très bon choix !", "Superbe choix !", "Vous avez bon goût !", "Beau choix !"];
const OUVERTURES_PRODUIT_EN = ["Excellent choice!", "Great choice!", "Superb choice!", "You have great taste!", "Nice pick!"];
// Etape 86 : nombre maximum de variantes (couleur + taille) proposees dans UNE seule liste WhatsApp (10 lignes moins les 3 lignes fixes).
const LIGNES_MAX_VARIANTE_UNIQUE = 7;
const OUVERTURES_COULEUR = ["Jolie couleur !", "Bon choix de couleur !", "Ça va très bien !", "Très élégant !"];
const OUVERTURES_COULEUR_EN = ["Lovely color!", "Great color choice!", "That looks great!", "Very elegant!"];
const OUVERTURES_DISPO = ["Parfait,", "Très bien,", "Super,", "Excellente nouvelle,"];
const OUVERTURES_DISPO_EN = ["Perfect,", "Great,", "Awesome,", "Great news,"];
const OUVERTURES_AJOUT = ["Très bien !", "Parfait !", "Excellent !", "Noté !", "Top !"];
const OUVERTURES_AJOUT_EN = ["Great!", "Perfect!", "Excellent!", "Got it!", "Awesome!"];
const OUVERTURES_RECAP = ["Très bien !", "Parfait, on y est presque !", "Super !"];
const OUVERTURES_RECAP_EN = ["Great!", "Perfect, almost there!", "Awesome!"];
// Formule de politesse ajoutee APRES le message quand le client ne confirme pas sa commande (repond
// "non" a la confirmation automatique) - meme principe de pool tire au hasard que les OUVERTURES_*
// ci-dessus (jamais la meme formule a chaque fois), mais en cloture plutot qu'en ouverture : la commande
// reste enregistree et sera confirmee manuellement par le marchand, donc on remercie le client pour son
// interet plutot que de le laisser sur un message sec.
const REMERCIEMENTS_DECLIN = ["Merci pour votre confiance !", "Merci pour votre intérêt !", "Merci et à bientôt !", "Merci pour votre visite !"];
const REMERCIEMENTS_DECLIN_EN = ["Thank you for your trust!", "Thanks for your interest!", "Thank you, see you soon!", "Thanks for stopping by!"];

// Tire une ouverture aleatoire dans la bonne langue pour cette session (evite de repeter
// `piocheParmi(sh.t(session, POOL_FR, POOL_EN))` a chaque point d'appel).
function ouverture(session, poolFr, poolEn) {
  return piocheParmi(sh.t(session, poolFr, poolEn));
}

function seedState() {
  return {
    catalog: JSON.parse(JSON.stringify(SEED_CATALOG)),
    orders: [],
    nextId: 1,
    settings: {
      autoConfirmMessage: DEFAULT_AUTO_CONFIRM_MESSAGE,
      autoConfirmMessageEn: "",
      caisse: Object.assign({}, CONFIG_CAISSE_PAR_DEFAUT, { coupures: COUPURES_CAISSE_PAR_DEFAUT.slice() })
    },
    inventorySnapshots: [], // instantanés d'inventaire enregistrés depuis l'onglet Rapports (voir plus bas)
    listeAttenteReassort: [], // clients ayant demandé à être prévenus au réassort d'un article en rupture (voir plus bas)
    caisseSessions: [], // sessions d'ouverture/fermeture de caisse (Caisse POS, voir plus bas)
    nextCaisseSessionId: 1,
    ventesAttente: [], // Etape 88 : paniers de la Caisse mis en attente (aucune reservation de stock)
    nextAttenteId: 1,
    restauration: { tables: [], categoriesPoste: {} }, // Etape 89 : mode restauration (tables, postes cuisine/bar)
    additions: [], // Etape 89 : additions ouvertes (une par table)
    nextAdditionId: 1,
    additionsAnnulees: [], // Etape 89 : trace compacte des additions annulees
    clientsPos: [], // Etape 90 : fiches clients de la Caisse
    nextClientPosId: 1,
    reglementsClients: [], // Etape 90 : reglements de dettes clients
    nextReglementId: 1,
    coutsVentes: {}, // Etape 90 : cout fige de chaque vente de caisse (marge) - hors commande
    ventesCles: {}, // Etape 91 : cles d'idempotence des ventes de caisse { cle: { id, t } } (anti-doublon, ventes hors ligne)
    creditConfig: { delaiJours: 30, plafondParDefaut: 0 }
  };
}

// Numero de telephone reserve, utilise UNIQUEMENT par le Simulateur WhatsApp de /admin (jamais un vrai
// client). Les commandes creees sous ce numero sont marquees source:"simulateur" et exclues partout
// ailleurs (stock virtuel reel, listes/rapports de commandes) pour qu'un test depuis /admin ne puisse
// JAMAIS affecter ce que voient les vrais clients ni polluer les vraies statistiques du marchand.
const PHONE_SIMULATEUR = "SIMULATEUR";

// Etat de depart SANS article de demonstration (second volet d'un marchand hybride, Etape 47).
function seedStateVide() {
  const e = seedState();
  e.catalog = [];
  return e;
}

// `options.envoyer(destinataire, texte)` envoie un message WhatsApp a N'IMPORTE QUEL numero (utilise pour
// les reponses manuelles du marchand a un client mis en pause) ; `options.notifierMarchand(typeAlerte,
// params)` envoie une alerte au numero de notification personnel du marchand (no-op si non configure) —
// `typeAlerte` choisit le template ("humain", "commande_confirmee", ...) et `params` est la liste de
// valeurs BRUTES (pas de texte deja mis en forme) a inserer dans ses variables, dans l'ordre attendu par
// ce template. C'est server.js qui choisit, a cet endroit, d'envoyer un template WhatsApp approuve ou un
// texte libre de repli. Les deux fonctions sont fournies par server.js, qui seul connait le token
// WhatsApp et le phone_number_id de ce marchand.
function createCatalogEngine(merchantKey, options) {
  let state = null;
  const sessions = {};
  const conversationsHumain = {}; // memoire seulement (comme `sessions`) - voir shared.js
  const envoyer = (options && options.envoyer) || (async () => {});
  // Etape 85 : envoi PROACTIF au client (hors reponse a son dernier message) : le serveur ne l'envoie que si la fenetre de service de
  // 24 h est ouverte (sinon WhatsApp refuserait le texte libre, ou facturerait un modele) - voir server.js. Sans cette option
  // (tests, ancien appelant) : meme comportement qu'avant (envoyer).
  const envoyerProactif = (options && options.envoyerProactif) || (async (destinataire, texte) => { await envoyer(destinataire, texte); return { ok: true, canal: "texte" }; });
  const notifierMarchand = (options && options.notifierMarchand) || (async () => {});
  // Etape 78 : true si le super-administrateur a debloque l'option payante « Vente en gros » pour ce marchand (fournie par server.js).
  const grosActif = (options && typeof options.venteGrosActive === "function") ? options.venteGrosActive : () => false;
  // Etape 84 : true si le super-administrateur a debloque le volet « Enseigne » (reseau de magasins) pour ce marchand (fournie par server.js).
  const enseigneActive = (options && typeof options.enseigneActive === "function") ? options.enseigneActive : () => false;
  // Etape 104 : true si le super-administrateur a debloque l'option « Cuisine a la commande » pour ce marchand (fournie par server.js, lue en direct).
  const cuisineActive = (options && typeof options.cuisineActive === "function") ? options.cuisineActive : () => false;
  // `options.envoyerImage(destinataire, url, legende)` envoie une photo d'article via WhatsApp (voir
  // storage.js pour l'hebergement, server.js pour l'appel a l'API Graph). No-op si non fourni (compatible
  // avec d'anciens appels/tests qui ne passent pas cette option).
  const envoyerImage = (options && options.envoyerImage) || (async () => {});
  // Etape 80 : si true (fourni par server.js), la photo de l'article n'est PAS envoyee seule : elle est mise en attente sur la session et
  // server.js l'integre en en-tete du message a boutons de quantite (1 message au lieu de 2). Sans cette option : envoi separe, comme avant.
  const photoEnEnteteActive = (options && typeof options.photoEnEntete === "function") ? options.photoEnEntete : () => false;
  // `options.journaliser(telephone, de, texte)` enregistre durablement un message dans le journal complet
  // des conversations (voir db.js) - pour l'onglet "Historique" de /admin. Toujours appele en
  // fire-and-forget (jamais attendu, jamais laisse faire planter la conversation en cas d'echec).
  const journaliserOption = (options && options.journaliser) || (async () => {});
  function journaliser(telephone, de, texte) {
    if (!telephone || telephone === PHONE_SIMULATEUR) return; // jamais le Simulateur dans le vrai journal
    journaliserOption(telephone, de, texte).catch((erreur) =>
      console.error("[" + merchantKey + "] Echec de journalisation de la conversation :", erreur)
    );
  }
  // Glisse la mention "un conseiller reste disponible" UNE SEULE fois par client, a sa toute premiere
  // reponse - memoire seulement (comme `sessions`/`conversationsHumain`) : un redemarrage remet a zero,
  // ce qui n'est pas grave (au pire un client tres occasionnel la revoit un jour).
  const humanHintDonne = {};
  // Etape 47 (marchand hybride) : le SECOND moteur d'un marchand hybride partage son identifiant (journal des
  // conversations, alertes) mais range son etat sous une cle distincte (`options.cleEtat`), pour ne jamais
  // melanger catalogue et rendez-vous ; `options.sansDonneesDemo` evite d'y semer les articles/services de
  // demonstration (le marchand n'a encore rien configure dans ce volet). Absents = comportement d'avant.
  const cleEtat = (options && options.cleEtat) || merchantKey;

  // Etape 72 : sauvegarde des sessions de conversation (voir sessionsPersistantes.js). Durees de vie : une saisie
  // intermediaire (quantite, couleur, adresse...) est abandonnee apres 24 h sans message ; le PANIER et la commande en
  // attente de confirmation sont conserves jusqu'a 30 jours ; la langue choisie 90 jours.
  const persistance = sessionsPersistantes.creer({
    cle: cleEtat, sessions, conversationsHumain, ignorer: [PHONE_SIMULATEUR],
    regle: (s, age) => {
      const J = sessionsPersistantes.JOUR_MS;
      if (age > sessionsPersistantes.DUREE_MAX_JOURS * J) return null;
      if (age <= J) return s;
      const aUnPanier = (s.cart && s.cart.length) || s.pendingOrderId;
      if (aUnPanier && age <= 30 * J) {
        if (s.stage === "idle" && !s.pendingChoice && !s.attenteChoixContactHumain) return s;
        if (s.stage === "awaiting_order_confirmation" || s.stage === "awaiting_order_correction") return s;
        const neuve = freshSession(s); neuve.gros = null; neuve.cart = s.cart || []; neuve.fromPhone = s.fromPhone;
        if (s.editOrderId && neuve.cart.length) neuve.editOrderId = s.editOrderId; // Etape 73 : le panier est la copie d'une commande en cours de modification
        return neuve;
      }
      const neuve = freshSession(s); neuve.gros = null; neuve.fromPhone = s.fromPhone;
      return neuve;
    }
  });

  // A appeler une seule fois, au demarrage du serveur, AVANT de traiter le moindre message pour ce marchand.
  async function init() {
    state = await db.initMerchantState(cleEtat, options && options.sansDonneesDemo ? seedStateVide : seedState);
    if (!state.settings) state.settings = { autoConfirmMessage: DEFAULT_AUTO_CONFIRM_MESSAGE };
    if (!state.inventorySnapshots) state.inventorySnapshots = [];
    if (!state.listeAttenteReassort) state.listeAttenteReassort = [];
    state.gros = venteGros.assurer(state.gros); // Etape 78
    state.enseigne = enseigne.assurer(state.enseigne); // Etape 84
    state.mouvements = mouvementsLib.assurer(state.mouvements); // Etape 100
    state.transferts = transferts.assurer(state.transferts); // Etape 95 (bons de transfert : stockes dans l'etat du compte principal du groupe)
    // Retro-compatibilite (29 sept 2026) pour un marchand deja existant avant l'ajout des sessions de
    // caisse : jamais de migration forcee de son etat, juste des valeurs de depart s'il ne les a pas encore.
    if (!state.settings.caisse) state.settings.caisse = Object.assign({}, CONFIG_CAISSE_PAR_DEFAUT, { coupures: COUPURES_CAISSE_PAR_DEFAUT.slice() });
    if (!state.caisseSessions) state.caisseSessions = [];
    if (!state.nextCaisseSessionId) state.nextCaisseSessionId = 1;
    if (!state.ventesAttente) state.ventesAttente = []; // Etape 88
    if (!state.nextAttenteId) state.nextAttenteId = 1;
    if (!state.restauration) state.restauration = { tables: [], categoriesPoste: {} }; // Etape 89
    if (!state.additions) state.additions = [];
    if (!state.nextAdditionId) state.nextAdditionId = 1;
    if (!state.additionsAnnulees) state.additionsAnnulees = [];
    if (!state.clientsPos) state.clientsPos = []; // Etape 90
    if (!state.nextClientPosId) state.nextClientPosId = 1;
    if (!state.reglementsClients) state.reglementsClients = [];
    if (!state.nextReglementId) state.nextReglementId = 1;
    if (!state.ventesCles) state.ventesCles = {}; // Etape 91
    if (!state.coutsVentes) state.coutsVentes = {};
    if (!state.creditConfig) state.creditConfig = { delaiJours: 30, plafondParDefaut: 0 };
    await persistance.charger();
  }

  function saveState() {
    if (!state) return;
    db.persistMerchantState(cleEtat, state).catch((erreur) => {
      console.error("[" + merchantKey + "] Erreur de sauvegarde de l'etat (la derniere modification pourrait etre perdue au redemarrage) :", erreur);
    });
  }

  // `precedente` (optionnel) : session existante dont on veut CONSERVER la langue deja choisie (et le fait
  // que la porte bilingue a deja ete montree) lors d'une reinitialisation en cours de conversation (voir
  // les 3 points d'appel "Object.assign(session, freshSession(session))" plus bas, apres confirmation ou
  // refus de commande) - un client qui vient de commander ne doit pas se refaire redemander sa langue.
  function freshSession(precedente) {
    return {
      stage: "idle",
      cart: [],
      productId: null,
      couleur: null,
      taille: null,
      quantite: null,
      telephone: null,
      adresse: null,
      pendingOrderId: null,
      // "fr"/"en" une fois choisie par le client (voir handleMessage, porte bilingue) - null tant qu'elle
      // ne l'est pas encore. `gateLangueEnvoyee` distingue "jamais montree" (on la montre) de "montree,
      // reponse en attente" (on interprete le prochain message comme la reponse) - voir handleMessage.
      langue: precedente ? precedente.langue : null,
      gateLangueEnvoyee: precedente ? precedente.gateLangueEnvoyee : false,
      // "livraison" ou "retrait" une fois que le client a choisi (uniquement si le marchand a configure
      // une adresse de retrait en boutique, voir retraitConfigure() plus bas - sinon la question n'est
      // jamais posee et modeLivraison reste "livraison" par defaut sur la commande, comme avant).
      modeLivraison: null,
      // Etape 78 (vente en gros) : grossiste identifie { id, nom, methode } (conserve apres une commande, perdu apres 24 h d'inactivite),
      // question « etes-vous grossiste ? » deja posee dans ce parcours.
      gros: precedente ? (precedente.gros || null) : null,
      grosDemande: false,
      // Etape 84 (volet enseigne) : magasin choisi (conserve), creneau de retrait, menus en cours.
      magasinId: precedente ? (precedente.magasinId || null) : null,
      creneau: null, ensOptions: null, menuEns: null, ensQuartier: null, ensOffset: 0, ensJour: null, ensApresMagasin: null, ensTexteApres: null,
      // true UNIQUEMENT quand la reponse de CE tour est un "quel article vous interesse ?" (les autres
      // moments ou stage vaut aussi "idle" - ex: en plein choix de couleur/taille, ou juste apres un
      // "merci pour votre commande" - ne doivent PAS re-proposer la liste des articles). Voir
      // getEtatSession(), utilise par server.js pour decider d'envoyer une liste WhatsApp cliquable.
      pretPourChoix: false,
      // Non-null UNIQUEMENT quand la reponse de CE tour demande de choisir une couleur, une taille, ou
      // une variante alternative (rupture de stock) - meme principe que pretPourChoix ci-dessus, pour que
      // server.js puisse proposer une liste cliquable de couleurs/tailles en plus du texte libre existant.
      // Forme : { type: "couleur"|"taille"|"variante", options: [...] } (voir processMessage plus bas).
      pendingChoice: null,
      // Etape 104 (cuisine a la commande) : { jour: "today"|"tomorrow", date, heure, estimee } une fois le jour/l'heure choisis.
      cuisine: null
    };
  }

  function getSession(fromPhone) {
    if (!sessions[fromPhone]) sessions[fromPhone] = freshSession();
    sessions[fromPhone].fromPhone = fromPhone;
    return sessions[fromPhone];
  }

  function parseQuantity(text) {
    const m = text.match(/\d+/);
    if (m) return parseInt(m[0], 10);
    const words = { un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10 };
    const t = text.toLowerCase();
    for (const w in words) {
      if (new RegExp("\\b" + w + "\\b", "i").test(t)) return words[w];
    }
    return null;
  }

  function itemsTotal(items) {
    return items.reduce((s, it) => s + it.prixUnitaire * it.quantite, 0);
  }

  // Etape 52 : "-" (ou "—") est la couleur par defaut des articles sans couleur (ex: parfums). Il ne doit
  // jamais s'afficher au client : joindreVariante ignore ces valeurs vides/placeholder.
  function joindreVariante(sep) {
    const parts = Array.prototype.slice.call(arguments, 1).filter((x) => {
      const t = String(x == null ? "" : x).trim();
      return t !== "" && t !== "-" && t !== "—" && t !== "–";
    });
    return parts.join(sep);
  }

  function describeItems(items) {
    return items
      .map((it) => "• " + it.produit + " — " + joindreVariante(" · ", it.couleur, it.taille) + " × " + it.quantite + " — " + formatFcfa(it.prixUnitaire * it.quantite))
      .join("\n");
  }

  function describeItemsNumbered(items) {
    return items
      .map((it, i) => (i + 1) + ". " + it.produit + " — " + joindreVariante(" · ", it.couleur, it.taille) + " × " + it.quantite + " — " + formatFcfa(it.prixUnitaire * it.quantite))
      .join("\n");
  }

  // Texte du panier avec position numerotee de chaque article, pour que le client puisse en retirer un en
  // indiquant simplement son numero (voir le stage "viewing_cart" plus bas) - utilise a la fois pour
  // l'affichage initial et pour le rappel apres une action (retrait, numero invalide, texte incompris...).

  // ---------------- Etape 78 : vente en gros ----------------
  // Option payante debloquee par le super-administrateur seul (voir server.js, optionVenteGros). Les prix de gros viennent de la grille
  // du marchand (state.gros.regles, voir venteGros.js) : le panier est RETARIFE a chaque changement, a partir du prix de detail du
  // catalogue. Un grossiste reconnu (numero WhatsApp, code ou numero saisi) obtient le prix de gros sans minimum ; un client ordinaire
  // l'obtient quand le total de pieces de sa commande (toutes tailles melangees) atteint le palier.
  const GROS_ESSAIS_MAX = 3;
  const GROS_VERROU_MS = 30 * 60 * 1000;
  const grosEssais = {}; // telephone -> { n, jusqua } (memoire seulement)
  const RE_TARIFS_GROS = /(tarifs?|prix|grille|conditions?|offres?)\s+(de\s+|du\s+|en\s+)?gros|wholesale\s+(prices?|rates?|tariffs?|offers?)|^\s*gros\s*$/i;
  // Chemin discret, jamais propose dans les menus : un grossiste qui ecrit d'un autre numero peut annoncer de lui-meme « code grossiste ».
  const RE_CODE_GROSSISTE = /(mon\s+)?code\s+(de\s+)?grossiste|wholesaler\s+code|je\s+suis\s+(un\s+)?grossiste|i\s+am\s+a\s+wholesaler/i;
  const RE_DEVENIR_GROSSISTE = /devenir\s+(un\s+|une\s+)?grossiste|become\s+(a\s+)?wholesaler|je\s+(veux|voudrais|souhaite)\s+(etre|être)\s+grossiste/i;

  function grosOperationnel() {
    return grosActif() && !!state && venteGros.assurer(state.gros).regles.length > 0;
  }
  function grossisteDeSession(session) {
    if (!session.gros) return null;
    if (!grosActif() || !state) { session.gros = null; return null; }
    const g = venteGros.assurer(state.gros).grossistes.filter((x) => x.id === session.gros.id)[0];
    if (!g || g.actif === false) { session.gros = null; return null; }
    return g;
  }
  // Numero WhatsApp deja enregistre comme grossiste : reconnu sans rien demander au client.
  function reconnaitreGrossiste(session) {
    if (!grosActif() || !state || session.gros) return;
    if (!session.fromPhone || session.fromPhone === PHONE_SIMULATEUR) return;
    const g = venteGros.trouverParTelephone(state.gros, session.fromPhone);
    if (g) session.gros = { id: g.id, nom: g.nom, methode: "telephone" };
  }
  function retarifer(session) {
    if (!grosOperationnel()) { session.grosManque = null; return null; }
    const estG = !!grossisteDeSession(session);
    const items = session.cart.map((it) => {
      const v = findVariant(it.productId, it.couleur, it.taille);
      return { productId: it.productId, taille: it.taille, prixDetail: v ? v.prix : (it.prixDetail || it.prixUnitaire), quantite: it.quantite };
    });
    const r = venteGros.tarifer(state.gros, items, estG, venteGros.assurer(state.gros).paliersAuto);
    session.cart.forEach((it, i) => {
      it.prixUnitaire = r.prix[i];
      if (r.appliques[i]) { it.prixDetail = items[i].prixDetail; it.gros = true; } else { delete it.prixDetail; delete it.gros; }
    });
    session.grosManque = r.manque;
    return r;
  }
  // Ligne d'information sous le total d'un panier : prix de gros applique, ou combien d'articles manquent pour l'obtenir.
  function noteGrosPanier(session) {
    if (!grosOperationnel()) return "";
    const appliques = session.cart.some((it) => it.gros);
    const g = grossisteDeSession(session);
    if (appliques) {
      return "\n" + (g
        ? sh.t(session, "Prix de gros appliqués (" + g.nom + ").", "Wholesale prices applied (" + g.nom + ").")
        : sh.t(session, "Prix de gros appliqués.", "Wholesale prices applied.")) + noteManque(session, true);
    }
    return noteManque(session, false);
  }
  function noteManque(session, deja) {
    const m = session.grosManque;
    const cfg = venteGros.assurer(state.gros);
    if (!cfg.paliersAuto || !cfg.tarifsVisibles) return ""; // l'astuce n'existe que si le marchand montre ses tarifs de gros ET accorde les paliers
    if (!m || !(m.pieces > 0) || grossisteDeSession(session)) return "";
    return "\n" + (deja
      ? sh.t(session, "Astuce : ajoutez " + m.pieces + " article" + (m.pieces > 1 ? "s" : "") + " pour débloquer d'autres prix de gros.", "Tip: add " + m.pieces + " more item" + (m.pieces > 1 ? "s" : "") + " to unlock further wholesale prices.")
      : sh.t(session, "Astuce : ajoutez " + m.pieces + " article" + (m.pieces > 1 ? "s" : "") + " pour obtenir le prix de gros.", "Tip: add " + m.pieces + " more item" + (m.pieces > 1 ? "s" : "") + " to get the wholesale price."));
  }
  function messageTarifsGros(session) {
    const en = sh.langueSession(session) === "en";
    const cfg = venteGros.assurer(state.gros);
    const lignes = venteGros.lignesTarifs(state.gros, state.catalog, !en, formatFcfa, !cfg.paliersAuto);
    const devenir = cfg.devenirGrossiste;
    return sh.t(session,
      (cfg.paliersAuto ? "Nos tarifs de gros (le nombre de pièces se compte sur l'ensemble de votre commande, toutes tailles confondues) :\n" : "Nos tarifs de gros (réservés aux grossistes enregistrés) :\n") + lignes.join("\n") +
        "\n\nVous êtes déjà grossiste ? Votre numéro est reconnu automatiquement, sinon indiquez votre code au moment de valider." + (devenir ? " Pour devenir grossiste, écrivez *devenir grossiste*." : ""),
      (cfg.paliersAuto ? "Our wholesale prices (the number of pieces is counted across your whole order, all sizes together):\n" : "Our wholesale prices (reserved for registered wholesalers):\n") + lignes.join("\n") +
        "\n\nAlready a wholesaler? Your number is recognised automatically, otherwise give your code when you check out." + (devenir ? " To become a wholesaler, write *become a wholesaler*." : ""));
  }
  // Question posee UNE fois par parcours, avant le recapitulatif, a un client dont le numero n'est pas connu comme grossiste.
  function porteGrossiste(session) {
    if (!grosOperationnel() || grossisteDeSession(session) || session.grosDemande) return null;
    const g = venteGros.assurer(state.gros);
    if (!g.demanderAuxInconnus || !g.grossistes.some((x) => x.actif !== false)) return null;
    const e = grosEssais[session.fromPhone];
    if (e && e.jusqua > Date.now()) return null;
    session.grosDemande = true;
    session.stage = "awaiting_grossiste";
    session.pendingChoice = { type: "grossiste", options: ["Oui", "Non"] };
    return sh.t(session,
      "Avant de finaliser : êtes-vous grossiste chez nous ? Répondez *oui* ou *non*.",
      "Before we finish: are you one of our wholesalers? Reply *yes* or *no*.");
  }
  function traiterVenteGros(session, text, trace) {
    const tel = session.fromPhone;
    if (session.stage === "awaiting_grossiste") {
      trace.entites = { "Réponse client": text };
      if (parseAffirmative(text)) {
        session.stage = "awaiting_code_grossiste";
        trace.action = "Client se déclare grossiste — code demandé";
        logTrace(session, trace);
        return sh.t(session,
          "Parfait ! Envoyez-moi votre code grossiste (exemple : G-XXXXXX) ou le numéro de téléphone sous lequel vous êtes enregistré(e). Tapez *non* pour continuer sans.",
          "Great! Send me your wholesaler code (e.g. G-XXXXXX) or the phone number you are registered under. Type *no* to continue without.");
      }
      if (parseNegative(text)) {
        trace.action = "Client n'est pas grossiste — suite du parcours au tarif normal ou palier";
        const suite = finaliserPanier(session);
        logTrace(session, trace);
        return suite;
      }
      if (matchProduct(text)) { session.stage = "idle"; session.grosDemande = false; trace.action = "Client nomme un article — retour au parcours d'achat"; logTrace(session, trace); return processMessage(session, text); }
      trace.action = "Réponse non comprise — question grossiste répétée";
      logTrace(session, trace);
      session.pendingChoice = { type: "grossiste", options: ["Oui", "Non"] };
      return sh.t(session, "Êtes-vous grossiste chez nous ? Répondez *oui* ou *non*.", "Are you one of our wholesalers? Reply *yes* or *no*.");
    }
    if (session.stage === "awaiting_code_grossiste") {
      trace.entites = { "Réponse client": "(code grossiste masqué)" };
      const t = String(text || "").trim();
      if (parseNegative(t) || /^(annul|cancel|passer|skip|continu)/i.test(t)) {
        trace.action = "Client renonce au code grossiste — suite du parcours";
        if (!session.cart.length) { session.stage = "idle"; session.pretPourChoix = true; logTrace(session, trace); return retourCatalogue(session, "D'accord.", "Okay."); }
        const suite = finaliserPanier(session);
        logTrace(session, trace);
        return suite;
      }
      const candidats = [t].concat(t.split(/[\s,;:]+/).filter(Boolean));
      let trouve = null, methode = null;
      for (const c of candidats) {
        const parCode = venteGros.trouverParCode(state.gros, c);
        if (parCode) { trouve = parCode; methode = "code"; break; }
        if (venteGros.cleTelephone(c)) {
          const parTel = venteGros.trouverParTelephone(state.gros, c);
          if (parTel) { trouve = parTel; methode = "numero_saisi"; break; }
        }
      }
      const e = grosEssais[tel] = grosEssais[tel] || { n: 0, jusqua: 0 };
      if (trouve) {
        delete grosEssais[tel];
        session.gros = { id: trouve.id, nom: trouve.nom, methode };
        trace.action = "Grossiste identifié (" + methode + ") : " + trouve.nom;
        if (!session.cart.length) { // identification spontanee (« code grossiste ») avant tout achat
          session.stage = "idle"; session.pretPourChoix = true;
          logTrace(session, trace);
          return retourCatalogue(session, "Merci " + trouve.nom + " ! Vos prix de gros s'appliqueront à votre commande ✅", "Thank you " + trouve.nom + "! Your wholesale prices will apply to your order ✅");
        }
        const suite = finaliserPanier(session);
        logTrace(session, trace);
        return sh.t(session, "Merci " + trouve.nom + " ! Vos prix de gros sont appliqués ✅\n\n", "Thank you " + trouve.nom + "! Your wholesale prices are applied ✅\n\n") + suite;
      }
      e.n += 1;
      if (e.n >= GROS_ESSAIS_MAX) {
        e.n = 0; e.jusqua = Date.now() + GROS_VERROU_MS;
        trace.action = "Code grossiste non reconnu " + GROS_ESSAIS_MAX + " fois — suite du parcours au tarif normal";
        if (!session.cart.length) { session.stage = "idle"; session.pretPourChoix = true; logTrace(session, trace); return retourCatalogue(session, "Ce code n'est pas reconnu. Un conseiller peut vous aider (tapez *conseiller*).", "This code is not recognised. An advisor can help (type *advisor*)."); }
        const suite = finaliserPanier(session);
        logTrace(session, trace);
        return sh.t(session,
          "Ce code n'est pas reconnu. Nous continuons au tarif normal ; si vous êtes grossiste, un conseiller peut vous aider (tapez *conseiller*).\n\n",
          "This code is not recognised. We will continue at the standard price; if you are a wholesaler, an advisor can help (type *advisor*).\n\n") + suite;
      }
      trace.action = "Code grossiste non reconnu (essai " + e.n + "/" + GROS_ESSAIS_MAX + ")";
      logTrace(session, trace);
      return sh.t(session,
        "Ce code n'est pas reconnu (essai " + e.n + "/" + GROS_ESSAIS_MAX + "). Renvoyez-le, ou tapez *non* pour continuer au tarif normal.",
        "This code is not recognised (attempt " + e.n + "/" + GROS_ESSAIS_MAX + "). Send it again, or type *no* to continue at the standard price.");
    }
    if (["idle", "awaiting_more_items", "viewing_cart"].indexOf(session.stage) !== -1 && grosOperationnel()) {
      const cfgG = venteGros.assurer(state.gros);
      if (RE_CODE_GROSSISTE.test(text) && !grossisteDeSession(session)) {
        const e = grosEssais[tel];
        trace.entites = { "Réponse client": text };
        trace.action = "Client annonce un code grossiste — code demandé";
        if (e && e.jusqua > Date.now()) { logTrace(session, trace); return sh.t(session, "Trop d'essais pour le moment. Un conseiller peut vous aider (tapez *conseiller*).", "Too many attempts for now. An advisor can help (type *advisor*)."); }
        session.stageAvantCode = session.stage;
        session.stage = "awaiting_code_grossiste";
        logTrace(session, trace);
        return sh.t(session,
          "Envoyez-moi votre code grossiste (exemple : G-XXXXXX) ou le numéro de téléphone sous lequel vous êtes enregistré(e). Tapez *non* pour annuler.",
          "Send me your wholesaler code (e.g. G-XXXXXX) or the phone number you are registered under. Type *no* to cancel.");
      }
      if (cfgG.devenirGrossiste && RE_DEVENIR_GROSSISTE.test(text)) {
        const maintenant = Date.now();
        if (!session.grosDemandeEnvoyeeLe || maintenant - session.grosDemandeEnvoyeeLe > 6 * 3600 * 1000) {
          session.grosDemandeEnvoyeeLe = maintenant;
          notifierMarchand("humain", [tel, "Demande pour devenir grossiste : " + text]).catch((erreur) =>
            console.error("[" + merchantKey + "] Echec de la notification marchand (devenir grossiste) :", erreur));
        }
        trace.entites = { "Réponse client": text };
        trace.action = "Client demande à devenir grossiste — marchand alerté";
        logTrace(session, trace);
        if (session.stage === "idle") session.pretPourChoix = true;
        return sh.t(session,
          "Votre demande a bien été transmise : notre équipe vous recontactera pour vous proposer un statut de grossiste. En attendant, vous pouvez continuer vos achats.",
          "Your request has been forwarded: our team will contact you about wholesaler status. Meanwhile you can keep shopping.");
      }
      if (cfgG.tarifsVisibles && RE_TARIFS_GROS.test(text)) {
        trace.entites = { "Réponse client": text };
        trace.action = "Client consulte les tarifs de gros";
        logTrace(session, trace);
        if (session.stage === "idle") session.pretPourChoix = true;
        return messageTarifsGros(session);
      }
    }
    return null;
  }

  function afficherPanierTexte(session, cart) {
    if (cart === session.cart) retarifer(session);
    const items = describeItemsNumbered(cart);
    const total = formatFcfa(itemsTotal(cart)) + (cart === session.cart ? noteGrosPanier(session) : "");
    const editRef = refEditionEnCours(session);
    const prefixeEdition = editRef ? sh.t(session,
      "✏️ Vous modifiez la commande " + editRef + " (tapez *annuler* pour la garder telle quelle).\n\n",
      "✏️ You are editing order " + editRef + " (type *cancel* to keep it unchanged).\n\n") : "";
    return prefixeEdition + sh.t(session,
      "Voici votre panier :\n" + items + "\nTotal : " + total +
        "\n\nPour retirer un article, indiquez simplement son numéro. Tapez *continuer* pour poursuivre vos achats, ou *terminé* pour valider votre commande.",
      "Here is your cart:\n" + items + "\nTotal: " + total +
        "\n\nTo remove an item, just reply with its number. Type *continue* to keep shopping, or *done* to place your order."
    );
  }

  // Point d'entree de la vue panier (mot-cle "panier" tape librement, ou bouton "Mon panier" - voir
  // sh.demandeVoirPanier ci-dessous et essayerEnvoyerMenuInteractif dans server.js, qui construit la liste
  // WhatsApp cliquable a partir de session.cart via getEtatSession). Ne touche jamais a la selection en
  // cours (couleur/taille en attente) - c'est a l'appelant de la nettoyer si besoin, voir plus bas.
  function afficherPanier(session) {
    if (!session.cart.length) {
      session.stage = "idle";
      session.pretPourChoix = true;
      const liste = state.catalog.map((p) => p.nom).join(", ");
      return sh.t(session,
        "Votre panier est vide pour l'instant. Quel article vous intéresse ? Nous avons : " + liste + ".",
        "Your cart is empty for now. Which item are you interested in? We have: " + liste + "."
      );
    }
    session.stage = "viewing_cart";
    return afficherPanierTexte(session, session.cart);
  }

  function orderRef(o) {
    return "CMD-" + String(o.id).padStart(4, "0");
  }

  function messageRecapPanier(session, cart) {
    const items = describeItems(cart);
    const total = formatFcfa(itemsTotal(cart)) + noteGrosPanier(session);
    return ouverture(session, OUVERTURES_RECAP, OUVERTURES_RECAP_EN) + sh.t(session,
      " Voici votre panier :\n" + items + "\nTotal : " + total + "\n\nPour finaliser, envoyez-moi votre numéro (exemple : 6xxxxxxxx) et votre adresse de livraison.",
      " Here's your cart:\n" + items + "\nTotal: " + total + "\n\nTo finish, please send me your phone number (e.g. 6xxxxxxxx) and delivery address."
    );
  }

  // true si le marchand a renseigne une adresse de retrait en boutique (Paramètres > Retrait en boutique -
  // state.settings.retrait) - optionnel : tant que ce n'est pas rempli, le client n'a jamais la question
  // et tout se passe exactement comme avant (adresse de livraison demandee directement).
  function retraitConfigure() {
    return !!(state.settings.retrait && state.settings.retrait.adresse && String(state.settings.retrait.adresse).trim());
  }

  function infosRetrait() {
    const r = state.settings.retrait || {};
    const adresse = String(r.adresse || "").trim();
    const horaires = String(r.horaires || "").trim();
    return adresse + (horaires ? " (" + horaires + ")" : "");
  }

  // Meme recapitulatif que messageRecapPanier(), mais enchaine sur la question livraison/retrait au lieu
  // de demander directement l'adresse - utilise uniquement quand retraitConfigure() est vrai (voir les 2
  // points d'appel dans processMessage, sur l'abandon du panier).
  function messageChoixModeLivraison(session, cart) {
    const items = describeItems(cart);
    const total = formatFcfa(itemsTotal(cart)) + noteGrosPanier(session);
    return ouverture(session, OUVERTURES_RECAP, OUVERTURES_RECAP_EN) + sh.t(session,
      " Voici votre panier :\n" + items + "\nTotal : " + total + "\n\nSouhaitez-vous une livraison à domicile, ou un retrait en boutique ?",
      " Here's your cart:\n" + items + "\nTotal: " + total + "\n\nWould you like home delivery, or in-store pickup?"
    );
  }

  // Point commun aux 3 endroits ou le panier vient d'etre finalise (panier confirme, selection abandonnee
  // avec un panier non vide) : bascule vers la question livraison/retrait si le marchand l'a configuree,
  // sinon directement vers la demande d'adresse de livraison comme avant. Modifie `session` et renvoie le
  // texte a repondre.
  function finaliserPanier(session) {
    // Etape 73 : le panier est la copie d'une commande « Nouvelle » que le client modifie -> on met a jour CETTE commande
    // (pas de nouvelle commande, pas de nouvelle collecte telephone/adresse).
    if (session.editOrderId) return terminerModificationArticles(session);
    // Etape 78 : grossiste reconnu par son numero, ou question « etes-vous grossiste ? » avant le recapitulatif.
    reconnaitreGrossiste(session);
    const porte = porteGrossiste(session);
    if (porte) return porte;
    retarifer(session);
    if (ensOperationnel()) return ensDemarrerRetrait(session); // Etape 84 : un client d'enseigne retire toujours en magasin, sur creneau
    if (cuisineADemander(session)) return cuisineDemarrer(session); // Etape 104 : jour (aujourd'hui / demain) et heure avant la livraison
    return finaliserPanierSuite(session);
  }

  // Suite habituelle du panier finalise : question livraison / retrait si configuree, sinon adresse de livraison.
  function finaliserPanierSuite(session) {
    if (retraitConfigure()) {
      session.stage = "awaiting_mode_livraison";
      session.pendingChoice = { type: "mode_livraison", options: ["Livraison", "Retrait en boutique"] };
      return messageChoixModeLivraison(session, session.cart);
    }
    session.stage = "awaiting_delivery";
    return messageRecapPanier(session, session.cart);
  }

  function distinctValues(getter) {
    const seen = {};
    const out = [];
    state.catalog.forEach((p) => {
      p.variantes.forEach((v) => {
        const val = getter(p, v);
        if (val && !seen[val]) {
          seen[val] = 1;
          out.push(val);
        }
      });
    });
    return out;
  }

  function findVariant(productId, couleur, taille) {
    const p = state.catalog.filter((x) => x.id === productId)[0];
    if (!p) return null;
    return p.variantes.filter((v) => v.couleur === couleur && v.taille === taille)[0] || null;
  }

  function reservedQty(productId, couleur, taille) {
    let sum = 0;
    state.orders.forEach((o) => {
      if (o.source === "simulateur") return; // jamais d'impact du Simulateur sur le stock reel
      if (RESERVING_STATUSES.indexOf(o.statut) === -1) return;
      (o.items || []).forEach((it) => {
        if (it.productId === productId && it.couleur === couleur && it.taille === taille) sum += it.quantite || 1;
      });
    });
    return sum;
  }

  // Etape 87 : quantites decimales (articles vendus au poids / a la mesure en caisse) - tout calcul de stock est arrondi au millieme
  // pour qu'aucune erreur de virgule flottante (0.1 + 0.2) ne fausse un stock. Sans effet sur les nombres entiers.
  function arrondi3(x) { return Math.round(Number(x) * 1000) / 1000; }

  // ---------------- Etape 104 : Cuisine a la commande ----------------
  // Option payante (super-administrateur seul, voir cuisine.js). Tout ce bloc est inerte tant que l'option est fermee : estPlat() vaut alors false.
  function estPlat(p) { return !!p && p.aLaCommande === true && cuisineActive() === true; }
  function cuisineReglages() { return cuisineLib.reglagesDe(state && state.settings); }
  function cuisineCtx() {
    const pt = cuisineLib.pointTemporel(maintenant(), (state && state.settings && state.settings.fuseau) || cuisineLib.FUSEAU_PAR_DEFAUT);
    return { date: pt.date, minutes: pt.minutes, jourSemaine: pt.jourSemaine, reglages: cuisineReglages() };
  }
  // Portions deja prises pour un plat a une date : commandes WhatsApp du jour de service (hors annulees) + ventes de caisse du jour.
  function cuisinePortionsPrises(productId, date) {
    const fuseau = (state && state.settings && state.settings.fuseau) || cuisineLib.FUSEAU_PAR_DEFAUT;
    let somme = 0;
    state.orders.forEach((o) => {
      if (o.source === "simulateur" || o.statut === "Annulée") return;
      let jour = o.cuisine && o.cuisine.date ? o.cuisine.date : null;
      if (!jour && o.source === "pos" && o.dateISO) jour = cuisineLib.pointTemporel(o.dateISO, fuseau).date;
      if (jour !== date) return;
      (o.items || []).forEach((it) => { if (it.productId === productId) somme += Number(it.quantite) || 0; });
    });
    return somme;
  }
  function cuisineDispoAujourdhui(p) {
    return cuisineLib.disponibilitePlat(p, "today", Object.assign({}, cuisineCtx(), { reserve: (d) => cuisinePortionsPrises(p.id, d) }));
  }
  function cuisineLignesPlats(session) {
    return (session.cart || []).map((it) => ({ it, p: state.catalog.filter((x) => x.id === it.productId)[0] })).filter((x) => estPlat(x.p));
  }
  function cuisineDelaiMax(session) { return cuisineLignesPlats(session).reduce((m, x) => Math.max(m, Number(x.p.delaiPrepMin) || 0), 0); }
  function cuisineADemander(session) { return cuisineActive() === true && !session.cuisine && cuisineLignesPlats(session).length > 0; }
  const cuisineH = (minutes) => cuisineLib.libelleHeure(cuisineLib.enHHMM(minutes)); // « 12h30 »
  const cuisineHEn = (minutes) => cuisineLib.libelleHeure(cuisineLib.enHHMM(minutes), "en"); // « 12:30 »
  function cuisineMessageAuDela(session) {
    const n = cuisineReglages().numeroAppel;
    return sh.t(session,
      "Je ne peux enregistrer que les commandes pour aujourd'hui ou pour demain. Pour une autre date, merci d'appeler directement " + (n ? "le " + n : "le restaurant") + " : nous conviendrons ensemble de la date et de la disponibilité.",
      "I can only take orders for today or tomorrow. For any other date, please call " + (n ? n : "the restaurant") + " directly so we can agree on the date and availability.");
  }
  // Faisabilite d'une commande pour AUJOURD'HUI : heure de preparation estimee avant la fermeture ET portions suffisantes pour chaque plat.
  function cuisineAujourdhui(session) {
    const ctx = cuisineCtx();
    const est = cuisineLib.estimerAujourdhui(ctx, cuisineDelaiMax(session));
    if (!est.possible) return { ok: false, raison: "ferme", ctx };
    const groupes = {};
    cuisineLignesPlats(session).forEach((x) => { const g = groupes[x.p.id] || (groupes[x.p.id] = { p: x.p, qte: 0 }); g.qte += Number(x.it.quantite) || 0; });
    const manques = Object.keys(groupes).map((k) => groupes[k]).filter((g) => cuisineDispoAujourdhui(g.p) < g.qte).map((g) => g.p.nom);
    if (manques.length) return { ok: false, raison: "portions", manques, ctx };
    return { ok: true, minutes: est.minutes, ctx };
  }
  function cuisineQuestionJour(session, a) {
    const en = sh.langueSession(session) === "en";
    session.stage = "awaiting_jour_cuisine";
    session.pendingChoice = { type: "jour_cuisine", options: en ? ["Today", "Tomorrow"] : ["Aujourd'hui", "Demain"] };
    return sh.t(session,
      "Pour quand souhaitez-vous votre commande ? Aujourd'hui (prête vers " + cuisineH(a.minutes) + ") ou demain ?",
      "When would you like your order? Today (ready around " + cuisineHEn(a.minutes) + ") or tomorrow?");
  }
  function cuisineQuestionHeure(session, intro) {
    const ctx = cuisineCtx();
    const fen = cuisineLib.fenetreDemain(ctx.reglages, cuisineDelaiMax(session));
    session.cuisine = { jour: "tomorrow", date: cuisineLib.jourSuivant(ctx.date), heure: null, estimee: false };
    session.stage = "awaiting_heure_cuisine";
    session.pendingChoice = null;
    return (intro || "") + sh.t(session,
      "À quelle heure souhaitez-vous votre commande demain ? Nous préparons entre " + cuisineH(fen.debut) + " et " + cuisineH(fen.fin) + " (exemple : 12h30).",
      "What time would you like your order tomorrow? We prepare between " + cuisineHEn(fen.debut) + " and " + cuisineHEn(fen.fin) + " (e.g. 12:30).");
  }
  // Debut du parcours : question du jour, ou directement l'heure de demain quand aujourd'hui n'est plus possible.
  function cuisineDemarrer(session) {
    session.cuisine = null;
    const a = cuisineAujourdhui(session);
    if (a.ok) return cuisineQuestionJour(session, a);
    const fermetureMin = cuisineLib.enMinutes(a.ctx.reglages.fermeture);
    const fermeture = sh.langueSession(session) === "en" ? cuisineHEn(fermetureMin) : cuisineH(fermetureMin);
    const raison = a.raison === "portions"
      ? sh.t(session, "Pour aujourd'hui, il n'y a plus assez de : " + a.manques.join(", ") + ".", "For today, we don't have enough of: " + a.manques.join(", ") + ".")
      : sh.t(session, "Il n'est plus possible de préparer votre commande pour aujourd'hui avant la fermeture (" + fermeture + ").", "We can no longer prepare your order for today before closing time (" + fermeture + ").");
    return cuisineQuestionHeure(session, raison + " " + sh.t(session, "Je vous propose de la prévoir pour demain. (Pour modifier votre panier, écrivez « panier ».)", "I suggest scheduling it for tomorrow. (To change your cart, write \"cart\".)") + "\n\n");
  }
  function cuisineTerminer(session, intro) {
    session.pendingChoice = null;
    session.stage = "idle";
    return intro + "\n\n" + finaliserPanierSuite(session);
  }
  // Reponses du client aux deux questions (stages awaiting_jour_cuisine / awaiting_heure_cuisine).
  function cuisineRepondre(session, text, trace) {
    const ctx = cuisineCtx();
    trace.entites = { "Réponse client": text };
    if (/\b(panier|cart|basket)\b/i.test(text)) {
      session.stage = "idle"; session.cuisine = null; session.pendingChoice = null;
      trace.action = "Client revient à son panier pendant le choix du jour";
      logTrace(session, trace);
      return afficherPanier(session);
    }
    const jour = cuisineLib.analyserJour(text, ctx);
    if (jour === "beyond") {
      trace.action = "Commande demandée au-delà de demain — le client est invité à appeler";
      logTrace(session, trace);
      const suite = session.stage === "awaiting_heure_cuisine" ? cuisineQuestionHeure(session, "") : cuisineQuestionJour(session, cuisineAujourdhui(session).ok ? cuisineAujourdhui(session) : { minutes: ctx.minutes });
      return cuisineMessageAuDela(session) + "\n\n" + suite;
    }
    const delai = cuisineDelaiMax(session);
    const fen = cuisineLib.fenetreDemain(ctx.reglages, delai);
    const valideDemain = (min) => min !== null && min >= fen.debut && min <= fen.fin;
    if (session.stage === "awaiting_jour_cuisine") {
      if (jour === "today") {
        const a = cuisineAujourdhui(session);
        if (!a.ok) { trace.action = "Aujourd'hui impossible — proposition pour demain"; logTrace(session, trace); return cuisineDemarrer(session); }
        session.cuisine = { jour: "today", date: ctx.date, heure: cuisineLib.enHHMM(a.minutes), estimee: true };
        trace.action = "Client choisit aujourd'hui — prête vers " + session.cuisine.heure;
        logTrace(session, trace);
        return cuisineTerminer(session, sh.t(session, "C'est noté : commande pour aujourd'hui, prête vers " + cuisineH(a.minutes) + ".", "Noted: order for today, ready around " + cuisineHEn(a.minutes) + "."));
      }
      if (jour === "tomorrow") {
        const min = cuisineLib.analyserHeure(text);
        if (valideDemain(min)) {
          session.cuisine = { jour: "tomorrow", date: cuisineLib.jourSuivant(ctx.date), heure: cuisineLib.enHHMM(min), estimee: false };
          trace.action = "Client choisit demain à " + session.cuisine.heure;
          logTrace(session, trace);
          return cuisineTerminer(session, sh.t(session, "C'est noté : commande pour demain à " + cuisineH(min) + ".", "Noted: order for tomorrow at " + cuisineHEn(min) + "."));
        }
        trace.action = "Client choisit demain — heure demandée";
        logTrace(session, trace);
        return cuisineQuestionHeure(session, "");
      }
      trace.action = "Choix du jour non compris — nouvelle demande";
      logTrace(session, trace);
      const a2 = cuisineAujourdhui(session);
      return sh.t(session, "Je n'ai pas bien compris. ", "I didn't quite catch that. ") + (a2.ok ? cuisineQuestionJour(session, a2) : cuisineDemarrer(session));
    }
    // awaiting_heure_cuisine
    if (jour === "today") { trace.action = "Client évoque aujourd'hui pendant le choix de l'heure — retour à la question du jour"; logTrace(session, trace); return cuisineDemarrer(session); }
    const min = cuisineLib.analyserHeure(text);
    if (min === null) {
      trace.action = "Heure non comprise — nouvelle demande";
      logTrace(session, trace);
      return cuisineQuestionHeure(session, sh.t(session, "Je n'ai pas compris l'heure. ", "I didn't catch the time. "));
    }
    if (!valideDemain(min)) {
      trace.action = "Heure hors des horaires de préparation — nouvelle demande";
      logTrace(session, trace);
      return cuisineQuestionHeure(session, sh.t(session, "Cette heure n'est pas possible. ", "That time isn't possible. "));
    }
    session.cuisine = { jour: "tomorrow", date: cuisineLib.jourSuivant(ctx.date), heure: cuisineLib.enHHMM(min), estimee: false };
    trace.action = "Client choisit l'heure de demain : " + session.cuisine.heure;
    logTrace(session, trace);
    return cuisineTerminer(session, sh.t(session, "C'est noté : commande pour demain à " + cuisineH(min) + ".", "Noted: order for tomorrow at " + cuisineHEn(min) + "."));
  }
  function serviceDeCommande(order, langue) { return order && order.cuisine ? cuisineLib.libelleService(order.cuisine, langue) : ""; }

  function virtualStock(productId, variant) {
    const p = state.catalog.filter((x) => x.id === productId)[0];
    if (p && (p.stockIllimite || estPlat(p))) return STOCK_ILLIMITE_SENTINELLE; // Etape 104 : un plat a la commande n'a pas de stock
    return Math.max(0, arrondi3(variant.stockReel - reservedQty(productId, variant.couleur, variant.taille)));
  }

  // Etape 87 : le robot WhatsApp ne vend que des quantites ENTIERES - pour un article « vente decimale » (stock 2.5), il ne voit que la partie entiere.
  function virtualStockBot(productId, variant, session) {
    if (variant && variant.prixADefinir === true) return 0; // Etape 102 : jamais propose par le bot tant que le prix n'est pas defini
    const v = virtualStock(productId, variant);
    const p = state.catalog.filter((x) => x.id === productId)[0];
    // Etape 104 : un plat a la commande est toujours commandable pour demain ; pour aujourd'hui, ce sont les portions du jour qui comptent.
    if (estPlat(p)) return session && session.cuisine && session.cuisine.jour === "today" ? cuisineDispoAujourdhui(p) : cuisineLib.SENTINELLE;
    return p && p.venteDecimale === true && !p.stockIllimite ? Math.floor(v) : v;
  }

  function buildProductIndex() {
    return state.catalog.map((p) => {
      const extra = PROD_KEYWORDS[p.id] || [];
      const nameWords = p.nom
        .toLowerCase()
        .split(/[^a-zà-ÿ0-9]+/)
        .filter((w) => w.length >= 3 && STOPWORDS.indexOf(w) === -1);
      const keywords = [p.nom.toLowerCase()].concat(extra, nameWords).filter((v, i, a) => a.indexOf(v) === i);
      return { id: p.id, keywords };
    });
  }

  // Etape 53 : mots-cles de l'article reconnus dans le message + score. Bonus quand le message entier
  // (ex: "Dior Vol 2") est une partie du nom complet de l'article : cela departage "... Vol 1" / "... Vol 2".
  function scoreProduit(entry, t) {
    const hits = entry.keywords.filter((kw) => kw && t.indexOf(kw) !== -1);
    const phrase = t.trim();
    let score = hits.reduce((a, k) => a + k.length, 0);
    if (phrase.length >= 4 && entry.keywords[0] && entry.keywords[0].indexOf(phrase) !== -1) { score += 100; hits.push("§phrase"); }
    return { hits, score };
  }

  function matchProduct(text) {
    const t = text.toLowerCase();
    let meilleur = null;
    buildProductIndex().forEach((entry) => {
      const sc = scoreProduit(entry, t);
      const hits = sc.hits;
      if (!hits.length) return;
      // Etape 53 : on retient l'article dont les mots reconnus sont les plus nombreux/longs au total
      // ("Sauvage Elixir" -> L02, pas le premier article contenant "sauvage"); a egalite, le mot le
      // plus long puis l'ordre du catalogue (comportement historique).
      const score = sc.score;
      const plusLong = Math.max.apply(null, hits.map((k) => k.length));
      if (!meilleur || score > meilleur.score || (score === meilleur.score && plusLong > meilleur.plusLong)) meilleur = { id: entry.id, score, plusLong };
    });
    return meilleur ? meilleur.id : null;
  }

  // Etape 53 : plusieurs articles correspondent EXACTEMENT de la meme facon au message du client (ex: "Sauvage"
  // pour H09 / L02 / L05, ou "My Way" pour F13 / F19). Avant, le premier de la liste etait pris en silence,
  // et le client pouvait commander le mauvais article. Retourne la liste des ids en cas d'egalite parfaite
  // (meme score, memes mots reconnus), sinon null : un nom plus precis ("Sauvage Elixir"), un code ou un nom
  // complet departage toujours, et le comportement historique (mot le plus long) reste inchange.
  function produitsAmbigus(text) {
    const t = String(text || "").toLowerCase();
    const scores = [];
    buildProductIndex().forEach((entry) => {
      const sc = scoreProduit(entry, t);
      if (sc.hits.length) scores.push({ id: entry.id, sig: sc.hits.slice().sort().join("|"), score: sc.score });
    });
    if (scores.length < 2) return null;
    const max = Math.max.apply(null, scores.map((x) => x.score));
    const top = scores.filter((x) => x.score === max);
    if (top.length < 2 || !top.every((x) => x.sig === top[0].sig)) return null;
    return top.map((x) => x.id);
  }

  function matchCouleur(text) {
    const t = text.toLowerCase();
    // Etape 86 : la valeur « - » (article sans couleur) n'est JAMAIS une couleur reconnaissable dans un message : sinon « T-shirt »
    // ou n'importe quel texte contenant un tiret etait pris pour la couleur « - » et faussait toute la selection.
    const colors = distinctValues((p, v) => v.couleur).filter((c) => joindreVariante(" ", c) !== "").sort((a, b) => b.length - a.length);
    for (let i = 0; i < colors.length; i++) {
      if (colors[i] && t.indexOf(colors[i].toLowerCase()) !== -1) return colors[i];
    }
    return null;
  }

  function matchTaille(text) {
    const t = " " + text.toLowerCase() + " ";
    const tailles = distinctValues((p, v) => v.taille).sort((a, b) => b.length - a.length);
    for (let i = 0; i < tailles.length; i++) {
      const tv = tailles[i];
      if (!tv) continue;
      const esc = tv.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp("(^|[^a-zà-ÿ0-9])" + esc + "([^a-zà-ÿ0-9]|$)", "i");
      if (re.test(t)) return tv;
    }
    const m = t.match(/\b(xxl|xl|xs|s|m|l)\b/i);
    if (m) return m[1].toUpperCase();
    const mn = t.match(/\b(3[0-9]|4[0-9])\b/);
    if (mn) return mn[1];
    // Etape 86 : « unique » ne designe une taille que si le catalogue a vraiment une taille de ce nom (« Unique », « Taille unique »...).
    // Avant, le nom d'un article comme « Sac unique » (taille « - ») faisait chercher une taille « Unique » inexistante.
    const tailleUnique = tailles.filter((x) => x && String(x).toLowerCase().indexOf("unique") !== -1)[0];
    if (tailleUnique && t.indexOf("unique") !== -1) return tailleUnique;
    return null;
  }

  function createOrderFromCart(sess) {
    reconnaitreGrossiste(sess);
    retarifer(sess);
    const items = sess.cart.map((it) => ({
      productId: it.productId,
      produit: it.produit,
      couleur: it.couleur,
      taille: it.taille,
      quantite: it.quantite,
      prixUnitaire: it.prixUnitaire,
      prix: it.prixUnitaire * it.quantite,
      prixDetail: it.gros ? it.prixDetail : undefined
    }));
    const total = itemsTotal(items);
    const order = {
      id: state.nextId++,
      dateISO: new Date().toISOString(),
      items,
      prix: total,
      telephone: sess.telephone,
      adresse: sess.adresse,
      modeLivraison: sess.modeLivraison || "livraison",
      statut: "Nouvelle",
      raisonAnnulation: null,
      source: sess.fromPhone === PHONE_SIMULATEUR ? "simulateur" : "whatsapp",
      fromWhatsapp: sess.fromPhone || null,
      // Langue choisie par le client au moment de l'achat - conservee sur la commande (pas seulement sur
      // la session, qui peut etre remise a zero ou disparaitre) pour pouvoir notifier le client dans la
      // bonne langue lors d'un changement de statut fait bien plus tard depuis /admin.
      langue: sess.langue === "en" ? "en" : "fr",
      // Pont IzyFacture (25 septembre 2026, voir izyfacture.js et server.js) : etat de la facturation de
      // cette commande, jamais bloquant pour le client - uniquement consulte/affiche cote /admin.
      //   izyfactureStatut : null (jamais tente), "en_attente" (echec reessayable, en attente d'un nouvel
      //   essai), "facturee" (facture creee - voir izyfactureFactureId/izyfactureNumero), "erreur" (echec
      //   definitif, non reessayable tel quel - voir izyfactureErreur), "avoir" (facture annulee par un
      //   avoir suite a une commande passee a "Annulee").
      izyfactureStatut: null,
      izyfactureFactureId: null,
      izyfactureNumero: null,
      // Lien public de verification de la facture (QR code imprime dessus) - reponse.invoice.verifyUrl,
      // ajoute a la doc API-IZYVENDEUR.md le 28 sept 2026. Reste null si le marchand n'a pas le volet "QR de
      // verification" (reserve aux formules Pro/Cabinet chez IzyFacture) : jamais devine, jamais reconstruit
      // cote IzyVendeur, uniquement ce qu'IzyFacture renvoie tel quel (voir tenterFacturationCommande dans
      // server.js).
      izyfactureUrlVerification: null,
      izyfactureErreur: null,
      izyfactureAvoirNumero: null,
      // Paiement recu sur la facture (27-28 sept 2026, voir POST /api/:id/commandes/:orderId/izyfacture/paiement
      // dans server.js) - distinct de izyfactureStatut ci-dessus, qui ne decrit que le cycle de vie de la
      // FACTURE elle-meme (creee/en erreur/annulee), jamais son etat de paiement.
      //   izyfactureFactureStatut : reflet de invoice.status cote IzyFacture APRES le dernier paiement
      //   enregistre ("unpaid"/"partially_paid"/"paid"...), null tant qu'aucun paiement n'a encore ete
      //   enregistre depuis IzyVendeur (une commande facturee peut deja avoir un acompte, saisi directement
      //   dans IzyFacture par le marchand - dans ce cas ce champ reste null jusqu'au premier paiement
      //   enregistre ICI, IzyVendeur ne relit jamais l'etat de la facture de son propre chef).
      izyfactureFactureStatut: null,
      izyfactureSolde: null,
      izyfactureRecuNumero: null,
      // Historique complet des paiements enregistres depuis IzyVendeur (traçabilite, meme principe que les
      // instantanes d'inventaire non supprimables - voir Etape 18/19) : jamais affiche en entier cote /admin
      // pour l'instant (seul le dernier recu est montre), mais conserve pour ne rien perdre.
      izyfacturePaiements: []
    };
    // Etape 78 : commande de gros (grossiste identifie, et/ou prix de gros appliques) - tracee pour le marchand.
    const grossisteCmd = grossisteDeSession(sess);
    if (grossisteCmd) order.grossiste = { id: grossisteCmd.id, nom: grossisteCmd.nom, methode: (sess.gros && sess.gros.methode) || "telephone" };
    if (items.some((x) => x.prixDetail !== undefined)) {
      order.venteGros = true;
      order.economieGros = items.reduce((sm, x) => sm + (x.prixDetail !== undefined ? (x.prixDetail - x.prixUnitaire) * x.quantite : 0), 0);
    }
    ensMarquerCommande(order, sess); // Etape 84 : magasin, creneau, espace de preparation
    if (sess.cuisine && sess.cuisine.date && cuisineActive()) order.cuisine = { jour: sess.cuisine.jour, date: sess.cuisine.date, heure: sess.cuisine.heure || null, estimee: sess.cuisine.estimee === true }; // Etape 104
    state.orders.push(order);
    saveState();
    return order;
  }

  // Enregistre l'etat de facturation IzyFacture d'une commande (voir server.js, qui appelle izyfacture.js
  // puis persiste le resultat ici) - jamais appele directement par une route API cote client, uniquement en
  // interne par server.js apres un appel reussi ou echoue a l'API IzyFacture. Retourne la commande mise a
  // jour, ou null si elle n'existe plus (ex: marchand supprime entre-temps).
  function enregistrerEtatIzyFacture(orderId, patch) {
    if (!state) return null;
    const order = state.orders.find((o) => o.id === Number(orderId));
    if (!order) return null;
    Object.assign(order, patch);
    saveState();
    return order;
  }

  // Etape 87 : quantite deja retournee (retours de caisse) pour la ligne `idx` d'une vente.
  function quantiteRetourneeLigne(order, idx) {
    let q = 0;
    (order.retours || []).forEach((r) => (r.lignes || []).forEach((l) => { if (l.index === idx) q += Number(l.quantite) || 0; }));
    return arrondi3(q);
  }
  function montantRembourseLigne(order, idx) {
    let m = 0;
    (order.retours || []).forEach((r) => (r.lignes || []).forEach((l) => { if (l.index === idx) m += Number(l.montant) || 0; }));
    return m;
  }

  function applyStatusChange(order, newStatus, raisonAnnulation) {
    const oldStatus = order.statut;
    if (oldStatus === newStatus) {
      if (newStatus === "Annulée" && raisonAnnulation) order.raisonAnnulation = raisonAnnulation;
      return;
    }
    (order.items || []).forEach((it, idx) => {
      const variant = findVariant(it.productId, it.couleur, it.taille);
      if (!variant) return;
      // Etape 87 : les quantites deja RETOURNEES en caisse (order.retours) ont deja ete remises en stock : on ne les compte pas deux fois.
      const qty = arrondi3((it.quantite || 1) - quantiteRetourneeLigne(order, idx));
      if (qty <= 0) return;
      if (estPlat(state.catalog.filter((x) => x.id === it.productId)[0])) return; // Etape 104 : un plat a la commande n'a pas de stock a decompter
      const stockAvantStatut = variant.stockReel;
      if (newStatus === "Livrée" && oldStatus !== "Livrée") variant.stockReel = Math.max(0, arrondi3(variant.stockReel - qty));
      if (oldStatus === "Livrée" && newStatus !== "Livrée") variant.stockReel = arrondi3(variant.stockReel + qty);
      if (variant.stockReel !== stockAvantStatut) noterMouvement(it.productId, variant, variant.stockReel < stockAvantStatut ? "vente" : "retour", stockAvantStatut);
    });
    order.statut = newStatus;
    if (newStatus === "Annulée") order.raisonAnnulation = raisonAnnulation || order.raisonAnnulation || null;
    else order.raisonAnnulation = null;
    saveState();
  }

  // ---------------- Etape 84 : volet ENSEIGNE (reseau de magasins derriere UN SEUL numero WhatsApp) ----------------
  // Option payante debloquee par le SEUL super-administrateur (merchant.optionEnseigne, lue en direct via options.enseigneActive).
  // Le catalogue, les prix, le numero et le programme de fidelite sont COMMUNS a l'enseigne ; chaque magasin a ses ruptures, ses
  // creneaux de retrait, ses numeros d'alerte et son espace de preparation. Le client choisit son magasin, compose son panier (ou
  // reprend ses favoris / sa derniere commande), choisit un creneau de retrait et regle a la caisse du magasin lors du retrait.
  // Les points de fidelite sont credites quand la commande est RETIREE (voir ensChangerPrepa).
  const ENS = "IZY_ENS_";
  const RE_ENS_FAV_AJOUT = /(ajout|enregistr|sauvegard|mettre|garder|add|save|keep).{0,40}(favori|favou?rite)/i;
  const RE_ENS_FAV = /favori|favou?rite/i;
  const RE_ENS_REFAIRE = /refaire|renouvel|r[ée]p[ée]ter|m[êe]me\s+commande|derni[èe]re\s+commande|re-?order|repeat|same\s+order|last\s+order/i;
  const RE_ENS_POINTS = /\bmes\s+points\b|\bmy\s+points\b|fid[ée]lit[ée]|loyalty|\bpoints?\b|bons?\s+d['’]achat|voucher/i;
  const RE_ENS_MAGASIN = /(chang|autre|nouveau|modifi)\w*\s+(de\s+|le\s+|mon\s+|my\s+|the\s+)?(magasin|boutique|store|shop)|change\s+(my\s+|the\s+)?(store|shop)|other\s+store|mon\s+magasin|my\s+store/i;
  const ENS_PAR_PAGE = 6;

  const maintenant = (options && typeof options.maintenant === "function") ? options.maintenant : () => new Date();
  function ensNorm(s) { return String(s == null ? "" : s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim(); }
  function ens() { if (!state.enseigne) state.enseigne = enseigne.assurer(null); return state.enseigne; }
  function ensOperationnel() { return enseigneActive() && !!state && enseigne.magasinsActifs(ens()).length > 0; }
  function ensCommandesReelles() { return state.orders.filter((o) => o.source !== "simulateur"); }
  function ensMagasinDeSession(session) {
    if (!session.magasinId) return null;
    const m = enseigne.trouverMagasin(ens(), session.magasinId);
    return m && m.actif !== false ? m : null;
  }
  function ensNomMarchand() { return (options && typeof options.nomMarchand === "function" && options.nomMarchand()) || ""; }
  function ensCleClient(session) { return session.fromPhone; }
  function ensPlusieursMagasins() { return enseigne.magasinsActifs(ens()).length > 1; }

  // Presente un menu : le texte (corps) + la liste/boutons que server.js affichera (voir getEtatSession().menuEnseigne). `lignes` :
  // [{ id, title, description }] ; les identifiants commencent par ENS. Le client peut aussi repondre par le numero ou le libelle.
  function ensPresenter(session, corps, lignes, bouton, section) {
    session.ensOptions = lignes.map((l) => ({ id: l.id, title: l.title }));
    session.menuEns = { type: "liste", bouton: bouton || sh.t(session, "Choisir", "Choose"), section: section || bouton || "", lignes };
    return corps;
  }
  function ensPresenterBoutons(session, corps, boutons) {
    session.ensOptions = boutons.map((b) => ({ id: b.id, title: b.title }));
    session.menuEns = { type: "boutons", boutons };
    return corps;
  }
  function ensLireChoix(session, brut) {
    const opts = session.ensOptions || [];
    if (brut.indexOf(ENS) === 0) return brut;
    const n = brut.match(/^\s*(\d{1,2})\s*[.)]?\s*$/);
    if (n) { const o = opts[parseInt(n[1], 10) - 1]; return o ? o.id : null; }
    const t = ensNorm(brut);
    if (!t) return null;
    const exact = opts.filter((o) => ensNorm(o.title) === t);
    if (exact.length === 1) return exact[0].id;
    if (t.length >= 3) { const part = opts.filter((o) => ensNorm(o.title).indexOf(t) !== -1); if (part.length === 1) return part[0].id; }
    return null;
  }
  function ensLignePlus(session, offset) { return { id: ENS + "PLUS_" + offset, title: sh.t(session, "Voir plus ▸", "See more ▸"), description: "" }; }
  function ensLigneRetour(session, fr, en) { return { id: ENS + "BACK", title: "◀ " + sh.t(session, fr || "Retour", en || "Back"), description: "" }; }
  function ensLigneCatalogue(session) { return { id: ENS + "CAT", title: sh.t(session, "🛍️ Voir le catalogue", "🛍️ Browse catalog"), description: "" }; }
  function ensListeArticles() { return state.catalog.map((p) => p.nom).join(", "); }

  function ensRetourCatalogue(session, debutFr, debutEn) {
    session.stage = "idle"; session.pretPourChoix = true; session.menuEns = null; session.ensOptions = null;
    const liste = ensListeArticles();
    return sh.t(session, (debutFr ? debutFr + " " : "") + "Quel article vous intéresse ? Nous avons : " + liste + ".", (debutEn ? debutEn + " " : "") + "Which item are you interested in? We have: " + liste + ".");
  }

  // ---- Choix du magasin ----
  function ensDemanderMagasin(session, texteOrigine, changement) {
    const actifs = enseigne.magasinsActifs(ens());
    if (texteOrigine && matchProduct(texteOrigine)) session.ensTexteApres = texteOrigine; // lien de commande : on le rejoue une fois le magasin choisi
    session.ensQuartier = null; session.ensOffset = 0;
    const quartiers = ensQuartiers();
    session.stage = actifs.length > 7 && quartiers.length >= 2 ? "ens_quartier" : "ens_magasin";
    return session.stage === "ens_quartier" ? ensMenuQuartiers(session, changement) : ensMenuMagasins(session, changement);
  }
  function ensQuartiers() {
    const vus = {}; const out = [];
    enseigne.magasinsActifs(ens()).forEach((m) => { const q = m.quartier || ""; if (q && !vus[q]) { vus[q] = 1; out.push(q); } });
    return out.sort((a, b) => a.localeCompare(b, "fr"));
  }
  function ensEntete(session, changement) {
    const nom = ensNomMarchand();
    return changement || !nom
      ? sh.t(session, "Choisissez le magasin où vous souhaitez retirer vos courses.", "Choose the store where you want to pick up your groceries.")
      : sh.t(session, "Bienvenue chez " + nom + " ! Dans quel magasin souhaitez-vous retirer vos courses ?", "Welcome to " + nom + "! Which store would you like to pick up your groceries from?");
  }
  function ensMenuQuartiers(session, changement) {
    const qs = ensQuartiers(); const off = session.ensOffset || 0;
    const par = ENS_PAR_PAGE; const restant = qs.length - off;
    const page = qs.slice(off, off + (restant > par ? par - 1 : par));
    const lignes = page.map((q, i) => {
      const n = enseigne.magasinsActifs(ens()).filter((m) => m.quartier === q).length;
      return { id: ENS + "Q_" + (off + i), title: q, description: n + sh.t(session, n > 1 ? " magasins" : " magasin", n > 1 ? " stores" : " store") };
    });
    if (restant > par) lignes.push(ensLignePlus(session, off + page.length));
    return ensPresenter(session, ensEntete(session, changement) + sh.t(session, "\nD'abord, votre quartier :", "\nFirst, your neighbourhood:"), lignes, sh.t(session, "Voir les quartiers", "See neighbourhoods"), sh.t(session, "Quartiers", "Neighbourhoods"));
  }
  function ensMagasinsListe(session) {
    const e = ens(); const compte = enseigne.compteClient(e, ensCleClient(session), false);
    let liste = enseigne.magasinsActifs(e);
    if (session.ensQuartier) liste = liste.filter((m) => m.quartier === session.ensQuartier);
    liste = liste.slice().sort((a, b) => ((compte && compte.magasinPrefere === b.id) ? 1 : 0) - ((compte && compte.magasinPrefere === a.id) ? 1 : 0) || a.nom.localeCompare(b.nom, "fr"));
    return { liste, compte };
  }
  function ensMenuMagasins(session, changement) {
    const { liste, compte } = ensMagasinsListe(session);
    const off = session.ensOffset || 0; const par = ENS_PAR_PAGE;
    const retour = session.ensQuartier ? 1 : 0;
    const dispo = par - retour; const restant = liste.length - off;
    const page = liste.slice(off, off + (restant > dispo ? dispo - 1 : dispo));
    const lignes = page.map((m) => ({
      id: ENS + "M_" + m.id, title: m.nom,
      description: ((compte && compte.magasinPrefere === m.id) ? sh.t(session, "⭐ Votre magasin habituel · ", "⭐ Your usual store · ") : "") + [m.quartier, m.adresse].filter(Boolean).join(" · ")
    }));
    if (restant > dispo) lignes.push(ensLignePlus(session, off + page.length));
    if (retour) lignes.push(ensLigneRetour(session, "Autre quartier", "Other neighbourhood"));
    const corps = session.ensQuartier ? sh.t(session, "Quartier " + session.ensQuartier + " : quel magasin ?", session.ensQuartier + ": which store?") : ensEntete(session, changement);
    return ensPresenter(session, corps, lignes, sh.t(session, "Voir les magasins", "See stores"), sh.t(session, "Nos magasins", "Our stores"));
  }

  function ensChoisirMagasin(session, magasin) {
    session.magasinId = magasin.id;
    session.stage = "idle"; session.menuEns = null; session.ensOptions = null; session.ensQuartier = null; session.ensOffset = 0;
    const compte = enseigne.compteClient(ens(), ensCleClient(session), true);
    if (compte) compte.magasinPrefere = magasin.id;
    saveState();
    // Les articles du panier indisponibles dans CE magasin sont retires, avec un message clair.
    const retires = []; session.cart = (session.cart || []).filter((it) => { if (enseigne.enRupture(magasin, it.productId)) { retires.push(it.produit); return false; } return true; });
    const note = retires.length ? sh.t(session, "\n⚠️ Indisponible dans ce magasin, retiré de votre panier : " + retires.join(", ") + ".", "\n⚠️ Not available in this store, removed from your cart: " + retires.join(", ") + ".") : "";
    const horaires = magasin.creneaux ? magasin.creneaux.ouverture + "–" + magasin.creneaux.fermeture : "";
    const intro = sh.t(session,
      "🏬 Parfait, vous retirerez vos courses au magasin " + magasin.nom + (magasin.adresse ? " (" + magasin.adresse + ")" : "") + (horaires ? ", ouvert de " + horaires : "") + "." + note,
      "🏬 Great, you will pick up your groceries at " + magasin.nom + (magasin.adresse ? " (" + magasin.adresse + ")" : "") + (horaires ? ", open " + horaires : "") + "." + note);
    const apres = session.ensTexteApres; session.ensTexteApres = null;
    if (apres) { const r = processMessage(session, apres); return intro + "\n\n" + r; }
    return ensRetourCatalogue(session, intro, intro);
  }

  // ---- Retrait : jour puis creneau ----
  function ensMenuJours(session, note) {
    const mg = ensMagasinDeSession(session);
    const jours = enseigne.creneauxDisponibles(mg, ensCommandesReelles(), maintenant());
    if (!jours.length) {
      session.stage = "idle"; session.menuEns = null;
      return (note || "") + sh.t(session,
        "Désolé, aucun créneau de retrait n'est disponible pour le moment au magasin " + mg.nom + (mg.telephone ? " (tél. " + mg.telephone + ")" : "") + ". Votre panier est conservé : réessayez plus tard ou changez de magasin (écrivez « changer de magasin »).",
        "Sorry, no pickup slot is available right now at " + mg.nom + (mg.telephone ? " (tel. " + mg.telephone + ")" : "") + ". Your cart is kept: try again later or change store (write \"change store\").");
    }
    const recap = describeItems(session.cart) + "\nTotal : " + formatFcfa(itemsTotal(session.cart)) + noteGrosPanier(session);
    const tete = (note || "") + sh.t(session, "Voici votre panier :\n" + recap, "Here's your cart:\n" + recap.replace("Total :", "Total:"));
    if (jours.length === 1) { session.ensJour = jours[0].jour; return ensMenuHeures(session, tete); }
    session.stage = "ens_creneau_jour";
    const lignes = jours.map((j) => ({ id: ENS + "J_" + j.jour, title: enseigne.libelleJour(j.jour, maintenant(), session.langue), description: j.creneaux.length + sh.t(session, " créneaux", " slots") }));
    return ensPresenter(session, tete + sh.t(session, "\n\n🏬 Retrait au magasin " + mg.nom + ". Quel jour ?", "\n\n🏬 Pickup at " + mg.nom + ". Which day?"), lignes, sh.t(session, "Choisir le jour", "Choose a day"), sh.t(session, "Jours de retrait", "Pickup days"));
  }
  function ensMenuHeures(session, tete) {
    const mg = ensMagasinDeSession(session);
    const jours = enseigne.creneauxDisponibles(mg, ensCommandesReelles(), maintenant());
    const j = jours.filter((x) => x.jour === session.ensJour)[0];
    if (!j) return ensMenuJours(session, sh.t(session, "Ce jour n'est plus disponible.\n\n", "That day is no longer available.\n\n"));
    session.stage = "ens_creneau_heure";
    const off = session.ensOffset || 0; const autreJour = jours.length > 1 ? 1 : 0;
    const dispo = ENS_PAR_PAGE - autreJour; const restant = j.creneaux.length - off;
    const page = j.creneaux.slice(off, off + (restant > dispo ? dispo - 1 : dispo));
    const lignes = page.map((c) => ({ id: ENS + "H_" + c.id, title: c.heure + "–" + c.fin, description: "" }));
    if (restant > dispo) lignes.push(ensLignePlus(session, off + page.length));
    if (autreJour) lignes.push(ensLigneRetour(session, "Autre jour", "Other day"));
    const corps = (tete ? tete + "\n\n" : "") + sh.t(session, "🕐 " + enseigne.libelleJour(j.jour, maintenant(), session.langue) + " : à quelle heure souhaitez-vous retirer ?", "🕐 " + enseigne.libelleJour(j.jour, maintenant(), session.langue) + ": what time would you like to pick up?");
    return ensPresenter(session, corps, lignes, sh.t(session, "Choisir l'heure", "Choose a time"), sh.t(session, "Heures de retrait", "Pickup times"));
  }

  // Appele par finaliserPanier() : un client d'enseigne ne choisit pas livraison/retrait, il retire toujours en magasin.
  function ensDemarrerRetrait(session) {
    const mg = ensMagasinDeSession(session);
    if (!mg) { session.ensApresMagasin = "finaliser"; return ensDemanderMagasin(session, null, false); }
    const retires = []; session.cart = session.cart.filter((it) => { if (enseigne.enRupture(mg, it.productId)) { retires.push(it.produit); return false; } return true; });
    let note = "";
    if (retires.length) note = sh.t(session, "⚠️ Plus disponible au magasin " + mg.nom + ", retiré de votre panier : " + retires.join(", ") + ".\n\n", "⚠️ No longer available at " + mg.nom + ", removed from your cart: " + retires.join(", ") + ".\n\n");
    if (!session.cart.length) return ensRetourCatalogue(session, note + sh.t(session, "Votre panier est vide.", "Your cart is empty."), note + "Your cart is empty.");
    session.modeLivraison = "retrait"; session.ensOffset = 0; session.ensJour = null;
    return ensMenuJours(session, note);
  }

  // Dernier controle juste avant de creer la commande : le creneau est-il toujours libre ?
  function ensVerifierAvantCommande(session) {
    if (!ensOperationnel() || !session.magasinId || session.modeLivraison !== "retrait" || !session.creneau) return null;
    const mg = ensMagasinDeSession(session);
    if (!mg) return ensDemanderMagasin(session, null, true);
    const r = enseigne.resoudreCreneau(mg, session.creneau.id, ensCommandesReelles(), maintenant(), session.langue);
    if (r.erreur) { session.creneau = null; session.ensOffset = 0; return ensMenuJours(session, sh.t(session, "Ce créneau vient d'être pris. ", "That slot has just been taken. ")); }
    return null;
  }

  function ensTelephoneSession(session) {
    const brut = String(session.fromPhone || "").replace(/\D/g, "");
    return brut && REGEX_TELEPHONE.test(brut) ? brut : null;
  }

  // ---- Fidelite ----
  function ensTexteRegles(session) {
    const f = ens().fidelite;
    return sh.t(session,
      "1 point par tranche de " + formatFcfa(f.montantParPoint) + " d'achat retiré ; à " + f.seuilBon + " points, un bon d'achat de " + formatFcfa(f.valeurBon) + " (valable " + f.validiteBonJours + " jours).",
      "1 point per " + formatFcfa(f.montantParPoint) + " of collected purchases; at " + f.seuilBon + " points, a " + formatFcfa(f.valeurBon) + " voucher (valid " + f.validiteBonJours + " days).");
  }
  function ensProposerFidelite(session, prefixe) {
    session.stage = "ens_fidelite";
    const corps = (prefixe ? prefixe + "\n\n" : "") + sh.t(session,
      "🎁 Programme de fidélité : votre numéro WhatsApp devient votre carte, sans rien à présenter. " + ensTexteRegles(session) + "\nSouhaitez-vous y participer ? (oui / non)",
      "🎁 Loyalty programme: your WhatsApp number becomes your card, nothing to show. " + ensTexteRegles(session) + "\nWould you like to join? (yes / no)");
    return ensPresenterBoutons(session, corps, [{ id: ENS + "OUI", title: sh.t(session, "Oui, participer", "Yes, join") }, { id: ENS + "NON", title: sh.t(session, "Non merci", "No thanks") }]);
  }
  function ensMessagePoints(session) {
    const e = ens();
    if (!e.fidelite.actif) return sh.t(session, "Le programme de fidélité n'est pas encore ouvert dans cette enseigne.", "The loyalty programme is not open yet.");
    const solde = enseigne.soldeClient(e, ensCleClient(session), maintenant());
    if (!solde) return ensProposerFidelite(session, "");
    const bons = solde.bons.map((b) => "• " + b.code + " — " + formatFcfa(b.valeur) + sh.t(session, " (jusqu'au ", " (until ") + new Date(b.expireLe).toLocaleDateString(session.langue === "en" ? "en-GB" : "fr-FR") + ")").join("\n");
    return sh.t(session,
      "🎁 Vos points : " + solde.points + ". Il vous en manque " + solde.manque + " pour un bon d'achat de " + formatFcfa(solde.valeurBon) + "." + (bons ? "\n\nVos bons à présenter au retrait :\n" + bons : "") + "\n\nLes points sont crédités quand vous retirez votre commande.",
      "🎁 Your points: " + solde.points + ". You need " + solde.manque + " more for a " + formatFcfa(solde.valeurBon) + " voucher." + (bons ? "\n\nYour vouchers to show at pickup:\n" + bons : "") + "\n\nPoints are credited when you collect your order.");
  }

  // ---- Favoris ----
  function ensDetailFavori(f) {
    const p = state.catalog.filter((x) => x.id === f.productId)[0];
    if (!p) return null;
    let v = p.variantes.filter((x) => x.couleur === f.couleur && x.taille === f.taille)[0];
    if (!v && p.variantes.length === 1) v = p.variantes[0];
    return v ? { p, v } : null;
  }
  function ensLibelleFavori(f) {
    const d = ensDetailFavori(f);
    if (!d) return f.productId;
    return joindreVariante(" ", d.p.nom, d.v.couleur, d.v.taille);
  }
  // Ajoute des lignes {productId,couleur,taille,quantite} au panier en respectant le stock et les ruptures du magasin.
  function ensAjouterAuPanier(session, lignes) {
    const mg = ensMagasinDeSession(session); const ajoutes = []; const ignores = [];
    lignes.forEach((l) => {
      const d = ensDetailFavori(l);
      if (!d) { ignores.push((l.produit || l.productId) + sh.t(session, " (n'existe plus)", " (no longer sold)")); return; }
      const nom = joindreVariante(" ", d.p.nom, d.v.couleur, d.v.taille);
      if (mg && enseigne.enRupture(mg, d.p.id)) { ignores.push(nom + sh.t(session, " (indisponible dans ce magasin)", " (not available in this store)")); return; }
      const virt = virtualStockBot(d.p.id, d.v, session);
      const existant = session.cart.filter((it) => it.productId === d.p.id && it.couleur === d.v.couleur && it.taille === d.v.taille)[0];
      const deja = existant ? existant.quantite : 0;
      const voulue = Math.max(1, Number(l.quantite) || 1);
      const possible = Math.min(voulue, virt - deja);
      if (possible <= 0) { ignores.push(nom + sh.t(session, " (en rupture)", " (out of stock)")); return; }
      if (existant) existant.quantite += possible;
      else session.cart.push({ productId: d.p.id, produit: d.p.nom, couleur: d.v.couleur, taille: d.v.taille, quantite: possible, prixUnitaire: d.v.prix });
      ajoutes.push(possible + " × " + nom + (possible < voulue ? sh.t(session, " (stock limité)", " (limited stock)") : ""));
    });
    reconnaitreGrossiste(session); retarifer(session);
    return { ajoutes, ignores };
  }
  function ensResumeAjout(session, r) {
    let t = "";
    if (r.ajoutes.length) t += sh.t(session, "Ajouté au panier ✅\n", "Added to cart ✅\n") + r.ajoutes.map((x) => "• " + x).join("\n");
    if (r.ignores.length) t += (t ? "\n" : "") + sh.t(session, "⚠️ Non ajouté :\n", "⚠️ Not added:\n") + r.ignores.map((x) => "• " + x).join("\n");
    return t;
  }
  function ensMenuFavoris(session, note) {
    const c = enseigne.compteClient(ens(), ensCleClient(session), false);
    const favs = c ? c.favoris : [];
    if (!favs.length) {
      return ensRetourCatalogue(session,
        (note ? note + "\n\n" : "") + "⭐ Vous n'avez pas encore de favoris. Ajoutez votre panier en favoris (« mettre en favoris » depuis le panier) pour recommander en deux touches.",
        (note ? note + "\n\n" : "") + "⭐ You have no favourites yet. Save your cart as favourites (\"save to favourites\" from the cart) to reorder in two taps.");
    }
    session.stage = "ens_favoris";
    const off = session.ensOffset || 0; const restant = favs.length - off;
    const reserve = 3 + (session.cart.length ? 1 : 0); // tout ajouter, gerer, catalogue, (panier)
    const dispo = Math.max(2, 7 - reserve);
    const page = favs.slice(off, off + (restant > dispo ? dispo - 1 : dispo));
    const lignes = page.map((f, i) => ({ id: ENS + "FAV_" + (off + i), title: tronquer24(ensLibelleFavori(f)), description: sh.t(session, "Ajouter × " + f.quantite, "Add × " + f.quantite) }));
    if (restant > dispo) lignes.push(ensLignePlus(session, off + page.length));
    lignes.push({ id: ENS + "FAVTOUT", title: sh.t(session, "➕ Tout ajouter (" + favs.length + ")", "➕ Add all (" + favs.length + ")"), description: sh.t(session, "Tous vos favoris au panier", "All favourites to cart") });
    if (session.cart.length) lignes.push({ id: ENS + "PANIER", title: sh.t(session, "🛒 Mon panier (" + session.cart.length + ")", "🛒 My cart (" + session.cart.length + ")"), description: sh.t(session, "Voir ou terminer", "View or complete") });
    lignes.push({ id: ENS + "FAVGERER", title: sh.t(session, "✏️ Gérer mes favoris", "✏️ Manage favourites"), description: "" });
    lignes.push(ensLigneCatalogue(session));
    const detail = favs.map((f, i) => (i + 1) + ". " + ensLibelleFavori(f) + " × " + f.quantite).join("\n");
    const corps = (note ? note + "\n\n" : "") + sh.t(session, "⭐ Vos favoris :\n" + detail + "\n\nTouchez un favori pour l'ajouter au panier.", "⭐ Your favourites:\n" + detail + "\n\nTap a favourite to add it to your cart.");
    return ensPresenter(session, corps, lignes, sh.t(session, "Mes favoris", "My favourites"), sh.t(session, "Favoris", "Favourites"));
  }
  function tronquer24(s) { s = String(s); return s.length > 24 ? s.slice(0, 23) + "…" : s; }
  function ensMenuFavorisGerer(session, note) {
    const c = enseigne.compteClient(ens(), ensCleClient(session), false);
    const favs = c ? c.favoris : [];
    if (!favs.length) return ensMenuFavoris(session, note);
    session.stage = "ens_favoris_gerer";
    const off = session.ensOffset || 0; const restant = favs.length - off; const dispo = ENS_PAR_PAGE - 1;
    const page = favs.slice(off, off + (restant > dispo ? dispo - 1 : dispo));
    const lignes = page.map((f, i) => ({ id: ENS + "FAVDEL_" + (off + i), title: tronquer24(ensLibelleFavori(f)), description: sh.t(session, "🗑️ Retirer des favoris", "🗑️ Remove from favourites") }));
    if (restant > dispo) lignes.push(ensLignePlus(session, off + page.length));
    lignes.push(ensLigneRetour(session, "Mes favoris", "My favourites"));
    return ensPresenter(session, (note ? note + "\n\n" : "") + sh.t(session, "Quel favori souhaitez-vous retirer ?", "Which favourite do you want to remove?"), lignes, sh.t(session, "Choisir", "Choose"), sh.t(session, "Gérer mes favoris", "Manage favourites"));
  }
  function ensCommandeAFaire(session) { // derniere commande non annulee de ce client
    const tel = ensCleClient(session);
    const liste = state.orders.filter((o) => o.fromWhatsapp === tel && o.statut !== "Annulée" && (o.items || []).length)
      .sort((a, b) => new Date(b.dateISO) - new Date(a.dateISO));
    return liste[0] || null;
  }
  function ensRefaire(session) {
    const o = ensCommandeAFaire(session);
    if (!o) return ensRetourCatalogue(session, "Vous n'avez pas encore de commande à refaire.", "You have no previous order to repeat yet.");
    const r = ensAjouterAuPanier(session, o.items.map((it) => ({ productId: it.productId, couleur: it.couleur, taille: it.taille, quantite: it.quantite, produit: it.produit })));
    if (!session.cart.length) return ensRetourCatalogue(session, ensResumeAjout(session, r) + "\n\n" + sh.t(session, "Rien n'a pu être ajouté.", "Nothing could be added."), ensResumeAjout(session, r) + "\n\nNothing could be added.");
    const tete = sh.t(session, "🔁 Votre dernière commande (" + orderRef(o) + ") :\n", "🔁 Your last order (" + orderRef(o) + "):\n") + ensResumeAjout(session, r) + "\n\n";
    session.menuEns = null; session.ensOptions = null;
    return tete + afficherPanier(session);
  }
  function ensOuvrirEspace(session) {
    const e = ens(); session.stage = "ens_espace";
    const lignes = [{ id: ENS + "FAVORIS", title: sh.t(session, "⭐ Mes favoris", "⭐ My favourites"), description: sh.t(session, "Commander en deux touches", "Order in two taps") }];
    if (ensCommandeAFaire(session)) lignes.push({ id: ENS + "REFAIRE", title: sh.t(session, "🔁 Refaire ma dernière commande", "🔁 Repeat my last order").slice(0, 24), description: sh.t(session, "Retrouver mon dernier panier", "Get my last cart back") });
    if (e.fidelite.actif) lignes.push({ id: ENS + "POINTS", title: sh.t(session, "🎁 Mes points", "🎁 My points"), description: sh.t(session, "Solde et bons d'achat", "Balance and vouchers") });
    if (ensPlusieursMagasins()) lignes.push({ id: ENS + "MAGASIN", title: sh.t(session, "🏬 Changer de magasin", "🏬 Change store"), description: ensMagasinDeSession(session) ? ensMagasinDeSession(session).nom : "" });
    lignes.push(ensLigneCatalogue(session));
    return ensPresenter(session, sh.t(session, "Que souhaitez-vous faire ?", "What would you like to do?"), lignes, sh.t(session, "Mon espace", "My space"), sh.t(session, "Mon espace", "My space"));
  }

  // ---- Machine a etats des etapes ens_* ----
  function ensEtape(session, brut, trace) {
    const st = session.stage;
    trace.entites = { "Réponse client": brut };
    const choix = ensLireChoix(session, brut);

    // Echappatoires valables a toute etape
    if (choix === ENS + "CAT" || (!choix && /^(catalogue|menu|continuer|continue)\b/i.test(ensNorm(brut)))) { trace.action = "Client revient au catalogue"; return ensRetourCatalogue(session, "", ""); }
    if (choix === ENS + "PANIER" || sh.demandeVoirPanier(brut)) { session.menuEns = null; trace.action = "Client consulte son panier"; return afficherPanier(session); }
    if (choix === ENS + "ESPACE") return ensOuvrirEspace(session);
    if (choix === ENS + "FAVORIS") { session.ensOffset = 0; return ensMenuFavoris(session); }
    if (choix === ENS + "REFAIRE") return ensRefaire(session);
    if (choix === ENS + "POINTS") { session.stage = "idle"; session.pretPourChoix = false; return ensMessagePoints(session); }
    if (choix === ENS + "MAGASIN") return ensDemanderMagasin(session, null, true);

    if (choix && choix.indexOf(ENS + "PLUS_") === 0) {
      session.ensOffset = parseInt(choix.slice((ENS + "PLUS_").length), 10) || 0;
      if (st === "ens_quartier") return ensMenuQuartiers(session);
      if (st === "ens_magasin") return ensMenuMagasins(session);
      if (st === "ens_creneau_heure") return ensMenuHeures(session);
      if (st === "ens_favoris") return ensMenuFavoris(session);
      if (st === "ens_favoris_gerer") return ensMenuFavorisGerer(session);
    }

    if (st === "ens_quartier") {
      if (choix && choix.indexOf(ENS + "Q_") === 0) {
        const q = ensQuartiers()[parseInt(choix.slice((ENS + "Q_").length), 10)];
        if (q) { session.ensQuartier = q; session.ensOffset = 0; session.stage = "ens_magasin"; trace.action = "Client choisit le quartier " + q; return ensMenuMagasins(session); }
      }
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensMenuQuartiers(session);
    }
    if (st === "ens_magasin") {
      if (choix === ENS + "BACK") { session.ensQuartier = null; session.ensOffset = 0; session.stage = "ens_quartier"; return ensMenuQuartiers(session); }
      if (choix && choix.indexOf(ENS + "M_") === 0) {
        const m = enseigne.trouverMagasin(ens(), choix.slice((ENS + "M_").length));
        if (m && m.actif !== false) {
          trace.action = "Client choisit le magasin " + m.nom;
          const finaliser = session.ensApresMagasin === "finaliser"; session.ensApresMagasin = null;
          const r = ensChoisirMagasin(session, m);
          if (finaliser && session.cart.length && session.stage === "idle") { session.pretPourChoix = false; return ensDemarrerRetrait(session); }
          return r;
        }
      }
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensMenuMagasins(session);
    }
    if (st === "ens_creneau_jour") {
      if (choix && choix.indexOf(ENS + "J_") === 0) { session.ensJour = choix.slice((ENS + "J_").length); session.ensOffset = 0; trace.action = "Client choisit le jour de retrait " + session.ensJour; return ensMenuHeures(session); }
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensMenuJours(session);
    }
    if (st === "ens_creneau_heure") {
      if (choix === ENS + "BACK") { session.ensOffset = 0; session.ensJour = null; return ensMenuJours(session); }
      if (choix && choix.indexOf(ENS + "H_") === 0) {
        const mg = ensMagasinDeSession(session);
        if (!mg) return ensDemanderMagasin(session, null, true);
        const r = enseigne.resoudreCreneau(mg, choix.slice((ENS + "H_").length), ensCommandesReelles(), maintenant(), session.langue);
        if (r.erreur) { session.ensOffset = 0; return sh.t(session, "Ce créneau vient d'être pris. ", "That slot has just been taken. ") + ensMenuHeures(session); }
        session.creneau = r.creneau; session.menuEns = null; session.ensOptions = null;
        session.modeLivraison = "retrait";
        session.adresse = "Retrait — " + mg.nom + (mg.adresse ? ", " + mg.adresse : "") + " — " + r.creneau.libelle;
        trace.action = "Créneau de retrait choisi : " + r.creneau.libelle + " (" + mg.nom + ")";
        session.stage = "awaiting_delivery";
        const tel = ensTelephoneSession(session);
        if (tel) return processMessage(session, tel); // le numero WhatsApp du client sert de telephone ; il peut le corriger au recapitulatif
        return sh.t(session, "✅ Créneau retenu : " + r.creneau.libelle + " au magasin " + mg.nom + ". Merci de m'indiquer votre numéro de téléphone pour vous joindre (exemple : 6xxxxxxxx).", "✅ Slot booked: " + r.creneau.libelle + " at " + mg.nom + ". Please share your phone number so we can reach you (e.g. 6xxxxxxxx).");
      }
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensMenuHeures(session);
    }
    if (st === "ens_fidelite") {
      const oui = choix === ENS + "OUI" || parseAffirmative(brut); const non = choix === ENS + "NON" || parseNegative(brut);
      if (oui || non) {
        enseigne.enregistrerConsentement(ens(), ensCleClient(session), oui && !non, maintenant()); saveState();
        trace.action = oui ? "Client rejoint le programme de fidélité" : "Client refuse le programme de fidélité";
        session.stage = "idle"; session.menuEns = null; session.ensOptions = null; session.pretPourChoix = false;
        return oui
          ? sh.t(session, "🎉 Bienvenue dans le programme ! Vos points seront crédités quand vous retirerez votre commande. Écrivez « mes points » à tout moment pour voir votre solde.", "🎉 Welcome to the programme! Your points will be credited when you collect your order. Write \"my points\" any time to see your balance.")
          : sh.t(session, "Pas de souci, aucune donnée de fidélité ne sera conservée. Vous pourrez rejoindre plus tard en écrivant « fidélité ».", "No problem, no loyalty data will be kept. You can join later by writing \"loyalty\".");
      }
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensProposerFidelite(session, "");
    }
    if (st === "ens_espace") {
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensOuvrirEspace(session);
    }
    if (st === "ens_favoris") {
      if (choix === ENS + "FAVGERER") { session.ensOffset = 0; return ensMenuFavorisGerer(session); }
      const c = enseigne.compteClient(ens(), ensCleClient(session), false); const favs = c ? c.favoris : [];
      if (choix === ENS + "FAVTOUT") { const r = ensAjouterAuPanier(session, favs); trace.action = "Client ajoute tous ses favoris au panier"; return ensMenuFavoris(session, ensResumeAjout(session, r)); }
      if (choix && choix.indexOf(ENS + "FAV_") === 0) {
        const f = favs[parseInt(choix.slice((ENS + "FAV_").length), 10)];
        if (f) { const r = ensAjouterAuPanier(session, [f]); trace.action = "Client ajoute un favori au panier"; return ensMenuFavoris(session, ensResumeAjout(session, r)); }
      }
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensMenuFavoris(session);
    }
    if (st === "ens_favoris_gerer") {
      if (choix === ENS + "BACK") { session.ensOffset = 0; return ensMenuFavoris(session); }
      if (choix && choix.indexOf(ENS + "FAVDEL_") === 0) {
        const idx = parseInt(choix.slice((ENS + "FAVDEL_").length), 10);
        const c = enseigne.compteClient(ens(), ensCleClient(session), false);
        const f = c && c.favoris[idx];
        const nom = f ? ensLibelleFavori(f) : "";
        const r = enseigne.retirerFavori(ens(), ensCleClient(session), idx);
        if (!r.erreur) { saveState(); trace.action = "Client retire un favori"; return ensMenuFavorisGerer(session, sh.t(session, "Retiré des favoris : " + nom, "Removed from favourites: " + nom)); }
      }
      return sh.t(session, "Je n'ai pas compris. ", "I didn't understand. ") + ensMenuFavorisGerer(session);
    }
    session.stage = "idle";
    return null;
  }

  // Appele depuis processMessage() quand le volet enseigne est actif. Renvoie une reponse, ou null pour laisser le moteur catalogue continuer.
  function traiterEnseigne(session, text, trace) {
    const brut = String(text || "").trim();
    if (String(session.stage).indexOf("ens_") === 0) {
      const r = ensEtape(session, brut, trace);
      logTrace(session, trace);
      return r;
    }
    if (["idle", "awaiting_quantity", "awaiting_more_items", "viewing_cart"].indexOf(session.stage) === -1) return null;
    if (!ensMagasinDeSession(session)) {
      session.magasinId = null;
      const actifs = enseigne.magasinsActifs(ens());
      if (actifs.length === 1) { session.magasinId = actifs[0].id; }
      else {
        if (session.stage === "awaiting_quantity") { session.productId = null; session.couleur = null; session.taille = null; session.quantite = null; }
        session.stage = "idle";
        trace.action = "Choix du magasin demandé (enseigne)"; trace.entites = { "Réponse client": brut };
        const r = ensDemanderMagasin(session, brut, false);
        logTrace(session, trace);
        return r;
      }
    }
    const court = brut.length <= 80;
    const estId = brut.indexOf(ENS) === 0;
    const quitterSelection = () => { if (session.stage === "awaiting_quantity") { session.productId = null; session.couleur = null; session.taille = null; session.quantite = null; } };
    let r = null;
    if (brut === ENS + "ESPACE") { quitterSelection(); r = ensOuvrirEspace(session); }
    else if (brut === ENS + "FAVAJOUT" || (court && !estId && RE_ENS_FAV_AJOUT.test(brut))) {
      if (!session.cart.length) r = sh.t(session, "Votre panier est vide : ajoutez d'abord des articles, puis enregistrez-les en favoris.", "Your cart is empty: add items first, then save them as favourites.");
      else {
        const res = enseigne.ajouterFavoris(ens(), ensCleClient(session), session.cart.map((it) => ({ productId: it.productId, couleur: it.couleur, taille: it.taille, quantite: it.quantite }))); saveState();
        trace.action = "Panier enregistré en favoris";
        r = sh.t(session, "⭐ Enregistré en favoris (" + res.total + " au total" + (res.pleins ? ", limite atteinte" : "") + "). Écrivez « mes favoris » pour les retrouver.\n\n", "⭐ Saved to favourites (" + res.total + " in total" + (res.pleins ? ", limit reached" : "") + "). Write \"my favourites\" to find them.\n\n") + afficherPanierTexte(session, session.cart);
      }
    }
    else if (brut === ENS + "FAVORIS" || (court && !estId && RE_ENS_FAV.test(brut))) { quitterSelection(); session.ensOffset = 0; r = ensMenuFavoris(session); }
    else if (brut === ENS + "REFAIRE" || (court && !estId && RE_ENS_REFAIRE.test(brut))) { quitterSelection(); r = ensRefaire(session); }
    else if (brut === ENS + "POINTS" || (court && !estId && RE_ENS_POINTS.test(brut) && !matchProduct(brut))) { quitterSelection(); r = ensMessagePoints(session); }
    else if (brut === ENS + "MAGASIN" || (court && !estId && RE_ENS_MAGASIN.test(brut))) { quitterSelection(); session.stage = "idle"; r = ensDemanderMagasin(session, null, true); }
    else if (brut === ENS + "PANIER") { quitterSelection(); r = afficherPanier(session); }
    else if (brut === ENS + "CAT") { quitterSelection(); r = ensRetourCatalogue(session, "", ""); }
    if (r !== null) { trace.entites = { "Réponse client": brut }; if (!trace.action) trace.action = "Volet enseigne"; logTrace(session, trace); }
    return r;
  }

  // A la creation d'une commande : rattache la commande au magasin, au creneau et a l'espace de preparation.
  function ensMarquerCommande(order, session) {
    if (!ensOperationnel() || !session.magasinId) return;
    const mg = ensMagasinDeSession(session); if (!mg) return;
    order.magasinId = mg.id; order.magasinNom = mg.nom; order.creneau = session.creneau || null;
    order.prepa = "nouvelle"; order.prepaHistorique = [{ etat: "nouvelle", dateISO: order.dateISO }];
  }
  // A la confirmation par le client : alerte du magasin (en plus des numeros du marchand) + suite du parcours.
  function ensApresConfirmation(order, session, reply) {
    const mg = order.magasinId ? enseigne.trouverMagasin(ens(), order.magasinId) : null;
    if (!mg) return reply;
    const compte = enseigne.compteClient(ens(), ensCleClient(session), true);
    if (compte) { compte.magasinPrefere = mg.id; }
    saveState();
    const libC = order.creneau ? order.creneau.libelle : "";
    let suite = sh.t(session,
      "\n\n🏬 Retrait : magasin " + mg.nom + (mg.adresse ? " (" + mg.adresse + ")" : "") + (libC ? ", " + libC : "") + ". Référence " + orderRef(order) + ". Vous recevrez « Votre commande est prête » ici. Le paiement se fait à la caisse lors du retrait.",
      "\n\n🏬 Pickup: " + mg.nom + (mg.adresse ? " (" + mg.adresse + ")" : "") + (libC ? ", " + libC : "") + ". Reference " + orderRef(order) + ". You'll get \"Your order is ready\" here. Payment at the till when you collect.");
    const f = ens().fidelite;
    if (f.actif && (!compte || compte.fidelite.consentement === null)) return ensProposerFidelite(session, reply + suite);
    return reply + suite;
  }
  function ensNumerosAlerteMagasin(order) {
    const mg = order && order.magasinId ? enseigne.trouverMagasin(ens(), order.magasinId) : null;
    return mg ? mg.numerosAlerte.slice() : [];
  }
  // Une commande en attente de confirmation contient-elle un article que le magasin vient de declarer indisponible ?
  function ensArticlesIndisponibles(order) {
    const mg = order && order.magasinId ? enseigne.trouverMagasin(ens(), order.magasinId) : null;
    if (!mg) return [];
    return (order.items || []).filter((it) => enseigne.enRupture(mg, it.productId)).map((it) => it.produit);
  }

  // ---- API pour server.js ----
  function getEnseigne() {
    if (!state) return null;
    const e = ens();
    return { magasins: JSON.parse(JSON.stringify(e.magasins)), fidelite: Object.assign({}, e.fidelite) };
  }
  function ensAjouterMagasin(entree) { if (!state) return { erreur: "Marchand introuvable." }; const r = enseigne.ajouterMagasin(ens(), entree); if (!r.erreur) saveState(); return r; }
  function ensModifierMagasin(id, patch) { if (!state) return { erreur: "Marchand introuvable." }; const r = enseigne.modifierMagasin(ens(), id, patch); if (!r.erreur) saveState(); return r; }
  function ensRetirerMagasin(id) {
    if (!state) return { erreur: "Marchand introuvable." };
    if (state.orders.some((o) => o.magasinId === id)) return { erreur: "Ce magasin a déjà des commandes : désactivez-le plutôt que de le supprimer." };
    const r = enseigne.retirerMagasin(ens(), id); if (!r.erreur) saveState(); return r;
  }
  function ensDefinirRuptures(id, ids) { if (!state) return { erreur: "Marchand introuvable." }; const r = enseigne.definirRuptures(ens(), id, ids); if (!r.erreur) saveState(); return r; }
  function ensDefinirFidelite(patch) { if (!state) return { erreur: "Marchand introuvable." }; const e = ens(); e.fidelite = enseigne.normaliserFidelite(Object.assign({}, e.fidelite, patch || {})); saveState(); return { fidelite: Object.assign({}, e.fidelite) }; }
  function ensStatistiques(periode, ref) {
    if (!state) return null;
    const e = ens(); const p = periode || "mois"; const r = ref || maintenant();
    const cur = enseigne.debutFinPeriode(p, r);
    const prev = enseigne.periodePrecedente(p, cur.debut);
    const actuel = enseigne.statistiquesPeriode(e, state.orders, cur.debut, cur.fin);
    const precedent = enseigne.statistiquesPeriode(e, state.orders, prev.debut, prev.fin);
    return { periode: p, debut: cur.debut.toISOString(), fin: cur.fin.toISOString(), actuel, precedent: { total: precedent.total, magasins: precedent.magasins.map((m) => ({ id: m.id, ca: m.ca, commandes: m.commandes })) }, fidelite: enseigne.statistiquesFidelite(e, cur.debut, cur.fin) };
  }
  function ensCommandesPreparation(magasinId, filtre) {
    if (!state) return [];
    const f = filtre || "actives"; const now = maintenant().getTime();
    return state.orders.filter((o) => o.magasinId && o.source !== "simulateur" && (!magasinId || o.magasinId === magasinId))
      .filter((o) => {
        if (f === "toutes") return true;
        if (o.statut === "Annulée") return f === "annulees";
        if (f === "retirees") return o.prepa === "retiree";
        if (f === "annulees") return false;
        if (o.prepa === "retiree") return now - new Date((o.prepaHistorique || []).slice(-1)[0].dateISO || o.dateISO).getTime() < 24 * 3600 * 1000; // retirees des dernieres 24 h
        return true;
      })
      .sort((a, b) => (a.creneau && b.creneau ? new Date(a.creneau.debutISO) - new Date(b.creneau.debutISO) : new Date(b.dateISO) - new Date(a.dateISO)))
      .map((o) => ({ id: o.id, ref: orderRef(o), dateISO: o.dateISO, magasinId: o.magasinId, magasinNom: o.magasinNom, creneau: o.creneau || null, telephone: o.telephone, items: o.items, prix: o.prix, statut: o.statut, prepa: o.prepa || "nouvelle", raisonAnnulation: o.raisonAnnulation || null, pointsCredites: o.pointsCredites == null ? null : o.pointsCredites, historique: o.prepaHistorique || [] }));
  }
  function ensEnvoyerClient(order, fr, en) {
    if (order.source === "simulateur" || !order.fromWhatsapp) return;
    envoyerProactif(order.fromWhatsapp, order.langue === "en" ? en : fr, { type: "commande_prete" }).catch((erreur) => console.error("[" + merchantKey + "] Echec de l'envoi au client (" + orderRef(order) + ") :", erreur));
  }
  // Etat de preparation d'une commande de retrait. « prete » previent le client ; « retiree » passe la commande en « Livrée »
  // (le stock est decremente comme pour toute livraison) et credite les points de fidelite (une seule fois).
  function ensChangerPrepa(orderId, vers, par) {
    if (!state) return { erreur: "Marchand introuvable." };
    const order = state.orders.filter((o) => o.id === Number(orderId))[0];
    if (!order || !order.magasinId || order.source === "simulateur") return { erreur: "Commande introuvable." };
    if (order.statut === "Annulée") return { erreur: "Cette commande est annulée." };
    if (order.statut === "Nouvelle" && vers !== "nouvelle") return { erreur: "Le client n'a pas encore confirmé cette commande." };
    const r = enseigne.changerPrepa(order, vers, par, maintenant());
    if (r.erreur) return r;
    const mg = enseigne.trouverMagasin(ens(), order.magasinId);
    const nomMg = order.magasinNom || (mg && mg.nom) || "";
    let credit = null;
    if (vers === "prete") {
      const lib = order.creneau ? order.creneau.libelle : "";
      ensEnvoyerClient(order,
        "✅ Votre commande " + orderRef(order) + " est prête ! Retrait au magasin " + nomMg + (mg && mg.adresse ? " (" + mg.adresse + ")" : "") + (lib ? ", créneau " + lib : "") + ". Présentez-vous avec cette référence et réglez à la caisse. Merci !",
        "✅ Your order " + orderRef(order) + " is ready! Pickup at " + nomMg + (mg && mg.adresse ? " (" + mg.adresse + ")" : "") + (lib ? ", slot " + lib : "") + ". Show this reference and pay at the till. Thank you!");
    }
    if (vers === "retiree") {
      applyStatusChange(order, "Livrée");
      credit = enseigne.crediterCommande(ens(), order, maintenant());
      if (credit && (credit.credit > 0 || credit.bons.length)) {
        const fr = ["Merci de votre visite ! 🎁 +" + credit.credit + " point(s) · solde : " + credit.solde + " point(s)."]; const en = ["Thank you for your visit! 🎁 +" + credit.credit + " point(s) · balance: " + credit.solde + " point(s)."];
        credit.bons.forEach((b) => { const d = new Date(b.expireLe).toLocaleDateString("fr-FR"); const d2 = new Date(b.expireLe).toLocaleDateString("en-GB"); fr.push("🎟️ Bon d'achat de " + formatFcfa(b.valeur) + " : " + b.code + " (valable jusqu'au " + d + "), à présenter au prochain retrait."); en.push("🎟️ " + formatFcfa(b.valeur) + " voucher: " + b.code + " (valid until " + d2 + "), to show at your next pickup."); });
        ensEnvoyerClient(order, fr.join("\n"), en.join("\n"));
      }
    }
    saveState();
    return { order, de: r.de, vers: r.vers, credit };
  }
  function ensVerifierBon(code) { if (!state) return { erreur: "Marchand introuvable." }; return enseigne.verifierBon(ens(), code, maintenant()); }
  function ensUtiliserBon(code, ctx) { if (!state) return { erreur: "Marchand introuvable." }; const r = enseigne.utiliserBon(ens(), code, ctx, maintenant()); if (!r.erreur) saveState(); return r; }
  function ensListeBons(limite) {
    if (!state) return [];
    return ens().bons.slice().sort((a, b) => new Date(b.creeLe) - new Date(a.creeLe)).slice(0, limite || 100)
      .filter((b) => b.tel !== "SIMULATEUR")
      .map((b) => ({ code: b.code, telephone: b.tel, valeur: b.valeur, creeLe: b.creeLe, expireLe: b.expireLe, utilise: b.utilise, utiliseLe: b.utiliseLe, utilisePar: b.utilisePar, magasinId: b.magasinId || null }));
  }

  // ---------------- Etape 49 : recapitulatif avec telephone + correction a la confirmation ----------------
  // Extrait un telephone et/ou une adresse d'un message libre. Meme regex de telephone que l'etape
  // awaiting_delivery. Ignore les "mots de liaison" ("mon numero est", "adresse :"...) pour ne pas les
  // prendre pour une adresse. En retrait, l'adresse (boutique) n'est jamais modifiable.
  // Etape 52 : accepte les separateurs (espaces, points, tirets) entre les chiffres : "6 90 12 34 56",
  // "+237 6 77 88 99 11", "690-12-34-56". Le numero stocke est normalise (sans separateurs internes).
  const REGEX_TELEPHONE = /(?<![\d])(\+?237[\s.-]?)?[62](?:[\s.-]?\d){7,8}(?![\d])/;
  function normaliserTelephone(brut) {
    const t = String(brut || "").trim();
    return (t.startsWith("+") ? "+" : "") + t.replace(/[^\d]/g, "");
  }
  function extraireCoordonnees(texte, modeRetrait) {
    const res = { telephone: null, adresse: null };
    let reste = String(texte || "");
    const m = reste.match(REGEX_TELEPHONE);
    if (m) { res.telephone = normaliserTelephone(m[0]); reste = reste.replace(m[0], " "); }
    const k = reste.match(/^([\s\S]*\b(?:num[ée]ro|num|t[ée]l[ée]?phone|t[ée]l|phone|number|adresse|address)\b)[\s:,;.\-]*(?:(?:est|is|c['’]est|it['’]s)\b)?[\s:,;.\-]*([\s\S]*)$/i);
    if (k) reste = k[2];
    reste = reste.replace(/^[\s:,;.\-]+|[\s:,;.\-]+$/g, "").replace(/\s+/g, " ");
    if (!modeRetrait && reste.replace(/[,\-\s]/g, "").length > 3) res.adresse = reste.slice(0, 200);
    return res;
  }

  // ---------------- Etape 73 : « Ma commande » (espace client, comme sur un site e-commerce) ----------------
  // Commandes « en cours » du client : Nouvelle (attend son « oui » -> modifiable par lui), puis Confirmee / Commandee / Expediee
  // (VERROUILLEES : seul « Contacter un conseiller » reste possible). Livree et Annulee n'y figurent plus.
  const STATUTS_COMMANDE_EN_COURS = ["Nouvelle", "Confirmée", "Commandée", "Expédiée"];
  const DUREE_COMMANDE_EN_COURS_MS = 60 * 24 * 60 * 60 * 1000;

  function commandesEnCoursDuClient(tel) {
    if (!state || !tel) return [];
    const maintenant = Date.now();
    return state.orders.filter((o) => {
      if (o.fromWhatsapp !== tel) return false;
      if (o.source === "simulateur" && tel !== PHONE_SIMULATEUR) return false;
      if (STATUTS_COMMANDE_EN_COURS.indexOf(o.statut) === -1) return false;
      return !(maintenant - new Date(o.dateISO).getTime() > DUREE_COMMANDE_EN_COURS_MS);
    }).sort((a, b) => new Date(b.dateISO).getTime() - new Date(a.dateISO).getTime()).slice(0, 5);
  }
  function nbCommandesEnCours(tel) { return commandesEnCoursDuClient(tel).length; }

  // Reference de la commande que le panier est en train de modifier (null si aucune, ou si elle n'est plus modifiable).
  function refEditionEnCours(session) {
    if (!session || !session.editOrderId || !state) return null;
    const o = state.orders.filter((x) => x.id === session.editOrderId)[0];
    return o ? orderRef(o) : null;
  }

  function signatureItems(items) {
    return (items || []).map((it) => [it.productId, it.couleur || "", it.taille || "", it.quantite].join("|")).sort().join(";");
  }
  // true si le panier est exactement les articles d'une des commandes donnees (reste du panier d'une commande deja passee).
  function panierEgalCommande(cart, commandes) {
    if (!cart || !cart.length) return false;
    const sig = signatureItems(cart);
    return commandes.some((o) => signatureItems(o.items) === sig);
  }

  function statutClair(session, statut) {
    if (statut === "Nouvelle") return sh.t(session, "en attente de votre confirmation", "awaiting your confirmation");
    if (statut === "Confirmée") return sh.t(session, "confirmée", "confirmed");
    if (statut === "Commandée") return sh.t(session, "en préparation", "being prepared");
    if (statut === "Expédiée") return sh.t(session, "expédiée", "shipped");
    return statut;
  }

  // Etape 85 : pour une commande de RETRAIT en magasin (volet enseigne), l'etat de preparation est montre au client (confirmee,
  // en preparation, prete au retrait) ; les autres commandes gardent leur statut d'origine.
  function etatCommandeClair(session, o) {
    if (o.magasinId && o.statut === "Confirmée") {
      if (o.prepa === "en_preparation") return sh.t(session, "en préparation", "being prepared");
      if (o.prepa === "prete") return sh.t(session, "prête, vous pouvez la retirer", "ready, you can collect it");
      return sh.t(session, "confirmée, en attente de préparation", "confirmed, waiting to be prepared");
    }
    return statutClair(session, o.statut);
  }

  function detailCommande(session, o) {
    const retrait = o.modeLivraison === "retrait";
    return "• " + orderRef(o) + " — " + etatCommandeClair(session, o) + "\n" + describeItems(o.items) + "\n" +
      sh.t(session, "Total : ", "Total: ") + formatFcfa(o.prix) + "\n" +
      sh.t(session, retrait ? "Retrait : " : "Livraison : ", retrait ? "Pickup: " : "Delivery: ") + (o.adresse || "—");
  }

  function listeArticlesMessage() { return state.catalog.map((p) => p.nom).join(", "); }

  function retourCatalogue(session, debutFr, debutEn) {
    session.stage = "idle";
    session.pretPourChoix = true;
    return sh.t(session,
      debutFr + " Quel article vous intéresse ? Nous avons : " + listeArticlesMessage() + ".",
      debutEn + " Which item are you interested in? We have: " + listeArticlesMessage() + ".");
  }

  const MSG_COMMANDE_VERROUILLEE_FR = "Une commande déjà confirmée ne peut plus être modifiée ici : pour toute demande, contactez un conseiller.";
  const MSG_COMMANDE_VERROUILLEE_EN = "An order that is already confirmed can no longer be changed here: please contact an advisor for any request.";

  function textesActionsCommande(session) {
    return sh.t(session,
      "Vous pouvez la confirmer, modifier ses articles, modifier votre numéro ou votre adresse, ou l'annuler.",
      "You can confirm it, change its items, change your phone number or address, or cancel it.");
  }

  // Vue « Ma commande » : toutes les commandes en cours, puis les actions possibles (uniquement sur les commandes « Nouvelle »).
  function afficherMesCommandes(session) {
    const commandes = commandesEnCoursDuClient(session.fromPhone);
    if (!commandes.length) {
      return retourCatalogue(session, "Vous n'avez aucune commande en cours pour le moment.", "You have no order in progress right now.");
    }
    const nouvelles = commandes.filter((o) => o.statut === "Nouvelle");
    const verrouillees = commandes.length - nouvelles.length;
    const entete = commandes.length > 1 ? sh.t(session, "Vos commandes en cours :", "Your orders in progress:") : sh.t(session, "Votre commande en cours :", "Your order in progress:");
    const corps = entete + "\n" + commandes.map((o) => detailCommande(session, o)).join("\n\n");
    const noteVerrou = verrouillees ? "\n\n" + sh.t(session, MSG_COMMANDE_VERROUILLEE_FR, MSG_COMMANDE_VERROUILLEE_EN) : "";
    if (nouvelles.length === 1) {
      session.stage = "managing_order";
      session.pendingOrderId = nouvelles[0].id;
      session.modeLivraison = nouvelles[0].modeLivraison || session.modeLivraison;
      return corps + "\n\n" + sh.t(session, "La commande " + orderRef(nouvelles[0]) + " attend votre confirmation. ", "Order " + orderRef(nouvelles[0]) + " is awaiting your confirmation. ") + textesActionsCommande(session) + noteVerrou;
    }
    session.stage = "viewing_orders";
    if (nouvelles.length > 1) {
      return corps + "\n\n" + sh.t(session,
        "Plusieurs commandes attendent votre confirmation. Indiquez le numéro de celle à gérer (exemple : " + orderRef(nouvelles[0]) + ").",
        "Several orders are awaiting your confirmation. Tell me the number of the one to manage (e.g. " + orderRef(nouvelles[0]) + ").") + noteVerrou;
    }
    return corps + "\n\n" + sh.t(session, MSG_COMMANDE_VERROUILLEE_FR, MSG_COMMANDE_VERROUILLEE_EN);
  }

  // Le client modifie les articles d'une commande « Nouvelle » : son panier devient la copie de la commande.
  function demarrerModificationArticles(session, order) {
    const commandes = commandesEnCoursDuClient(session.fromPhone);
    if (session.cart.length && !panierEgalCommande(session.cart, commandes)) {
      return sh.t(session,
        "Vous avez déjà un panier en cours (" + session.cart.length + " article(s)). Terminez-le ou videz-le d'abord (tapez « panier »), puis revenez modifier votre commande.",
        "You already have a cart in progress (" + session.cart.length + " item(s)). Please finish or empty it first (type \"cart\"), then come back to edit your order.");
    }
    session.cart = order.items.map((it) => ({
      productId: it.productId, produit: it.produit, couleur: it.couleur, taille: it.taille,
      quantite: it.quantite, prixUnitaire: it.prixUnitaire
    }));
    if (order.grossiste && order.grossiste.id && !session.gros) session.gros = { id: order.grossiste.id, nom: order.grossiste.nom, methode: order.grossiste.methode };
    session.editOrderId = order.id;
    session.pendingOrderId = null;
    session.stage = "viewing_cart";
    return afficherPanierTexte(session, session.cart);
  }

  function terminerModificationArticles(session) {
    const o = state.orders.filter((x) => x.id === session.editOrderId)[0];
    if (!o || o.statut !== "Nouvelle") {
      const ref = o ? orderRef(o) : "";
      session.editOrderId = null;
      session.cart = [];
      session.stage = "idle";
      return sh.t(session,
        "La commande " + ref + " a été confirmée entre-temps : elle ne peut plus être modifiée ici. Pour toute demande, contactez un conseiller.",
        "Order " + ref + " has been confirmed in the meantime: it can no longer be changed here. Please contact an advisor for any request.");
    }
    retarifer(session);
    o.items = session.cart.map((it) => ({
      productId: it.productId, produit: it.produit, couleur: it.couleur, taille: it.taille,
      quantite: it.quantite, prixUnitaire: it.prixUnitaire, prix: it.prixUnitaire * it.quantite
    }));
    o.prix = itemsTotal(o.items);
    o.modifieeParClientLe = new Date().toISOString();
    saveState();
    session.editOrderId = null;
    session.cart = [];
    session.pendingOrderId = o.id;
    session.telephone = o.telephone;
    session.adresse = o.adresse;
    session.modeLivraison = o.modeLivraison || "livraison";
    session.stage = "awaiting_order_confirmation";
    return recapitulatifCommande(session, o, "Votre commande a bien été modifiée. Voici le récapitulatif", "Your order has been updated. Here's the summary");
  }

  // ---------------- Etape 73 : « A relancer » (tableau de bord marchand) ----------------
  // Deux sortes de clients a relancer : un PANIER abandonne (articles ajoutes, plus de message depuis le delai) et une commande restee
  // « Nouvelle » (le client n'a jamais repondu « oui »). Le marchand relance depuis son propre WhatsApp (lien wa.me) : rien n'est envoye
  // par le bot, aucun cout Meta. Le delai est regle par le marchand (Parametre `delaiRelanceHeures`, 24 h par defaut).
  const DELAIS_RELANCE_HEURES = [2, 6, 12, 24, 48, 72];
  const DELAI_RELANCE_DEFAUT_HEURES = 24;
  const RELANCE_DUREE_MAX_MS = 30 * 24 * 60 * 60 * 1000;
  function delaiRelanceHeures() {
    const h = state && state.settings ? Number(state.settings.delaiRelanceHeures) : NaN;
    return DELAIS_RELANCE_HEURES.indexOf(h) !== -1 ? h : DELAI_RELANCE_DEFAUT_HEURES;
  }
  function definirDelaiRelanceHeures(h) {
    const v = Number(h);
    if (!state || DELAIS_RELANCE_HEURES.indexOf(v) === -1) return false;
    state.settings.delaiRelanceHeures = v;
    saveState();
    return true;
  }
  function aRelancer() {
    const delaiH = delaiRelanceHeures();
    const delaiMs = delaiH * 60 * 60 * 1000;
    const maintenant = Date.now();
    const out = { delaiHeures: delaiH, delaisPossibles: DELAIS_RELANCE_HEURES.slice(), paniers: [], commandes: [] };
    if (!state) return out;
    const relances = state.relancesPaniers || {};
    Object.keys(sessions).forEach((tel) => {
      if (tel === PHONE_SIMULATEUR) return;
      const s = sessions[tel];
      if (!s || !s.cart || !s.cart.length || s.editOrderId) return;
      const activite = persistance.activiteDe(tel);
      if (!activite) return;
      const age = maintenant - activite;
      if (age < delaiMs || age > RELANCE_DUREE_MAX_MS) return;
      if (relances[tel] && new Date(relances[tel]).getTime() >= activite) return; // deja relance depuis son dernier message
      // Le reste d'un panier deja transforme en commande n'est pas un panier abandonne : la commande, elle, apparait plus bas.
      if (panierEgalCommande(s.cart, state.orders.filter((o) => o.fromWhatsapp === tel && o.statut !== "Annulée"))) return;
      out.paniers.push({
        type: "panier", cle: tel, telephone: tel, langue: sh.langueSession(s),
        articles: s.cart.map((it) => ({ produit: it.produit, quantite: it.quantite })),
        nbArticles: s.cart.length, total: itemsTotal(s.cart), derniereActiviteISO: new Date(activite).toISOString()
      });
    });
    state.orders.forEach((o) => {
      if (o.statut !== "Nouvelle" || o.source === "simulateur" || !o.fromWhatsapp || o.relanceLe) return;
      const age = maintenant - new Date(o.dateISO).getTime();
      if (age < delaiMs || age > RELANCE_DUREE_MAX_MS) return;
      out.commandes.push({
        type: "commande", cle: String(o.id), id: o.id, ref: orderRef(o), telephone: o.fromWhatsapp, telephoneContact: o.telephone || null,
        langue: o.langue === "en" ? "en" : "fr", articles: (o.items || []).map((it) => ({ produit: it.produit, quantite: it.quantite })),
        total: o.prix, dateISO: o.dateISO
      });
    });
    out.paniers.sort((a, b) => String(a.derniereActiviteISO).localeCompare(String(b.derniereActiviteISO)));
    out.commandes.sort((a, b) => String(a.dateISO).localeCompare(String(b.dateISO)));
    return out;
  }
  // Le marchand vient de relancer ce client : l'entree disparait de la liste (le panier reapparaitrait si le client revenait puis repartait).
  function marquerRelance(type, cle, parQui) {
    if (!state) return false;
    if (type === "commande") {
      const o = state.orders.filter((x) => String(x.id) === String(cle))[0];
      if (!o || o.statut !== "Nouvelle") return false;
      o.relanceLe = new Date().toISOString(); o.relancePar = parQui || null;
      saveState();
      return true;
    }
    if (type === "panier") {
      if (!sessions[cle] || !(sessions[cle].cart || []).length) return false;
      if (!state.relancesPaniers) state.relancesPaniers = {};
      state.relancesPaniers[cle] = new Date().toISOString();
      saveState();
      return true;
    }
    return false;
  }

  function recapitulatifCommande(session, order, introFr, introEn) {
    const libelle = sh.t(session, session.modeLivraison === "retrait" ? "Retrait" : "Livraison", session.modeLivraison === "retrait" ? "Pickup" : "Delivery");
    return sh.t(session,
      introFr + " (" + orderRef(order) + ") :\n" + describeItems(order.items) + "\nTotal : " + formatFcfa(order.prix) + "\nTél : " + (order.telephone || "—") + "\n" + libelle + " : " + (order.adresse || "—") + (order.cuisine ? "\nPour : " + serviceDeCommande(order, "fr") : "") + "\n\nConfirmez-vous cette commande ? (oui / non / modifier)",
      introEn + " (" + orderRef(order) + "):\n" + describeItems(order.items) + "\nTotal: " + formatFcfa(order.prix) + "\nPhone: " + (order.telephone || "—") + "\n" + libelle + ": " + (order.adresse || "—") + (order.cuisine ? "\nFor: " + serviceDeCommande(order, "en") : "") + "\n\nDo you confirm this order? (yes / no / edit)"
    );
  }

  function questionCorrectionCommande(session, order) {
    const retrait = session.modeLivraison === "retrait";
    return sh.t(session,
      "Pas de souci, corrigeons cela. Envoyez-moi directement votre bon numéro de téléphone" + (retrait ? "" : " et/ou votre bonne adresse de livraison") + " (exemple : 6xxxxxxxx" + (retrait ? "" : ", puis votre adresse") + "). Si vous préférez ne pas confirmer maintenant, répondez « annuler » : la commande " + orderRef(order) + " restera enregistrée et notre équipe reviendra vers vous. Pour changer vos articles ou leurs quantités, écrivez « articles ».",
      "No problem, let's fix that. Just send me your correct phone number" + (retrait ? "" : " and/or your correct delivery address") + " (e.g. 6xxxxxxxx" + (retrait ? "" : ", then your address") + "). If you'd rather not confirm now, reply \"cancel\": order " + orderRef(order) + " will stay on file and our team will get back to you. To change your items or quantities, write \"items\"."
    );
  }

  function processMessage(session, text) {
    const trace = { message: text, entites: {}, verification: null, action: null, photo: null };
    // Reinitialise a chaque tour - seuls les 4 points de retour "quel article vous interesse ?" plus bas
    // le repassent a true juste avant de renvoyer leur texte (voir freshSession() ci-dessus).
    session.pretPourChoix = false;
    session.menuEns = null; // Etape 84 : menu du volet enseigne, reconstruit a chaque tour
    // Idem pour pendingChoice - reinitialise a chaque tour, repositionne uniquement aux 3 points de retour
    // "quelle couleur / quelle taille / rupture, laquelle de ces variantes" plus bas.
    session.pendingChoice = null;

    // Reponse a "Souhaitez-vous que notre equipe vous previenne des le reassort ?" (voir plus bas, rupture
    // sur tous les modeles). oui -> le client est inscrit sur la liste d'attente de l'article ; non -> retour
    // au catalogue ; toute autre chose (autre article nomme, "panier"...) est traitee normalement, sans
    // jamais rester coince sur cette question.
    if (session.stage === "awaiting_reassort") {
      const produitAttenteId = session.reassortProduitId;
      session.stage = "idle";
      session.reassortProduitId = null;
      const produitAttente = state.catalog.filter((p) => p.id === produitAttenteId)[0];
      const autreArticleNomme = matchProduct(text);
      const nommeUnAutre = !!autreArticleNomme && autreArticleNomme !== produitAttenteId;
      // La selection en cours (l'article en rupture) est abandonnee dans tous les cas : sinon le tour
      // suivant retomberait sur lui et re-afficherait le message de rupture.
      session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
      if (!nommeUnAutre && (parseAffirmative(text) || parseNegative(text))) {
        const veutEtrePrevenu = parseAffirmative(text) && !!produitAttente;
        if (veutEtrePrevenu) enregistrerAttenteReassort(session, produitAttente);
        trace.entites = { "Réponse client": text, "Article en rupture": produitAttente ? produitAttente.nom : "—" };
        trace.action = veutEtrePrevenu ? "Client inscrit sur la liste d'attente de réassort" : "Client ne souhaite pas être prévenu — retour au catalogue";
        logTrace(session, trace);
        session.pretPourChoix = true;
        const listeCat = state.catalog.map((p) => p.nom).join(", ");
        return veutEtrePrevenu
          ? sh.t(session,
              "C'est noté ✅ Notre équipe vous préviendra dès que " + produitAttente.nom + " sera de nouveau disponible. En attendant, quel autre article vous intéresse ? Nous avons : " + listeCat + ".",
              "Noted ✅ Our team will let you know as soon as " + produitAttente.nom + " is back in stock. In the meantime, which other item are you interested in? We have: " + listeCat + "."
            )
          : sh.t(session,
              "Pas de souci ! Quel article vous intéresse ? Nous avons : " + listeCat + ".",
              "No worries! Which item are you interested in? We have: " + listeCat + "."
            );
      }
      // sinon : on laisse le message continuer dans le traitement normal ci-dessous
    }

    // Etape 78 : vente en gros (reconnaissance du grossiste, question « etes-vous grossiste ? », code, tarifs de gros, « devenir grossiste »).
    if (grosActif()) {
      reconnaitreGrossiste(session);
      const reponseGros = traiterVenteGros(session, text, trace);
      if (reponseGros !== null) return reponseGros;
    }

    // Etape 84 : volet enseigne (choix du magasin, creneaux de retrait, favoris, derniere commande, points).
    if (ensOperationnel()) {
      const reponseEns = traiterEnseigne(session, text, trace);
      if (reponseEns !== null) return reponseEns;
    }

    // Etape 73 : « Ma commande » (tape librement, ou ligne « Ma commande » des menus WhatsApp), reconnu a tout moment du parcours d'achat
    // - meme principe que « panier » juste apres. Les commandes « Nouvelle » sont modifiables par le client ; les autres sont verrouillees.
    if (["idle", "awaiting_quantity", "awaiting_more_items", "viewing_cart", "viewing_orders", "managing_order", "awaiting_order_confirmation"].indexOf(session.stage) !== -1 && sh.demandeVoirCommande(text)) {
      if (session.stage === "awaiting_quantity") { session.productId = null; session.couleur = null; session.taille = null; session.quantite = null; }
      trace.entites = { "Réponse client": text };
      trace.action = "Client consulte ses commandes en cours (Ma commande)";
      const reponseCmd = afficherMesCommandes(session);
      logTrace(session, trace);
      return reponseCmd;
    }

    // Choix de la commande a gerer (plusieurs commandes « Nouvelle »), ou simple consultation si toutes sont verrouillees.
    if (session.stage === "viewing_orders") {
      trace.entites = { "Réponse client": text };
      const commandes = commandesEnCoursDuClient(session.fromPhone);
      const cite = sh.refCommandeCitee(text);
      const choisie = cite !== null ? commandes.filter((o) => o.id === cite)[0] : null;
      if (choisie) {
        if (choisie.statut === "Nouvelle") {
          session.stage = "managing_order";
          session.pendingOrderId = choisie.id;
          session.modeLivraison = choisie.modeLivraison || session.modeLivraison;
          trace.action = "Client choisit de gérer la commande " + orderRef(choisie);
          logTrace(session, trace);
          return detailCommande(session, choisie) + "\n\n" + textesActionsCommande(session);
        }
        trace.action = "Commande " + orderRef(choisie) + " déjà confirmée — verrouillée";
        logTrace(session, trace);
        return sh.t(session, MSG_COMMANDE_VERROUILLEE_FR, MSG_COMMANDE_VERROUILLEE_EN);
      }
      if (/catalogue|continu|achat|boutique|shop|browse|retour|back/i.test(text) || matchProduct(text)) {
        const produit = matchProduct(text);
        session.stage = "idle";
        trace.action = produit ? "Client nomme un article depuis Ma commande — traitement immédiat" : "Client quitte Ma commande — retour au catalogue";
        logTrace(session, trace);
        if (produit) return processMessage(session, text);
        return retourCatalogue(session, "Très bien.", "Sure.");
      }
      trace.action = "Réponse non comprise dans Ma commande — rappel des options";
      logTrace(session, trace);
      const nouvelles = commandes.filter((o) => o.statut === "Nouvelle");
      return nouvelles.length
        ? sh.t(session, "Indiquez le numéro de la commande à gérer (exemple : " + orderRef(nouvelles[0]) + "), ou contactez un conseiller.", "Tell me the number of the order to manage (e.g. " + orderRef(nouvelles[0]) + "), or contact an advisor.")
        : sh.t(session, MSG_COMMANDE_VERROUILLEE_FR, MSG_COMMANDE_VERROUILLEE_EN);
    }

    // Une commande « Nouvelle » ouverte depuis Ma commande : confirmer, modifier articles, modifier coordonnees, annuler.
    if (session.stage === "managing_order" || session.stage === "awaiting_order_cancel_confirm") {
      trace.entites = { "Réponse client": text };
      const o = state.orders.filter((x) => x.id === session.pendingOrderId)[0];
      if (!o || o.statut !== "Nouvelle") {
        session.pendingOrderId = null;
        trace.action = "Commande plus modifiable (confirmée ou annulée entre-temps)";
        logTrace(session, trace);
        session.stage = "idle";
        return sh.t(session, "Cette commande n'est plus en attente. " + MSG_COMMANDE_VERROUILLEE_FR, "This order is no longer pending. " + MSG_COMMANDE_VERROUILLEE_EN);
      }
      const tn = String(text || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
      const commandesClient = commandesEnCoursDuClient(session.fromPhone);

      if (session.stage === "awaiting_order_cancel_confirm") {
        if (parseAffirmative(text)) {
          applyStatusChange(o, "Annulée", "Annulée par le client");
          if (panierEgalCommande(session.cart, [o])) session.cart = [];
          session.pendingOrderId = null;
          trace.action = "Client annule sa commande " + orderRef(o) + " (statut Nouvelle -> Annulée)";
          logTrace(session, trace);
          return retourCatalogue(session, "C'est fait, votre commande " + orderRef(o) + " est annulée.", "Done, your order " + orderRef(o) + " is cancelled.");
        }
        session.stage = "managing_order";
        trace.action = "Client garde sa commande " + orderRef(o);
        logTrace(session, trace);
        return sh.t(session, "Très bien, la commande " + orderRef(o) + " est conservée. ", "Sure, order " + orderRef(o) + " is kept. ") + textesActionsCommande(session);
      }

      if (/annul|cancel/.test(tn)) {
        session.stage = "awaiting_order_cancel_confirm";
        trace.action = "Client demande l'annulation de " + orderRef(o) + " — confirmation demandée";
        logTrace(session, trace);
        return sh.t(session, "Voulez-vous vraiment annuler la commande " + orderRef(o) + " ? (oui / non)", "Do you really want to cancel order " + orderRef(o) + "? (yes / no)");
      }
      if (/article|produit|quantite|ajout|retir|supprim|\bitems?\b|products?|\badd\b|remove/.test(tn)) {
        const rep = demarrerModificationArticles(session, o);
        trace.action = session.editOrderId ? "Client modifie les articles de " + orderRef(o) : "Modification des articles refusée (panier en cours)";
        logTrace(session, trace);
        return rep;
      }
      if (/coordonn|numero|telephone|\btel\b|adresse|address|phone|details/.test(tn)) {
        session.stage = "awaiting_order_correction";
        session.modeLivraison = o.modeLivraison || session.modeLivraison;
        trace.action = "Client modifie ses coordonnées (commande " + orderRef(o) + ")";
        logTrace(session, trace);
        return questionCorrectionCommande(session, o);
      }
      if (parseAffirmative(text) || /confirm|valid/.test(tn)) {
        const panierAGarder = panierEgalCommande(session.cart, commandesClient.filter((x) => x.id === o.id)) ? [] : session.cart.slice();
        session.stage = "awaiting_order_confirmation";
        const rep = processMessage(session, "oui");
        if (panierAGarder.length) session.cart = panierAGarder;
        return rep;
      }
      if (matchProduct(text)) {
        session.stage = "idle";
        trace.action = "Client nomme un article depuis Ma commande — traitement immédiat";
        logTrace(session, trace);
        return processMessage(session, text);
      }
      trace.action = "Réponse non comprise dans Ma commande — rappel des options";
      logTrace(session, trace);
      return sh.t(session, "Pour la commande " + orderRef(o) + " : ", "For order " + orderRef(o) + ": ") + textesActionsCommande(session);
    }

    // "panier" (tape librement ou bouton "Mon panier", voir sh.demandeVoirPanier) est reconnu a n'importe
    // quel moment du parcours d'achat - passe devant toute la logique specifique a l'etape en cours, sur
    // le meme principe que la demande d'un humain plus bas dans handleMessage().
    if (["idle", "awaiting_quantity", "awaiting_more_items", "viewing_cart"].indexOf(session.stage) !== -1 && sh.demandeVoirPanier(text)) {
      if (session.stage === "awaiting_quantity") {
        // La selection en cours (article/couleur/taille) n'a pas encore ete ajoutee au panier - rien a y
        // perdre, on l'abandonne simplement comme si le client avait dit "autre chose".
        session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
      }
      trace.entites = { "Réponse client": text };
      trace.action = "Client consulte son panier";
      const reponsePanier = afficherPanier(session);
      logTrace(session, trace);
      return reponsePanier;
    }

    if (session.stage === "awaiting_quantity") {
      const otherProduct = matchProduct(text);
      if (otherProduct && otherProduct !== session.productId) {
        session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
        session.stage = "idle";
        trace.action = "Client change d'article pendant la demande de quantité — nouvelle sélection prise en compte";
        logTrace(session, trace);
        return processMessage(session, text);
      }
      const product0 = state.catalog.filter((p) => p.id === session.productId)[0];
      const variant0 = product0 ? product0.variantes.filter((v) => v.couleur === session.couleur && v.taille === session.taille)[0] : null;
      const virt0 = variant0 ? virtualStockBot(product0.id, variant0, session) : 0;
      const qty = parseQuantity(text);
      trace.entites = { "Quantité demandée": qty != null ? qty : "—", "Stock virtuel disponible": virt0 };
      if (qty == null || qty < 1) {
        if (parseNegative(text) || parseWantsSomethingElse(text)) {
          session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
          session.stage = "idle";
          trace.action = "Client abandonne cet article pendant la demande de quantité — sélection effacée";
          logTrace(session, trace);
          session.pretPourChoix = true;
          const liste = state.catalog.map((p) => p.nom).join(", ");
          return sh.t(session,
            "Pas de souci, on laisse cet article de côté. Quel article vous intéresse ? Nous avons : " + liste + ".",
            "No worries, we'll set that item aside. Which item are you interested in? We have: " + liste + "."
          );
        }
        trace.action = "Quantité non comprise — nouvelle demande";
        logTrace(session, trace);
        return sh.t(session, "Merci d'indiquer un nombre de pièces (ex : 1, 2, 3…).", "Please tell me a quantity (e.g. 1, 2, 3…).");
      }
      if (qty > virt0) {
        trace.action = "Quantité demandée supérieure au stock virtuel disponible";
        logTrace(session, trace);
        return sh.t(session,
          "Il ne me reste que " + virt0 + " pièce(s) disponible(s) pour " + joindreVariante(" ", product0.nom, variant0.couleur, variant0.taille) + ". Combien en voulez-vous (max " + virt0 + ") ?",
          "I only have " + virt0 + " piece(s) left for " + joindreVariante(" ", product0.nom, variant0.couleur, variant0.taille) + ". How many would you like (max " + virt0 + ")?"
        );
      }
      session.cart.push({ productId: product0.id, produit: product0.nom, couleur: variant0.couleur, taille: variant0.taille, quantite: qty, prixUnitaire: variant0.prix });
      reconnaitreGrossiste(session);
      retarifer(session);
      const ajoute = session.cart[session.cart.length - 1];
      const noteAjout = noteGrosPanier(session);
      session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
      session.stage = "awaiting_more_items";
      trace.action = "Article ajouté au panier — proposition d'ajouter un autre article";
      logTrace(session, trace);
      return ouverture(session, OUVERTURES_AJOUT, OUVERTURES_AJOUT_EN) + sh.t(session,
        " Ajouté au panier ✅ " + qty + " × " + joindreVariante(" ", product0.nom, variant0.couleur, variant0.taille) + " — " + formatFcfa(ajoute.prixUnitaire * qty) + (ajoute.gros ? " (prix de gros)" : "") + "." + noteAjout + "\nSouhaitez-vous ajouter un autre article, voir votre panier, ou terminer votre commande ?",
        " Added to cart ✅ " + qty + " × " + joindreVariante(" ", product0.nom, variant0.couleur, variant0.taille) + " — " + formatFcfa(ajoute.prixUnitaire * qty) + (ajoute.gros ? " (wholesale price)" : "") + "." + noteAjout + "\nWould you like to add another item, view your cart, or complete your order?"
      );
    }

    if (session.stage === "awaiting_more_items") {
      trace.entites = { "Réponse client": text };
      if (parseAffirmative(text)) {
        session.stage = "idle";
        trace.action = "Client souhaite ajouter un autre article au panier";
        logTrace(session, trace);
        session.pretPourChoix = true;
        return sh.t(session, "Très bien, quel autre article souhaitez-vous ?", "Great, what other item would you like?");
      }
      const directProduct = !parseNegative(text) ? matchProduct(text) : null;
      if (directProduct) {
        session.stage = "idle";
        trace.action = "Client a nommé directement un nouvel article plutôt que de répondre oui/non — traitement immédiat";
        logTrace(session, trace);
        return processMessage(session, text);
      }
      trace.action = "Panier finalisé (" + session.cart.length + " article(s)) — " + (retraitConfigure() ? "choix livraison/retrait demandé" : "infos de livraison demandées");
      const reponseFinalisation = finaliserPanier(session);
      logTrace(session, trace);
      return reponseFinalisation;
    }

    // Vue panier (voir afficherPanier ci-dessus) : retrait d'un article par sa position, reprise des
    // achats, ou validation - en plus de la liste WhatsApp cliquable construite par server.js
    // (essayerEnvoyerMenuInteractif) a partir de session.cart via getEtatSession.
    if (session.stage === "viewing_cart") {
      trace.entites = { "Réponse client": text };
      const t = text.toLowerCase().trim();

      // Etape 73 : « annuler » pendant la modification d'une commande = on garde la commande telle quelle.
      if (session.editOrderId && /^(annul|cancel|garder|garde|laisse|keep)/.test(t)) {
        const refEdit = refEditionEnCours(session) || "";
        session.editOrderId = null;
        session.cart = [];
        trace.action = "Modification de la commande " + refEdit + " abandonnée — commande inchangée";
        logTrace(session, trace);
        return retourCatalogue(session, "D'accord, la commande " + refEdit + " reste telle quelle.", "Okay, order " + refEdit + " stays as it was.");
      }

      const posMatch = t.match(/^([1-9][0-9]?)$/);
      if (posMatch) {
        const idx = parseInt(posMatch[1], 10) - 1;
        if (idx >= 0 && idx < session.cart.length) {
          const retire = session.cart.splice(idx, 1)[0];
          trace.action = "Article retiré du panier : " + retire.produit + " " + joindreVariante(" ", retire.couleur, retire.taille);
          logTrace(session, trace);
          if (!session.cart.length) {
            session.stage = "idle";
            session.pretPourChoix = true;
            const refVidee = refEditionEnCours(session);
            session.editOrderId = null; // Etape 73 : panier vide = plus de modification en cours (la commande d'origine reste inchangee)
            const liste = state.catalog.map((p) => p.nom).join(", ");
            if (refVidee) return sh.t(session,
              "Article retiré ✅ Votre panier est maintenant vide ; la commande " + refVidee + " reste inchangée. Quel article vous intéresse ? Nous avons : " + liste + ".",
              "Item removed ✅ Your cart is now empty; order " + refVidee + " stays unchanged. Which item are you interested in? We have: " + liste + ".");
            return sh.t(session,
              "Article retiré ✅ Votre panier est maintenant vide. Quel article vous intéresse ? Nous avons : " + liste + ".",
              "Item removed ✅ Your cart is now empty. Which item are you interested in? We have: " + liste + "."
            );
          }
          return sh.t(session, "Article retiré ✅\n\n", "Item removed ✅\n\n") + afficherPanierTexte(session, session.cart);
        }
        trace.action = "Numéro d'article invalide pour le retrait du panier";
        logTrace(session, trace);
        return sh.t(session, "Je n'ai pas trouvé cet article dans votre panier. ", "I couldn't find that item in your cart. ") + afficherPanierTexte(session, session.cart);
      }

      if (/continu|catalogue|achats?|autre\s+article|encore|more/.test(t)) {
        session.stage = "idle";
        trace.action = "Client reprend ses achats depuis la vue panier";
        logTrace(session, trace);
        session.pretPourChoix = true;
        return sh.t(session, "Très bien, quel autre article souhaitez-vous ?", "Great, what other item would you like?");
      }

      if (/termin|valid|c['’]est\s*tout|fini|done|finish|checkout|that.?s all/.test(t)) {
        trace.action = "Panier validé depuis la vue panier (" + session.cart.length + " article(s))";
        const reponseFinalisation = finaliserPanier(session);
        logTrace(session, trace);
        return reponseFinalisation;
      }

      const directProduct = matchProduct(text);
      if (directProduct) {
        session.stage = "idle";
        trace.action = "Client nomme directement un article depuis la vue panier — traitement immédiat";
        logTrace(session, trace);
        return processMessage(session, text);
      }

      trace.action = "Réponse non comprise dans la vue panier — rappel des options";
      logTrace(session, trace);
      return sh.t(session, "Je n'ai pas compris. ", "I didn't quite understand. ") + afficherPanierTexte(session, session.cart);
    }

    if (session.stage === "awaiting_jour_cuisine" || session.stage === "awaiting_heure_cuisine") return cuisineRepondre(session, text, trace); // Etape 104

    if (session.stage === "awaiting_mode_livraison") {
      trace.entites = { "Réponse client": text };
      const t = text.toLowerCase();
      const veutRetrait = /retrait|boutique|magasin|chercher|passer\s+prendre|sur\s*place|pickup|pick up|in.?store/.test(t);
      const veutLivraison = /livraison|domicile|livrer|envoie[rz]?[- ]moi|livre[sz]?[- ]moi|delivery|deliver|ship/.test(t);

      if (veutRetrait && !veutLivraison) {
        session.modeLivraison = "retrait";
        session.adresse = "Retrait en boutique — " + infosRetrait();
        session.stage = "awaiting_delivery"; // reutilise la meme etape/logique de collecte (adresse deja pre-remplie, seul le telephone manque)
        trace.action = "Client choisit le retrait en boutique — adresse pré-remplie, téléphone encore demandé";
        logTrace(session, trace);
        return sh.t(session,
          "Parfait, vous pourrez récupérer votre commande à " + infosRetrait() + ". Merci de m'indiquer votre numéro de téléphone pour vous joindre (exemple : 6xxxxxxxx).",
          "Great, you can pick up your order at " + infosRetrait() + ". Please share your phone number so we can reach you (e.g. 6xxxxxxxx)."
        );
      }
      if (veutLivraison && !veutRetrait) {
        session.modeLivraison = "livraison";
        session.stage = "awaiting_delivery";
        trace.action = "Client choisit la livraison à domicile — infos de livraison demandées";
        logTrace(session, trace);
        return sh.t(session,
          "Très bien, merci de m'indiquer votre numéro de téléphone (exemple : 6xxxxxxxx) et votre adresse de livraison.",
          "Great, please share your phone number (e.g. 6xxxxxxxx) and delivery address."
        );
      }
      trace.action = "Choix livraison/retrait ambigu — nouvelle demande de précision";
      logTrace(session, trace);
      session.pendingChoice = { type: "mode_livraison", options: ["Livraison", "Retrait en boutique"] };
      return sh.t(session,
        "Je n'ai pas bien compris : souhaitez-vous une livraison à domicile, ou un retrait en boutique ?",
        "I didn't quite catch that: would you like home delivery, or in-store pickup?"
      );
    }

    if (session.stage === "awaiting_delivery") {
      // "panier" tape pendant la collecte telephone/adresse (ex: le client veut revoir son panier avant
      // de finir de donner ses infos) - reconnu en priorite, sans quoi le texte serait avale comme un bout
      // d'adresse. On affiche le panier SANS changer d'etape (on reste en awaiting_delivery, rien de deja
      // saisi n'est perdu) puis on rappelle ce qu'il manque encore pour ne pas perdre le fil.
      if (sh.demandeVoirPanier(text)) {
        trace.entites = { "Réponse client": text };
        trace.action = "Client consulte son panier (pendant la collecte des infos de livraison)";
        const missing = [];
        if (!session.telephone) missing.push(sh.t(session, "numéro de téléphone (exemple : 6xxxxxxxx)", "phone number (e.g. 6xxxxxxxx)"));
        if (!session.adresse) missing.push(sh.t(session, "adresse de livraison", "delivery address"));
        const relance = missing.length
          ? sh.t(session, "\n\nIl me manque encore : " + missing.join(" et ") + ".", "\n\nI still need: " + missing.join(" and ") + ".")
          : "";
        const reponsePanier = (session.cart.length ? afficherPanierTexte(session, session.cart) : afficherPanier(session)) + relance;
        logTrace(session, trace);
        return reponsePanier;
      }
      const phoneMatch = text.match(REGEX_TELEPHONE);
      const additiveIntent = /\b(aussi|encore|ajout|en\s*plus|also|more|add)\b/i.test(text);
      if (!phoneMatch && !session.adresse && (text.trim().length <= 20 || additiveIntent)) {
        const directProduct = matchProduct(text);
        if (directProduct) {
          session.stage = "idle";
          trace.entites = { "Réponse client": text };
          trace.action = "Client tente d'ajouter un article pendant la collecte des infos de livraison — traitement immédiat";
          logTrace(session, trace);
          return processMessage(session, text);
        }
      }
      let remaining = text;
      if (phoneMatch) { session.telephone = normaliserTelephone(phoneMatch[0]); remaining = text.replace(phoneMatch[0], "").trim(); }
      // En retrait, l'adresse est deja pre-remplie avec celle de la boutique (voir awaiting_mode_livraison
      // ci-dessus) - on ne la laisse JAMAIS ecraser par du texte que le client tape en donnant son numero
      // (ex: "677123456 merci" -> le reste ne doit pas remplacer l'adresse de retrait).
      if (session.modeLivraison !== "retrait" && remaining && remaining.replace(/[,\-\s]/g, "").length > 3) {
        session.adresse = remaining.replace(/^[,\-\s]+/, "").slice(0, 200);
      }
      trace.entites = { "Téléphone": session.telephone || "—", "Adresse": session.adresse || "—" };
      if (session.telephone && session.adresse) {
        const now = Date.now();
        const pendingCount = state.orders.filter((o) => {
          if (o.fromWhatsapp !== session.fromPhone || o.statut !== "Nouvelle") return false;
          const age = now - new Date(o.dateISO).getTime();
          return age >= 0 && age < PENDING_ORDERS_WINDOW_MS;
        }).length;
        if (pendingCount >= MAX_PENDING_ORDERS_PER_PHONE) {
          trace.action = "Trop de commandes non confirmées en attente pour ce numéro (" + pendingCount + ") — nouvelle commande refusée";
          logTrace(session, trace);
          return sh.t(session,
            "Vous avez déjà " + pendingCount + " commande(s) en attente de confirmation. Merci de confirmer ou d'annuler l'une d'entre elles avant d'en passer une nouvelle — notre équipe reste disponible si besoin.",
            "You already have " + pendingCount + " order(s) awaiting confirmation. Please confirm or cancel one of them before placing a new one — our team remains available if needed."
          );
        }
        const verifEns = ensVerifierAvantCommande(session); // Etape 84 : le creneau choisi est-il toujours libre ?
        if (verifEns) { logTrace(session, trace); return verifEns; }
        const order = createOrderFromCart(session);
        session.pendingOrderId = order.id;
        session.stage = "awaiting_order_confirmation";
        trace.action = "Commande " + orderRef(order) + " créée (statut Nouvelle) — récapitulatif envoyé, confirmation demandée";
        logTrace(session, trace);
        return recapitulatifCommande(session, order, "Merci pour ces informations ! Voici le récapitulatif de votre commande", "Thanks for these details! Here's your order summary");
      }
      const missing = [];
      if (!session.telephone) missing.push(sh.t(session, "numéro de téléphone (exemple : 6xxxxxxxx)", "phone number (e.g. 6xxxxxxxx)"));
      if (!session.adresse) missing.push(sh.t(session, "adresse de livraison", "delivery address"));
      trace.action = "Information manquante demandée : " + missing.join(" et ");
      logTrace(session, trace);
      return sh.t(session,
        "Presque ! Il me manque encore : " + missing.join(" et ") + ".",
        "Almost there! I still need: " + missing.join(" and ") + "."
      );
    }

    if (session.stage === "awaiting_order_correction") {
      const pendingOrder = state.orders.filter((x) => x.id === session.pendingOrderId)[0];
      trace.entites = { "Réponse client": text };
      if (!pendingOrder) {
        const replyNo = sh.t(session, "Très bien, votre commande reste enregistrée.", "No problem, your order remains on file.") + " " + ouverture(session, REMERCIEMENTS_DECLIN, REMERCIEMENTS_DECLIN_EN);
        Object.assign(session, freshSession(session));
        logTrace(session, trace);
        return replyNo;
      }
      if (/^\s*(annul|cancel|laisse|laissez|non\b|no\b|stop|plus tard|later)/i.test(text)) {
        trace.action = "Client renonce à confirmer maintenant — commande " + orderRef(pendingOrder) + " reste en Nouvelle, à confirmer manuellement";
        const replyCancel = sh.t(session,
          "Très bien, votre commande reste enregistrée. Notre équipe reviendra vers vous pour la confirmer.",
          "No problem, your order remains on file. Our team will get back to you to confirm it."
        ) + " " + ouverture(session, REMERCIEMENTS_DECLIN, REMERCIEMENTS_DECLIN_EN);
        Object.assign(session, freshSession(session));
        logTrace(session, trace);
        return replyCancel;
      }
      const coord = extraireCoordonnees(text, pendingOrder.modeLivraison === "retrait");
      // Etape 81 : depuis « Modifier » au recapitulatif, le client peut aussi changer ses articles / quantites (meme parcours que « Ma commande »).
      if (!coord.telephone && !coord.adresse && /\b(articles?|produits?|quantit[ée]s?|ajout\w*|retir\w*|supprim\w*|items?|products?|quantit(?:y|ies)|add|remove)\b/i.test(text) && pendingOrder.statut === "Nouvelle") {
        const repArticles = demarrerModificationArticles(session, pendingOrder);
        trace.action = session.editOrderId ? "Client modifie les articles de " + orderRef(pendingOrder) + " depuis le récapitulatif" : "Modification des articles refusée (panier en cours)";
        logTrace(session, trace);
        return repArticles;
      }
      if (!coord.telephone && !coord.adresse) {
        trace.action = "Correction non comprise — nouvelle demande de saisie";
        logTrace(session, trace);
        return questionCorrectionCommande(session, pendingOrder);
      }
      if (coord.telephone) { pendingOrder.telephone = coord.telephone; session.telephone = coord.telephone; }
      if (coord.adresse) { pendingOrder.adresse = coord.adresse; session.adresse = coord.adresse; }
      pendingOrder.coordonneesCorrigeesLe = new Date().toISOString();
      saveState();
      session.stage = "awaiting_order_confirmation";
      trace.action = "Client corrige ses coordonnées — commande " + orderRef(pendingOrder) + " mise à jour, récapitulatif renvoyé";
      logTrace(session, trace);
      return recapitulatifCommande(session, pendingOrder, "C'est corrigé ! Voici le récapitulatif mis à jour de votre commande", "Done! Here's the updated summary of your order");
    }

    if (session.stage === "awaiting_order_confirmation") {
      const pendingOrder = state.orders.filter((x) => x.id === session.pendingOrderId)[0];
      trace.entites = { "Réponse client": text };

      // Etape 49 : le client peut corriger son telephone / son adresse AVANT de confirmer. Un numero (ou
      // "adresse : ...") dans le message met a jour la commande en attente et renvoie le recapitulatif ; le
      // mot "modifier/corriger/erreur..." ouvre l'etape de correction ; "non" propose aussi de corriger
      // avant de laisser la commande en attente.
      if (pendingOrder) {
        const retraitCorr = pendingOrder.modeLivraison === "retrait";
        const aMotAdresse = /\b(adresse|address)\b/i.test(text);
        const coord = extraireCoordonnees(text, retraitCorr);
        const correctionDirecte = !!coord.telephone || (aMotAdresse && !!coord.adresse);
        if (correctionDirecte) {
          if (coord.telephone) { pendingOrder.telephone = coord.telephone; session.telephone = coord.telephone; }
          if (coord.adresse && (aMotAdresse || coord.telephone)) { pendingOrder.adresse = coord.adresse; session.adresse = coord.adresse; }
          pendingOrder.coordonneesCorrigeesLe = new Date().toISOString();
          saveState();
          trace.action = "Client corrige ses coordonnées avant confirmation — commande " + orderRef(pendingOrder) + " mise à jour, récapitulatif renvoyé";
          logTrace(session, trace);
          return recapitulatifCommande(session, pendingOrder, "C'est corrigé ! Voici le récapitulatif mis à jour de votre commande", "Done! Here's the updated summary of your order");
        }
        if (/\b(modifi|corrig|chang|erreur|tromp|incorrect|mauvais|faux|wrong|mistake|correct|edit|fix|update)/i.test(text) && !parseAffirmative(text)) {
          session.stage = "awaiting_order_correction";
          trace.action = "Client souhaite corriger ses coordonnées — nouvelle saisie demandée";
          logTrace(session, trace);
          return questionCorrectionCommande(session, pendingOrder);
        }
        if (parseNegative(text)) {
          session.stage = "awaiting_order_correction";
          trace.action = "Client répond non — proposition de corriger téléphone/adresse avant de laisser la commande en attente";
          logTrace(session, trace);
          return questionCorrectionCommande(session, pendingOrder);
        }
      }

      if (pendingOrder && parseAffirmative(text) && ensOperationnel() && pendingOrder.magasinId) {
        // Etape 84 : le magasin a pu declarer un article indisponible entre-temps : le client en est informe AVANT de confirmer.
        const indispo = ensArticlesIndisponibles(pendingOrder);
        if (indispo.length) {
          session.stage = "awaiting_order_correction";
          trace.action = "Confirmation suspendue : article(s) devenu(s) indisponible(s) au magasin — " + indispo.join(", ");
          logTrace(session, trace);
          return sh.t(session,
            "⚠️ Avant de confirmer : " + indispo.join(", ") + " n'est plus disponible au magasin " + pendingOrder.magasinNom + ". Écrivez « articles » pour modifier votre commande " + orderRef(pendingOrder) + ", ou « annuler » pour la laisser en attente.",
            "⚠️ Before confirming: " + indispo.join(", ") + " is no longer available at " + pendingOrder.magasinNom + ". Write \"items\" to edit your order " + orderRef(pendingOrder) + ", or \"cancel\" to leave it pending.");
        }
      }

      if (pendingOrder && parseAffirmative(text)) {
        applyStatusChange(pendingOrder, "Confirmée");
        trace.action = "Client confirme — commande " + orderRef(pendingOrder) + " passée automatiquement en Confirmée";
        notifierMarchand("commande_confirmee", [
          orderRef(pendingOrder),
          describeItems(pendingOrder.items),
          formatFcfa(pendingOrder.prix),
          pendingOrder.telephone || session.fromPhone || "—",
          (pendingOrder.adresse || "—") + (pendingOrder.cuisine ? " | Pour : " + serviceDeCommande(pendingOrder, "fr") : "")
        ], pendingOrder.magasinId ? { numeros: ensNumerosAlerteMagasin(pendingOrder) } : undefined).catch((erreur) =>
          console.error("[" + merchantKey + "] Echec de la notification marchand (commande confirmée) :", erreur)
        );
        // Message de confirmation : celui redige par le marchand dans Parametres (dans la langue de la
        // session s'il a rempli le champ anglais, sinon repli sur un message par defaut DANS LA BONNE
        // LANGUE plutot que d'imposer le francais du marchand a un client qui a choisi English).
        const reply = sh.langueSession(session) === "en"
          ? (state.settings && state.settings.autoConfirmMessageEn) || DEFAULT_AUTO_CONFIRM_MESSAGE_EN
          : (state.settings && state.settings.autoConfirmMessage) || DEFAULT_AUTO_CONFIRM_MESSAGE;
        Object.assign(session, freshSession(session));
        // Etape 85 : rappel du suivi en libre-service (evite que le client ecrive « ou en est ma commande ? »).
        const rappelSuivi = sh.t(session,
          "\n\nSuivez votre commande à tout moment : écrivez « Ma commande ».",
          "\n\nTrack your order anytime: write \"My order\".");
        // Etape 104 : rappel du jour et de l'heure prevus (cuisine a la commande), dans la langue du client.
        const rappelService = pendingOrder.cuisine ? sh.t(session, "\n\nVotre commande est prévue : " + serviceDeCommande(pendingOrder, "fr") + ".", "\n\nYour order is scheduled for: " + serviceDeCommande(pendingOrder, "en") + ".") : "";
        const replyEns = (pendingOrder.magasinId ? ensApresConfirmation(pendingOrder, session, reply) : reply) + rappelService + rappelSuivi; // Etape 84 + 85 + 104
        logTrace(session, trace);
        return replyEns;
      }

      if (pendingOrder && parseNegative(text)) {
        trace.action = "Client décline la confirmation automatique — commande " + orderRef(pendingOrder) + " reste en Nouvelle, à confirmer manuellement";
        const reply = sh.t(session,
          "Très bien, votre commande reste enregistrée. Notre équipe reviendra vers vous pour la confirmer.",
          "No problem, your order remains on file. Our team will get back to you to confirm it."
        ) + " " + ouverture(session, REMERCIEMENTS_DECLIN, REMERCIEMENTS_DECLIN_EN);
        Object.assign(session, freshSession(session));
        logTrace(session, trace);
        return reply;
      }

      if (pendingOrder) {
        trace.action = "Réponse ambiguë — nouvelle demande de confirmation claire pour " + orderRef(pendingOrder);
        logTrace(session, trace);
        return sh.t(session,
          "Je n'ai pas bien compris. Confirmez-vous votre commande " + orderRef(pendingOrder) + " ? Répondez oui pour confirmer, ou « modifier » pour corriger votre numéro ou votre adresse — notre équipe reviendra vers vous pour toute autre question.",
          "I didn't quite understand. Do you confirm your order " + orderRef(pendingOrder) + "? Reply yes to confirm, or \"edit\" to fix your phone number or address — our team will get back to you for anything else."
        );
      }

      const reply = sh.t(session, "Très bien, votre commande reste enregistrée.", "No problem, your order remains on file.")
        + " " + ouverture(session, REMERCIEMENTS_DECLIN, REMERCIEMENTS_DECLIN_EN);
      Object.assign(session, freshSession(session));
      logTrace(session, trace);
      return reply;
    }

    const produitReconnu = matchProduct(text);
    const couleurReconnue = matchCouleur(text);
    const tailleReconnue = matchTaille(text);

    const ambigus = produitReconnu ? produitsAmbigus(text) : null;
    if (ambigus) {
      const noms = ambigus.map((id) => state.catalog.filter((p) => p.id === id)[0].nom);
      const affiche = noms.slice(0, 10).join(", ") + (noms.length > 10 ? "…" : "");
      session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
      trace.entites = { "Réponse client": text, "Articles correspondants": noms.join(" | ") };
      trace.action = "Plusieurs articles correspondent (" + noms.length + ") — le client doit préciser lequel";
      logTrace(session, trace);
      return sh.t(session,
        "Plusieurs articles correspondent : " + affiche + ". Lequel souhaitez-vous ? Indiquez son code ou son nom complet.",
        "Several items match: " + affiche + ". Which one would you like? Please reply with its code or full name."
      );
    }

    if (!produitReconnu && !couleurReconnue && !tailleReconnue && session.productId && (parseNegative(text) || parseWantsSomethingElse(text))) {
      session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
      trace.entites = { "Réponse client": text };
      // Abandonner une sélection en cours (ex: bouton "◀ Autres articles" sur le choix de couleur/taille)
      // ramène toujours au catalogue complet, panier ou non - le panier reste intact mais n'est JAMAIS
      // finalisé automatiquement ici : seul un "terminé" explicite (awaiting_more_items / viewing_cart) ou
      // un "non" en réponse directe à "un autre article ?" (voir plus bas) déclenche la finalisation.
      trace.action = "Client abandonne cette sélection en cours — retour au catalogue" + (session.cart.length ? " (panier conservé, " + session.cart.length + " article(s))" : "");
      logTrace(session, trace);
      session.pretPourChoix = true;
      const liste0 = state.catalog.map((p) => p.nom).join(", ");
      return sh.t(session,
        "Pas de souci ! Quel article vous intéresse ? Nous avons : " + liste0 + ".",
        "No worries! Which item are you interested in? We have: " + liste0 + "."
      );
    }

    const produitIdPrecedent = session.productId;
    let produitId = produitReconnu || session.productId;
    let couleur = couleurReconnue || (produitId === session.productId ? session.couleur : null);
    let taille = tailleReconnue || (produitId === session.productId ? session.taille : null);
    session.productId = produitId; session.couleur = couleur; session.taille = taille;

    trace.entites = {
      "Produit": produitId ? state.catalog.filter((p) => p.id === produitId)[0].nom : "—",
      "Couleur": couleur || "—",
      "Taille": taille || "—"
    };

    if (!produitId && session.cart.length > 0 && parseNegative(text)) {
      trace.action = "Client ne veut rien ajouter de plus — panier finalisé (" + session.cart.length + " article(s))";
      const reponseFinalisation = finaliserPanier(session);
      logTrace(session, trace);
      return reponseFinalisation;
    }

    if (!produitId) {
      trace.action = "Précision demandée : quel article ?";
      logTrace(session, trace);
      session.pretPourChoix = true;
      const liste1 = state.catalog.map((p) => p.nom).join(", ");
      return sh.t(session,
        "Bonjour ! Quel article vous intéresse ? Nous avons : " + liste1 + ".",
        "Hello! Which item are you interested in? We have: " + liste1 + "."
      );
    }

    const product = state.catalog.filter((p) => p.id === produitId)[0];

    // Nouvel article identifie dans CE message (pas juste redit d'un tour a l'autre) : on envoie sa
    // premiere photo si le marchand en a enregistre au moins une (voir ajouterPhotoProduit ci-dessous /
    // onglet Catalogue de /admin). Ne se redeclenche pas tant que le client reste sur le meme article.
    if (produitReconnu && produitId !== produitIdPrecedent) {
      trace.photo = envoyerPhotoProduit(session.fromPhone, product);
    }

    const availableColors = product.variantes.map((v) => v.couleur).filter((v, i, a) => a.indexOf(v) === i);

    // Comme pour la taille plus bas : si l'article n'a qu'une seule couleur possible (cas frequent hors
    // vetements - papeterie, gadgets, etc.), pas besoin de faire choisir le client, on la retient direct.
    if (!couleur && availableColors.length === 1) {
      couleur = availableColors[0];
      session.couleur = couleur;
      trace.entites["Couleur"] = couleur + " (couleur unique disponible)";
    }

    // Etape 86 : couleur ET taille en UNE SEULE liste (un message du robot en moins par article). Seulement quand le client n'a
    // encore precise ni l'une ni l'autre, que l'article varie sur les deux, et que les variantes DISPONIBLES tiennent dans la
    // liste WhatsApp (10 lignes - « Contacter un conseiller » - « Autres articles » - « Menu principal » = 7). Sinon : les deux
    // etapes habituelles, inchangees. Les variantes en rupture ne sont pas proposees ; s'il n'en reste qu'une ou aucune, on
    // garde aussi le parcours habituel (qui gere deja la rupture, la liste d'attente et la selection automatique).
    if (!couleur && !taille && availableColors.length > 1) {
      // Deux etapes aujourd'hui seulement si au moins une couleur a plusieurs tailles (sinon la taille est retenue d'office).
      const aDeuxDimensions = availableColors.some((c) => product.variantes.filter((v) => v.couleur === c && joindreVariante(" ", v.taille) !== "").length > 1);
      const disponibles = product.variantes.filter((v) => virtualStockBot(product.id, v, session) > 0 && joindreVariante(" ", v.couleur, v.taille) !== "");
      const libellesDistincts = disponibles.map((v) => joindreVariante(" ", v.couleur, v.taille)).filter((l, i, a) => a.indexOf(l) === i);
      if (aDeuxDimensions && libellesDistincts.length >= 2 && libellesDistincts.length <= LIGNES_MAX_VARIANTE_UNIQUE && libellesDistincts.length === disponibles.length) {
        trace.action = "Précision demandée : quelle option (couleur et taille en une seule liste) ?";
        logTrace(session, trace);
        session.pendingChoice = { type: "variante", options: disponibles.map((v) => ({ couleur: v.couleur, taille: v.taille })) };
        const prefixeVariante = produitReconnu ? ouverture(session, OUVERTURES_PRODUIT, OUVERTURES_PRODUIT_EN) + " " : "";
        return prefixeVariante + sh.t(session,
          product.nom + " — quelle option souhaitez-vous ? Disponible : " + libellesDistincts.join(", ") + ".",
          product.nom + " — which option would you like? Available: " + libellesDistincts.join(", ") + "."
        );
      }
    }

    if (!couleur) {
      trace.action = "Précision demandée : quelle couleur ?";
      logTrace(session, trace);
      session.pendingChoice = { type: "couleur", options: availableColors };
      const prefixeCouleur = produitReconnu ? ouverture(session, OUVERTURES_PRODUIT, OUVERTURES_PRODUIT_EN) + " " : "";
      return prefixeCouleur + sh.t(session,
        product.nom + " — quelle couleur souhaitez-vous ? Disponible en : " + availableColors.join(", ") + ".",
        product.nom + " — which color would you like? Available in: " + availableColors.join(", ") + "."
      );
    }

    const sizesForColor = product.variantes.filter((v) => v.couleur === couleur).map((v) => v.taille);
    const uniqueSizes = sizesForColor.filter((v, i, a) => a.indexOf(v) === i);
    if (!taille && uniqueSizes.length === 1) {
      taille = uniqueSizes[0];
      session.taille = taille;
      trace.entites["Taille"] = taille + " (taille unique disponible)";
    }
    if (!taille) {
      trace.action = "Précision demandée : quelle taille ?";
      logTrace(session, trace);
      session.pendingChoice = { type: "taille", options: uniqueSizes };
      const prefixeTaille = couleurReconnue ? ouverture(session, OUVERTURES_COULEUR, OUVERTURES_COULEUR_EN) + " " : "";
      return prefixeTaille + sh.t(session,
        "Quelle taille pour " + joindreVariante(" ", product.nom, couleur) + " ? Disponible : " + uniqueSizes.join(", ") + ".",
        "What size for " + joindreVariante(" ", product.nom, couleur) + "? Available: " + uniqueSizes.join(", ") + "."
      );
    }

    const variant = product.variantes.filter((v) => v.couleur === couleur && v.taille === taille)[0];
    if (!variant) {
      trace.action = "Combinaison introuvable — options proposées";
      session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
      logTrace(session, trace);
      const options0 = product.variantes.map((v) => joindreVariante(" ", v.couleur, v.taille)).join(", ");
      return sh.t(session,
        "Désolée, je n'ai pas cette combinaison pour " + product.nom + ". Options disponibles : " + options0 + ".",
        "Sorry, I don't have that combination for " + product.nom + ". Available options: " + options0 + "."
      );
    }

    const virt = virtualStockBot(product.id, variant, session);
    trace.verification = product.nom + " / " + variant.couleur + " / " + variant.taille + " → " + virt + " disponible(s) (stock réel " + variant.stockReel + ")";

    if (virt <= 0) {
      const alternatives = product.variantes.filter((v) => virtualStockBot(product.id, v, session) > 0);
      trace.action = "Rupture détectée — alternatives proposées";
      session.couleur = null; session.taille = null;
      logTrace(session, trace);
      if (alternatives.length) {
        session.pendingChoice = { type: "variante", options: alternatives.map((v) => ({ couleur: v.couleur, taille: v.taille })) };
        const alt = alternatives.map((v) => joindreVariante(" ", v.couleur, v.taille) + " (" + virtualStockBot(product.id, v, session) + ")").join(", ");
        return sh.t(session,
          "Désolée, " + joindreVariante(" ", product.nom, variant.couleur, variant.taille) + " est en rupture 😕. Il me reste : " + alt + ". Lequel voulez-vous ?",
          "Sorry, " + joindreVariante(" ", product.nom, variant.couleur, variant.taille) + " is out of stock 😕. I still have: " + alt + ". Which one would you like?"
        );
      }
      // On RETIENT la question posee (etape dediee) : sans cela, le "oui" du client retombait sur le meme
      // article toujours en rupture et le meme message revenait en boucle (octobre 2026). Voir le debut de
      // processMessage pour le traitement de la reponse et enregistrerAttenteReassort pour la liste d'attente.
      session.stage = "awaiting_reassort";
      session.reassortProduitId = product.id;
      return sh.t(session,
        "Désolée, " + product.nom + " est actuellement en rupture sur tous les modèles. Souhaitez-vous que notre équipe vous prévienne dès le réassort ? (oui / non)",
        "Sorry, " + product.nom + " is currently out of stock in all variants. Would you like our team to let you know as soon as it's back? (yes / no)"
      );
    }

    if (ensOperationnel() && ensMagasinDeSession(session) && enseigne.enRupture(ensMagasinDeSession(session), product.id)) {
      session.productId = null; session.couleur = null; session.taille = null; session.quantite = null;
      trace.action = "Article indisponible dans ce magasin (enseigne)";
      logTrace(session, trace);
      session.pretPourChoix = true;
      const mgR = ensMagasinDeSession(session);
      return sh.t(session,
        "Désolé, " + product.nom + " n'est pas disponible pour le moment au magasin " + mgR.nom + ". Choisissez un autre article" + (ensPlusieursMagasins() ? " ou écrivez « changer de magasin »" : "") + ". Nous avons : " + ensListeArticles() + ".",
        "Sorry, " + product.nom + " is not available right now at " + mgR.nom + ". Please choose another item" + (ensPlusieursMagasins() ? " or write \"change store\"" : "") + ". We have: " + ensListeArticles() + ".");
    }
    trace.action = "Article disponible — quantité demandée";
    session.stage = "awaiting_quantity";
    logTrace(session, trace);
    // Article "Stock illimité" : virt vaut la sentinelle interne (999999, voir virtualStock) qui ne doit
    // JAMAIS apparaitre telle quelle dans un message envoye au client - on omet simplement la mention du
    // nombre de pieces en stock plutot que d'afficher ce chiffre absurde.
    const mentionStock = (product.stockIllimite || estPlat(product)) ? "" : (" (" + virt + " pièce(s) en stock)");
    const mentionStockEn = (product.stockIllimite || estPlat(product)) ? "" : (" (" + virt + " piece(s) in stock)");
    return ouverture(session, OUVERTURES_DISPO, OUVERTURES_DISPO_EN) + sh.t(session,
      " il est disponible ✅ " + joindreVariante(" ", product.nom, variant.couleur, variant.taille) + " — " + formatFcfa(variant.prix) + " l'unité" + mentionStock + ". Combien de pièces souhaitez-vous ?",
      " it's available ✅ " + joindreVariante(" ", product.nom, variant.couleur, variant.taille) + " — " + formatFcfa(variant.prix) + " each" + mentionStockEn + ". How many would you like?"
    );
  }

  // Envoie (ou simule l'envoi de) la premiere photo enregistree pour cet article, si le marchand en a
  // ajoute au moins une depuis l'onglet Catalogue de /admin. Renvoie l'URL envoyee (ou null si aucune
  // photo) — utilisee uniquement pour l'affichage du panneau d'analyse du Simulateur, jamais pour decider
  // quoi que ce soit cote conversation elle-meme.
  function envoyerPhotoProduit(fromPhone, product) {
    const photos = product.photos || [];
    if (!photos.length) return null;
    const url = photos[0];
    if (fromPhone === PHONE_SIMULATEUR) {
      // Le Simulateur n'a pas de vrai numero WhatsApp destinataire : /admin affiche cette URL lui-meme
      // dans la bulle de conversation, sans appel reseau vers l'API Graph.
      return url;
    }
    if (photoEnEnteteActive() && sessions[fromPhone]) {
      sessions[fromPhone].photoEnAttente = { url, legende: product.nom, a: Date.now() };
      return url;
    }
    envoyerImage(fromPhone, url, product.nom).catch((erreur) =>
      console.error("[" + merchantKey + "] Echec de l'envoi de la photo de l'article \"" + product.nom + "\" :", erreur)
    );
    return url;
  }

  // Etape 80 : recupere (et efface) la photo mise en attente par envoyerPhotoProduit ; null si absente ou perimee (> 60 s).
  function prendrePhotoEnAttente(fromPhone) {
    const s = sessions[fromPhone];
    if (!s || !s.photoEnAttente) return null;
    const p = s.photoEnAttente;
    delete s.photoEnAttente;
    return Date.now() - p.a < 60000 ? { url: p.url, legende: p.legende } : null;
  }

  // Enregistre la trace ET la garde sur la session (utilise par le Simulateur de /admin pour afficher le
  // panneau d'analyse en direct — voir handleMessageSimulateur ci-dessous).
  function logTrace(session, trace) {
    if (session) session.derniereTrace = trace;
    console.log("[" + merchantKey + "][conversation] « " + trace.message + " » -> " + JSON.stringify(trace.entites) + (trace.verification ? " | " + trace.verification : "") + " => " + trace.action);
  }

  // `opts.sansJournalClient` (Etape 47, routeur hybride) : le texte ne vient pas tel quel du client (salutation
  // synthetique apres le menu, message d'origine rejoue apres la porte de langue) ou a deja ete journalise
  // par le routeur : on ne l'ecrit pas une seconde fois dans l'historique.
  // On retient la derniere reponse de CHAQUE client (voir reponseDeReprise) : un client d'un marchand hybride qui
  // quitte ce volet en plein parcours (panier, saisie du nom...) retrouve exactement sa derniere question en y
  // revenant, au lieu qu'une phrase synthetique soit prise pour sa reponse (ex: « Bonjour » comme nom).
  function handleMessage(fromPhone, text, opts) {
    const reponse = traiterMessage(fromPhone, text, opts);
    if (reponse && sessions[fromPhone]) sessions[fromPhone].derniereReponse = reponse;
    persistance.enregistrer(fromPhone);
    return reponse;
  }

  // Derniere question posee a ce client SI son parcours est en cours dans ce moteur (pas au repos), sinon null.
  // Ne modifie rien. Utilisee par le routeur hybride pour reprendre un volet la ou le client l'avait laisse.
  function reponseDeReprise(fromPhone) {
    const s = sessions[fromPhone];
    if (!s || !s.derniereReponse) return null;
    // Etape 65 : une simple SELECTION d'article en cours (quantite, couleur, taille ou variante demandee, rien de
    // valide) n'est pas un parcours a reprendre : le client qui touche « Nos produits » dans le menu principal veut
    // voir le catalogue, pas retomber sur « Combien de pieces ? » d'un article choisi plus tot. On efface donc cette
    // selection (le PANIER, lui, n'est jamais touche) et on laisse le moteur repartir de son accueil.
    const selectionLegere = !s.attenteChoixContactHumain && (s.stage === "awaiting_quantity" ||
      (s.stage === "idle" && s.pendingChoice && ["couleur", "taille", "variante"].indexOf(s.pendingChoice.type) !== -1));
    if (selectionLegere) {
      s.productId = null; s.couleur = null; s.taille = null; s.quantite = null;
      s.stage = "idle"; s.pendingChoice = null; s.derniereReponse = null;
      return null;
    }
    const enCours = s.stage !== "idle" || !!s.pendingChoice || !!s.attenteChoixContactHumain;
    return enCours ? s.derniereReponse : null;
  }

  function traiterMessage(fromPhone, text, opts) {
    if (!state) return "Le service redémarre, un instant s'il vous plaît... / The service is restarting, please hold on...";

    if (!(opts && opts.sansJournalClient)) journaliser(fromPhone, "client", sessions[fromPhone] && sessions[fromPhone].stage === "awaiting_code_grossiste" ? "(code grossiste)" : text);

    // Reponse du client au choix "reponse ecrite ici" / "etre rappele(e)" (voir sh.messageChoixContact,
    // pose juste apres une demande d'humain ci-dessous) : verifiee AVANT pauseHumainActive() car la pause
    // demarre des la demande initiale (meme mecanisme unique pour les 2 cas, voir shared.js) - sans cette
    // priorite, ce message serait avale par la pause et le client n'aurait jamais de reponse.
    const sessionExistante = sessions[fromPhone];
    if (sessionExistante) sessionExistante.menuEns = null; // Etape 84 : jamais de menu perime sur une reponse qui n'en construit pas
    if (sessionExistante && sessionExistante.attenteChoixContactHumain) {
      sessionExistante.attenteChoixContactHumain = false;
      const veutAppel = sh.detecteChoixAppel(text);
      const texteOrigine = sessionExistante.texteDemandeHumainOrigine || text;
      delete sessionExistante.texteDemandeHumainOrigine;
      sh.ajouterMessageHistorique(conversationsHumain, fromPhone, "client", text);
      if (veutAppel) {
        // Deja alerte au moment de la demande initiale (texte d'origine) - on complete ici avec un second
        // message signalant la preference d'appel, sans jamais toucher au nombre de parametres du template
        // izyvendeur_alerte_humain deja approuve par Meta (voir sh.PREFIXE_PREFERENCE_APPEL).
        notifierMarchand("humain", [fromPhone, sh.PREFIXE_PREFERENCE_APPEL + texteOrigine]).catch((erreur) =>
          console.error("[" + merchantKey + "] Echec de la notification marchand (appel) :", erreur)
        );
      }
      const msgHumain = veutAppel ? sh.messageMiseEnRelationAppel(sessionExistante) : sh.messageMiseEnRelation(sessionExistante);
      journaliser(fromPhone, "bot", msgHumain);
      return msgHumain;
    }

    // Conversation deja mise en pause pour un humain : on reste silencieux tant que le delai n'est pas
    // ecoule (voir shared.js). Une fois le delai depasse, pauseHumainActive() remet enAttente a false et
    // le traitement normal reprend plus bas sur CE message.
    if (sh.pauseHumainActive(conversationsHumain, fromPhone)) {
      sh.ajouterMessageHistorique(conversationsHumain, fromPhone, "client", text);
      return null;
    }

    // Vient de reprendre la main automatiquement (delai de pause ecoule, voir sh.consommerSignalReprise) :
    // la reponse de ce tour-ci (quelle qu'elle soit plus bas) sera precedee d'une phrase de reprise
    // explicite plutot que de reprendre silencieusement, pour ne pas deconcerter le client.
    const reprisePauseHumain = sh.consommerSignalReprise(conversationsHumain, fromPhone);

    const session = getSession(fromPhone);

    // ---------------- Choix de langue (bilingue FR/EN) ----------------
    // Le tout premier message d'un client recoit une porte bilingue (on ne sait pas encore quelle langue
    // il parle). Sa reponse suivante fixe la langue pour tout le reste de la conversation - si elle n'est
    // pas explicitement "FR"/"EN", on part du principe que ce message etait deja une vraie demande et on
    // la traite normalement ci-dessous, en francais par defaut (comportement historique). Le client peut
    // ensuite changer de langue a tout moment (voir sh.detecterChangementLangue plus bas), quel que soit
    // le stade de la conversation en cours.
    if (session.langue == null) {
      if (!session.gateLangueEnvoyee) {
        session.gateLangueEnvoyee = true;
        // On garde le texte de ce tout premier message (ex: le texte pre-rempli d'un lien de commande
        // genere depuis le Catalogue - voir Etape 10) pour pouvoir le retraiter juste apres le choix de
        // langue ci-dessous, au lieu de le perdre purement et simplement derriere la porte de langue.
        session.texteAvantLangue = text;
        const accueilPerso = messageAccueilPersonnalise();
        // Le message d'accueil personnalise (s'il est configure) vient AVANT la porte de langue, dans le
        // MEME message (separes par une ligne vide) - voir estMessageChoixLangue dans shared.js qui sait
        // reconnaitre ce message compose pour y attacher quand meme le menu tactile Français/English.
        const reponseGate = (accueilPerso ? accueilPerso + "\n\n" : "") + sh.messageChoixLangue();
        journaliser(fromPhone, "bot", reponseGate);
        return reponseGate;
      }
      session.langue = sh.detecterChoixLangueInitial(text) || "fr";
      // On retraite maintenant le texte du message D'ORIGINE (celui qui a declenche la porte de langue -
      // ex: "Bonjour, je suis interesse(e) par : Robe wax bleue" issu d'un lien de commande) plutot que ce
      // message-ci (qui n'est que le choix "Français"/"English" et ne correspond a aucun article). Ainsi
      // le client atterrit directement sur l'article vise une fois sa langue choisie, au lieu de retomber
      // sur le catalogue general. S'il n'y avait pas de texte a l'origine (accueil classique), on garde ce
      // message-ci tel quel - comportement historique inchange.
      if (session.texteAvantLangue) {
        text = session.texteAvantLangue;
        delete session.texteAvantLangue;
      }
      // Pas de `return` ici : ce message est traite normalement plus bas, maintenant que la langue est fixee.
    }

    const changementLangue = sh.detecterChangementLangue(text);
    if (changementLangue && changementLangue !== session.langue) {
      session.langue = changementLangue;
      let confirmationLangue = sh.t(session, "Très bien, je continue en français. 🇫🇷", "Sure, I'll continue in English. 🇬🇧");
      if (reprisePauseHumain) confirmationLangue = sh.messageReprisePause(session) + "\n\n" + confirmationLangue;
      journaliser(fromPhone, "bot", confirmationLangue);
      return confirmationLangue;
    }

    if (sh.demandeUnHumain(text)) {
      session.attenteChoixContactHumain = true;
      session.texteDemandeHumainOrigine = text;
      sh.demarrerPauseHumain(conversationsHumain, fromPhone, text);
      notifierMarchand("humain", [fromPhone, text]).catch((erreur) =>
        console.error("[" + merchantKey + "] Echec de la notification marchand (humain) :", erreur)
      );
      let msgChoix = sh.messageChoixContact(session);
      if (reprisePauseHumain) msgChoix = sh.messageReprisePause(session) + "\n\n" + msgChoix;
      journaliser(fromPhone, "bot", msgChoix);
      return msgChoix;
    }

    // Premiere reponse REELLE (pas la porte de langue ni un accuse de reception) apportee a ce client : on
    // y glisse la mention du conseiller humain disponible, une seule fois (voir sh.mentionHumainDisponible).
    const estPremiereReponseReelle = !humanHintDonne[fromPhone];
    let reponse = processMessage(session, text);
    if (reponse && session.pretPourChoix && session.magasinId && ensOperationnel() && ensPlusieursMagasins() && ensMagasinDeSession(session) && session.stage === "idle") {
      reponse = "🏬 " + ensMagasinDeSession(session).nom + "\n" + reponse; // Etape 84 : rappel du magasin choisi
    }
    if (estPremiereReponseReelle && reponse) {
      humanHintDonne[fromPhone] = true;
      reponse += sh.mentionHumainDisponible(session);
    }
    if (reprisePauseHumain && reponse) {
      reponse = sh.messageReprisePause(session) + "\n\n" + reponse;
    }
    journaliser(fromPhone, "bot", reponse);
    return reponse;
  }

  // Liste des conversations actuellement en attente d'un humain (pour l'onglet Conversations de /admin).
  function getConversationsEnAttente() {
    return sh.listerConversationsEnAttente(conversationsHumain);
  }

  // Reponse manuelle du marchand a un client mis en pause : envoie le message et remet le chrono de 10
  // minutes a zero. Retourne false si aucune conversation en attente n'existe pour ce numero.
  async function repondreConversationHumain(telephone, message) {
    const ok = sh.repondreHumain(conversationsHumain, telephone, message);
    if (!ok) return false;
    await envoyer(telephone, message);
    journaliser(telephone, "marchand", message);
    return true;
  }


  // ---------------- Routage hybride (Etape 47, voir server.js : routeur du webhook) ----------------
  // Impose la langue deja choisie par le client aupres du routeur (porte de langue unique pour tout le marchand
  // hybride) : cree la session si besoin et marque la porte de langue comme franchie, sans rien repondre.
  function definirLangueSession(fromPhone, langue) {
    const s = getSession(fromPhone);
    s.langue = langue === "en" ? "en" : "fr";
    s.gateLangueEnvoyee = true;
    delete s.texteAvantLangue;
    persistance.enregistrer(fromPhone);
    return s.langue;
  }

  // true tant qu'une pause "conversation avec un humain" est EN COURS pour ce client (sans jamais la lever
  // elle-meme, contrairement a sh.pauseHumainActive) : le routeur laisse alors le client sur ce volet, ou
  // le message reste sans reponse automatique jusqu'a la fin de la pause.
  function estEnPauseHumain(fromPhone) {
    const c = conversationsHumain[fromPhone];
    if (!c || !c.enAttente) return false;
    return (Date.now() - new Date(c.depuisISO).getTime()) < sh.DUREE_PAUSE_HUMAIN_MS;
  }
  // Langue de la session de ce client ("fr"/"en"), ou null s'il n'a pas encore de session dans ce moteur.
  function langueDeSession(fromPhone) {
    const s = sessions[fromPhone];
    return s ? sh.langueSession(s) : null;
  }

  // Etat courant de la session d'UN client (apres traitement de son dernier message) - utilise par
  // server.js pour decider s'il faut accompagner la reponse texte d'un menu WhatsApp cliquable (liste
  // d'articles ou boutons Oui/Non), sans rien changer a handleMessage() ni a son contrat de retour.
  function getEtatSession(fromPhone) {
    const s = sessions[fromPhone];
    // `langue` ("fr"/"en") permet a server.js de choisir la bonne langue pour le CHROME des menus WhatsApp
    // cliquables (titres de boutons/listes, "Parler a un conseiller"...) - voir essayerEnvoyerMenuInteractif.
    if (!s) return null;
    const etat = { stage: s.stage, pretPourChoix: !!s.pretPourChoix, pendingChoice: s.pendingChoice || null, cart: s.cart || [], langue: sh.langueSession(s) };
    try { // Etape 84 : volet enseigne (menu du moteur, ligne « Favoris, points… » de la liste d'accueil)
      if (ensOperationnel()) { etat.ensDispo = true; etat.menuEnseigne = String(s.stage).indexOf("ens_") === 0 ? (s.menuEns || null) : (s.menuEns || null); }
    } catch (e) { /* jamais bloquant */ }
    try { etat.grosDispo = grosOperationnel() && venteGros.assurer(state.gros).tarifsVisibles; } catch (e) { etat.grosDispo = false; } // Etape 78 : ligne « Tarifs de gros » des menus
    // Etape 73 : « Ma commande » (lignes de menu et listes d'actions construites par server.js).
    try {
      etat.nbCommandesEnCours = nbCommandesEnCours(fromPhone);
      etat.editOrderRef = refEditionEnCours(s);
      if (s.stage === "viewing_orders") etat.commandesVue = commandesEnCoursDuClient(fromPhone).filter((o) => o.statut === "Nouvelle").map((o) => ({ id: o.id, ref: orderRef(o), prix: o.prix, nbArticles: (o.items || []).length }));
      if (s.stage === "managing_order") { const o = state.orders.filter((x) => x.id === s.pendingOrderId)[0]; etat.commandeActive = o ? { id: o.id, ref: orderRef(o) } : null; }
    } catch (e) { /* jamais bloquant */ }
    return etat;
  }

  // Ne renvoie JAMAIS les commandes creees par le Simulateur (source:"simulateur") — invisibles dans la
  // vraie liste de commandes du marchand et exclues de toutes les statistiques (tableau de bord, rapports).
  function getOrders() {
    if (!state) return [];
    return state.orders.filter((o) => o.source !== "simulateur");
  }

  // ---------------- Simulateur WhatsApp (onglet /admin, teste le VRAI moteur sans toucher aux vraies
  // donnees) ----------------

  // Envoie un message "comme si" il venait d'un client, sous le numero reserve PHONE_SIMULATEUR. Retourne
  // a la fois la reponse du bot et la derniere trace d'analyse (entites reconnues, verification de stock,
  // action prise) pour que /admin affiche le panneau "Moteur IA — extraction en direct" du prototype.
  function handleMessageSimulateur(text, opts) {
    const session = getSession(PHONE_SIMULATEUR);
    session.derniereTrace = null;
    const reponse = handleMessage(PHONE_SIMULATEUR, text, opts);
    return { reponse, trace: session.derniereTrace };
  }

  // Efface entierement la session de simulation ET toute commande/pause qu'elle aurait creee — pour
  // repartir d'un etat neutre entre deux tests (bouton "Reinitialiser" de l'onglet Simulateur).
  function resetSimulateur() {
    delete sessions[PHONE_SIMULATEUR];
    delete conversationsHumain[PHONE_SIMULATEUR];
    delete humanHintDonne[PHONE_SIMULATEUR];
    if (state && state.enseigne) { delete state.enseigne.clients.SIMULATEUR; state.enseigne.bons = state.enseigne.bons.filter((b) => b.tel !== "SIMULATEUR"); }
    if (state) {
      const avant = state.orders.length;
      state.orders = state.orders.filter((o) => o.fromWhatsapp !== PHONE_SIMULATEUR);
      if (state.orders.length !== avant) saveState();
    }
  }

  // ---------------- Tableau de bord ----------------

  // Etape 41 (octobre 2026) : ventes regroupees PAR ARTICLE REEL (productId, et non plus par simple nom - deux
  // articles de meme nom ne sont plus fusionnes), avec le DETAIL DES VARIANTES (couleur/taille) reellement
  // vendues sous chaque article : { productId, nom, quantite, montant, variantes: [{couleur, taille, quantite, montant}] }.
  // Les lignes de commande enregistrent deja couleur/taille/prix - aucune migration. `commandes` : commandes
  // deja filtrees (periode, hors annulees) ; `articleId` : filtre optionnel sur un seul article.
  function agregerVentesParArticle(commandes, articleId) {
    const articles = {};
    const ordre = [];
    commandes.forEach((o) => (o.items || []).forEach((it) => {
      if (articleId && articleId !== "tous" && it.productId !== articleId) return;
      const q = Number(it.quantite) || 0;
      const montant = Number(it.prix) || (Number(it.prixUnitaire) || 0) * q;
      const cle = it.productId || ("nom:" + it.produit);
      if (!articles[cle]) { articles[cle] = { productId: it.productId || null, nom: it.produit, quantite: 0, montant: 0, _v: {} }; ordre.push(cle); }
      const a = articles[cle];
      a.nom = it.produit || a.nom;
      a.quantite += q;
      a.montant += montant;
      const cv = (it.couleur || "") + "\u0001" + (it.taille || "");
      if (!a._v[cv]) a._v[cv] = { couleur: it.couleur || "", taille: it.taille || "", quantite: 0, montant: 0 };
      a._v[cv].quantite += q;
      a._v[cv].montant += montant;
    }));
    return ordre.map((cle) => {
      const a = articles[cle];
      const variantes = Object.keys(a._v).map((k) => a._v[k]).sort((x, y) => y.quantite - x.quantite);
      return { productId: a.productId, nom: a.nom, quantite: arrondi3(a.quantite), montant: a.montant, variantes: variantes.map((v) => Object.assign({}, v, { quantite: arrondi3(v.quantite) })) };
    }).sort((x, y) => y.quantite - x.quantite);
  }


  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  // `periode`/`dateReference` (jour/semaine/mois/trimestre/annee, voir debutPeriode/finPeriode plus bas)
  // pilotent le sélecteur de période du Tableau de bord côté /admin - defaut "jour" pour ne rien changer
  // pour un appel sans parametre. Le sparkline 7 jours et les alertes stock/RDV a venir restent
  // volontairement independants de la periode choisie (ce sont des indicateurs "pouls immediat"/"a venir",
  // pas des cumuls historiques).
  function getTableauDeBord(opts) {
    if (!state) return null;
    const periode = (opts && opts.periode) || "jour";
    const dateReference = (opts && opts.dateReference) || new Date();
    const debut = debutPeriode(periode, dateReference);
    const fin = finPeriode(periode, debut);

    const toutes = getOrders();
    const actives = toutes.filter((o) => o.statut !== "Annulée");
    const dansPeriode = actives.filter((o) => {
      const d = new Date(o.dateISO);
      return d >= debut && d < fin;
    });

    const lowStock = [];
    state.catalog.forEach((p) => {
      p.variantes.forEach((v) => {
        const virt = virtualStock(p.id, v);
        const seuil = Number(v.seuilAlerte) || 0;
        if (virt <= seuil) {
          lowStock.push({ produit: p.nom, couleur: v.couleur, taille: v.taille, stockReel: v.stockReel, stockVirtuel: virt, seuil });
        }
      });
    });
    lowStock.sort((a, b) => a.stockVirtuel - b.stockVirtuel);

    const sparkline7j = [];
    for (let d = 6; d >= 0; d--) {
      const jour = new Date();
      jour.setDate(jour.getDate() - d);
      sparkline7j.push(actives.filter((o) => sameDay(new Date(o.dateISO), jour)).length);
    }

    const topProduits = agregerVentesParArticle(dansPeriode).slice(0, 4);

    return {
      periode,
      debutISO: debut.toISOString(),
      finISO: fin.toISOString(),
      commandesPeriode: dansPeriode.length,
      caPeriode: dansPeriode.reduce((s, o) => s + (o.prix || 0), 0),
      alertesStock: lowStock.length,
      ruptures: lowStock.filter((v) => v.stockVirtuel <= 0).length,
      conversationsEnAttente: sh.listerConversationsEnAttente(conversationsHumain).length,
      sparkline7j,
      topProduits,
      stockASurveiller: lowStock
    };
  }

  // Etape 99 : synthese de stock d'un point (tableau de bord adapte : entrepot, bar). valeurCout / sansPrixAchat ne sont donnes
  // qu'au proprietaire par la route (jamais a un magasinier ni a un employe).
  function getSyntheseStock() {
    if (!state) return null;
    let nbArticles = 0, nbVariantes = 0, pieces = 0, valeurCout = 0, sansPrixAchat = 0, sansPrixVente = 0;
    state.catalog.forEach((p) => {
      nbArticles++;
      (p.variantes || []).forEach((v) => {
        nbVariantes++;
        if (v.prixADefinir === true) sansPrixVente++;
        const q = Number(v.stockReel) || 0;
        pieces = arrondi3(pieces + q);
        if (q <= 0) return;
        const c = v.prixAchat;
        if (c !== undefined && c !== null && c !== "" && Number.isFinite(Number(c)) && Number(c) >= 0) valeurCout += q * Number(c);
        else sansPrixAchat++;
      });
    });
    return { nbArticles, nbVariantes, pieces, valeurCout: Math.round(valeurCout), sansPrixAchat, sansPrixVente };
  }

  // ---------------- Rapports (periode) ----------------

  function debutPeriode(periode, dateReference) {
    const d = new Date(dateReference);
    if (periode === "semaine") {
      const jourSemaine = (d.getDay() + 6) % 7; // 0 = lundi
      d.setDate(d.getDate() - jourSemaine);
    } else if (periode === "mois") {
      d.setDate(1);
    } else if (periode === "trimestre") {
      d.setDate(1);
      d.setMonth(Math.floor(d.getMonth() / 3) * 3);
    } else if (periode === "annee") {
      d.setDate(1);
      d.setMonth(0);
    }
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function finPeriode(periode, debut) {
    const f = new Date(debut);
    if (periode === "jour") f.setDate(f.getDate() + 1);
    else if (periode === "semaine") f.setDate(f.getDate() + 7);
    else if (periode === "trimestre") f.setMonth(f.getMonth() + 3);
    else if (periode === "annee") f.setFullYear(f.getFullYear() + 1);
    else f.setMonth(f.getMonth() + 1); // "mois" (et repli par defaut)
    return f;
  }

  // Rapport agrege sur une periode (jour/semaine/mois autour de `dateReference`), filtrable par article.
  function getRapportCommandes({ periode, dateReference, articleId }) {
    const debut = debutPeriode(periode || "jour", dateReference || new Date().toISOString());
    const fin = finPeriode(periode || "jour", debut);
    const dansPeriode = getOrders().filter((o) => {
      const d = new Date(o.dateISO);
      return d >= debut && d < fin;
    });
    const filtrees = articleId && articleId !== "tous"
      ? dansPeriode.filter((o) => (o.items || []).some((it) => it.productId === articleId))
      : dansPeriode;

    const parStatut = {};
    STATUT_LIST.forEach((s) => (parStatut[s] = 0));
    let ca = 0;
    const nonAnnulees = [];
    filtrees.forEach((o) => {
      parStatut[o.statut] = (parStatut[o.statut] || 0) + 1;
      if (o.statut !== "Annulée") {
        ca += o.prix || 0;
        nonAnnulees.push(o);
      }
    });

    return {
      debutISO: debut.toISOString(),
      finISO: fin.toISOString(),
      nbCommandes: filtrees.length,
      chiffreAffaires: ca,
      parStatut,
      parArticle: agregerVentesParArticle(nonAnnulees, articleId)
    };
  }

  // ---------------- Inventaire : instantanes enregistres + comparaison ----------------

  function getInventaireActuel() {
    if (!state) return [];
    const lignes = [];
    state.catalog.forEach((p) => {
      p.variantes.forEach((v) => {
        lignes.push({ produit: p.nom, categorie: p.cat || "", couleur: v.couleur, taille: v.taille, stockReel: v.stockReel, prix: v.prix });
      });
    });
    return lignes;
  }

  // ---------------- Liste d'attente de réassort (octobre 2026) ----------------
  // Un client dont l'article est en rupture sur tous les modeles peut demander a etre prevenu : on garde son
  // numero (jamais celui du Simulateur) dans state.listeAttenteReassort, et le marchand le voit dans
  // /admin (onglet Catalogue) pour le contacter lui-meme au reapprovisionnement. Aucun message n'est envoye
  // automatiquement (cela exigerait un modele WhatsApp approuve par Meta). Une entree n'est jamais supprimee :
  // le marchand la marque "contactee" (meme principe que la suppression en douceur des instantanes).
  function enregistrerAttenteReassort(session, product) {
    if (!state || !session.fromPhone || session.fromPhone === PHONE_SIMULATEUR) return false;
    const dejaLa = state.listeAttenteReassort.some((e) => e.telephone === session.fromPhone && e.productId === product.id && !e.contacteLe);
    if (dejaLa) return false;
    state.listeAttenteReassort.push({
      id: "att" + Date.now() + Math.floor(Math.random() * 1000),
      productId: product.id,
      produit: product.nom,
      telephone: session.fromPhone,
      langue: sh.langueSession(session),
      dateISO: new Date().toISOString(),
      contacteLe: null,
      contactePar: null
    });
    saveState();
    return true;
  }

  // Chaque entree est renvoyee avec le stock virtuel ACTUEL de l'article (somme des variantes), pour que le
  // marchand voie d'un coup d'oeil lesquels sont deja revenus en stock.
  function listerAttenteReassort() {
    if (!state) return [];
    return state.listeAttenteReassort.map((e) => {
      const p = state.catalog.filter((x) => x.id === e.productId)[0];
      let stockActuel = null;
      if (p) stockActuel = (p.stockIllimite || estPlat(p)) ? null : p.variantes.reduce((somme, v) => somme + Math.max(0, virtualStock(p.id, v)), 0);
      return Object.assign({}, e, { produit: p ? p.nom : e.produit, articleExiste: !!p, stockActuel, stockIllimite: !!(p && p.stockIllimite) });
    });
  }

  function marquerAttenteReassortContactee(id, parQui) {
    if (!state) return false;
    const e = state.listeAttenteReassort.find((x) => x.id === id);
    if (!e || e.contacteLe) return false;
    e.contacteLe = new Date().toISOString();
    e.contactePar = parQui || null;
    saveState();
    return true;
  }

  function listerInstantanesInventaire() {
    return state ? state.inventorySnapshots : [];
  }

  function enregistrerInstantaneInventaire(nom) {
    if (!state) return null;
    const snapshot = {
      id: "inv" + Date.now(),
      nom: nom && String(nom).trim() ? String(nom).trim() : "Instantané du " + new Date().toLocaleDateString("fr-FR"),
      dateISO: new Date().toISOString(),
      lignes: getInventaireActuel()
    };
    state.inventorySnapshots.push(snapshot);
    saveState();
    return snapshot;
  }

  // Suppression EN DOUCEUR (soft delete), depuis le 25 septembre 2026 : un instantané supprimé n'est plus
  // jamais retiré du tableau `inventorySnapshots` - il est simplement marque `supprimeLe`/`supprimePar`, et
  // reste renvoye par listerInstantanesInventaire() comme les autres (voir server.js pour la restriction de
  // cette action au propriétaire/super-administrateur uniquement, et admin.html pour l'affichage "Supprimé
  // le ... par ..." a la place du bouton Supprimer). Idempotent : un instantané deja supprime ne peut pas
  // etre "re-supprime" (renvoie false, comme un instantané introuvable).
  function supprimerInstantaneInventaire(id, parQui) {
    if (!state) return false;
    const snapshot = state.inventorySnapshots.find((s) => s.id === id);
    if (!snapshot || snapshot.supprimeLe) return false;
    snapshot.supprimeLe = new Date().toISOString();
    snapshot.supprimePar = parQui || null;
    saveState();
    return true;
  }

  // Renvoie le catalogue avec, pour chaque variante, un "stockVirtuel" calcule a la volee (stock reel
  // moins les quantites deja engagees dans des commandes Confirmee/Expediee) — c'est cette valeur que le
  // bot verifie avant de proposer un article, mais jusqu'ici elle n'etait visible nulle part cote
  // marchand. Champ en lecture seule : ne pas le renvoyer tel quel a updateCatalog (il est recalcule a
  // chaque lecture, donc meme s'il est renvoye par erreur il est simplement ignore/ecrase au prochain
  // chargement).
  function getCatalog() {
    if (!state) return [];
    return state.catalog.map((p) => ({
      ...p,
      platCuisine: estPlat(p) ? true : undefined, // Etape 104 : indicateur calcule (jamais enregistre) - le stock n'a pas de sens pour ce plat
      variantes: p.variantes.map((v) => ({ ...v, stockVirtuel: virtualStock(p.id, v) }))
    }));
  }

  // ---------------- Etape 104 : API pour server.js (cuisine a la commande) ----------------
  function cuisineVue() {
    const ctx = cuisineCtx();
    return {
      reglages: ctx.reglages,
      aujourdhui: ctx.date,
      heureLocale: cuisineLib.enHHMM(ctx.minutes),
      plats: state.catalog.map((p) => ({
        id: p.id, nom: p.nom, cat: p.cat || "",
        prixMin: Math.min.apply(null, (p.variantes || []).map((v) => Number(v.prix) || 0).concat([Infinity])),
        aLaCommande: p.aLaCommande === true,
        delaiPrepMin: Number(p.delaiPrepMin) || 0,
        portions: cuisineLib.portionsAnnoncees(p, ctx.date),
        prises: cuisinePortionsPrises(p.id, ctx.date),
        indisponible: p.indispoJour === ctx.date
      }))
    };
  }
  function cuisineDefinirReglages(entree) {
    if (!state) return { erreur: "Marchand non initialisé." };
    const v = cuisineLib.validerReglages(entree, state.settings && state.settings.cuisine);
    if (v.erreur) return v;
    state.settings = Object.assign({}, state.settings, { cuisine: v.reglages });
    saveState();
    return cuisineVue();
  }
  // liste : [{ id, aLaCommande, delaiPrepMin }] - un plat retire de la cuisine a la commande reprend son stock habituel.
  function cuisineDefinirPlats(liste) {
    if (!state || !Array.isArray(liste)) return { erreur: "Liste invalide." };
    liste.forEach((e) => {
      const p = e && state.catalog.filter((x) => x.id === e.id)[0];
      if (!p) return;
      const net = cuisineLib.nettoyerChampsPlat(e);
      if (net.aLaCommande) p.aLaCommande = true; else { delete p.aLaCommande; delete p.portionsJour; delete p.indispoJour; }
      p.delaiPrepMin = net.delaiPrepMin;
    });
    saveState();
    return cuisineVue();
  }
  // « J'en ai aujourd'hui » (portions) ou « Indisponible aujourd'hui » : porte la date du jour, donc remis a zero a minuit.
  function cuisineDefinirJour(entree) {
    if (!state) return { erreur: "Marchand non initialisé." };
    const e = entree || {};
    const p = state.catalog.filter((x) => x.id === e.id)[0];
    if (!p) return { erreur: "Article introuvable." };
    if (p.aLaCommande !== true) return { erreur: "Cet article n'est pas un plat à la commande." };
    const date = cuisineCtx().date;
    if (e.indisponible === true) { p.indispoJour = date; delete p.portionsJour; }
    else if (e.portions === null || e.portions === "") { delete p.portionsJour; if (e.indisponible === false) delete p.indispoJour; }
    else if (e.portions !== undefined) {
      const n = Number(e.portions);
      if (!Number.isInteger(n) || n < 0 || n > 9999) return { erreur: "Le nombre de portions doit être un entier de 0 à 9999." };
      p.portionsJour = { date, qty: n }; delete p.indispoJour;
    } else if (e.indisponible === false) delete p.indispoJour;
    saveState();
    return cuisineVue();
  }

  function getSettings() {
    return state ? state.settings : {};
  }

  // Message d'accueil personnalise, OPTIONNEL, configurable par marchand (/admin > Parametres > "Message
  // d'accueil personnalise") - affiche UNE SEULE FOIS, juste avant la porte de langue, pour tout nouveau
  // contact. Vide par defaut : rien ne change pour un marchand qui ne l'a pas rempli. Usage type : un
  // marchand de demonstration qui veut prevenir un prospect que c'est une plateforme test et lui indiquer
  // comment souscrire au vrai service - mais n'importe quel marchand peut s'en servir pour sa propre
  // intro. Les deux langues sont facultatives independamment l'une de l'autre.
  function messageAccueilPersonnalise() {
    if (!state || !state.settings) return null;
    const fr = (state.settings.messageAccueilSupplementaire || "").trim();
    const en = (state.settings.messageAccueilSupplementaireEn || "").trim();
    if (!fr && !en) return null;
    if (fr && en) return fr + "\n\n" + en;
    return fr || en;
  }

  function updateSettings(patch) {
    if (!state) return;
    state.settings = Object.assign({}, state.settings, patch);
    saveState();
    return state.settings;
  }

  // Remplace l'integralite du catalogue (utilise par l'interface d'administration). Validation minimale :
  // on exige un tableau ; la structure detaillee de chaque article est du ressort de l'appelant (API).
  function updateCatalog(newCatalog) {
    if (!state || !Array.isArray(newCatalog)) return null;
    // Etape 100 : toute difference de stock introduite par une modification du catalogue (saisie, import, copie) est journalisee comme « correction ».
    try {
      const anciens = new Map();
      state.catalog.forEach((p) => (p.variantes || []).forEach((v) => anciens.set(mouvementsLib.cle(p.id, v.couleur, v.taille), { p, v, stock: Number(v.stockReel) || 0 })));
      const vus = new Set();
      newCatalog.forEach((p) => (p.variantes || []).forEach((v) => {
        const k = mouvementsLib.cle(p.id, v.couleur, v.taille); vus.add(k);
        const av = anciens.has(k) ? anciens.get(k).stock : 0, ap = Number(v.stockReel) || 0;
        if (ap !== av) noterMouvementP(p, v, "ajust", av, ap);
      }));
      anciens.forEach((o, k) => { if (!vus.has(k) && o.stock) noterMouvementP(o.p, o.v, "ajust", o.stock, 0); });
    } catch (e) { console.error("[" + merchantKey + "] Journal des mouvements (correction du catalogue) :", e.message); }
    state.catalog = newCatalog;
    saveState();
    return state.catalog;
  }

  // Ajoute une photo (URL deja hebergee, voir storage.js) a un article. Renvoie l'article mis a jour, ou
  // null si l'article n'existe pas.
  function ajouterPhotoProduit(productId, url) {
    if (!state) return null;
    const p = state.catalog.filter((x) => x.id === productId)[0];
    if (!p) return null;
    if (!Array.isArray(p.photos)) p.photos = [];
    p.photos.push(url);
    saveState();
    return p;
  }

  // Retire une photo (par son URL) d'un article. Ne supprime PAS le fichier sur R2 elle-meme — c'est
  // server.js qui s'en charge (storage.supprimerPhotoProduit), cette fonction ne touche que le catalogue.
  function supprimerPhotoProduit(productId, url) {
    if (!state) return null;
    const p = state.catalog.filter((x) => x.id === productId)[0];
    if (!p) return null;
    p.photos = (p.photos || []).filter((u) => u !== url);
    saveState();
    return p;
  }

  // Envoie (si applicable) le message WhatsApp de notification de changement de statut au CLIENT (pas au
  // marchand - voir notifierMarchand plus haut pour les alertes marchand). Ne fait rien silencieusement
  // si : le statut n'est pas l'un des 4 notifiables, la commande n'a pas de vrai numero WhatsApp client
  // (Simulateur), ou le marchand n'a pas active ce statut precis dans ses parametres (voir getSettings /
  // updateSettings, cle state.settings.notifStatut). Toujours en fire-and-forget (voir updateOrderStatus).
  async function notifierChangementStatutCommande(order, newStatus) {
    const cle = CLES_STATUT_NOTIF[newStatus];
    if (!cle || !order.fromWhatsapp || order.source !== "whatsapp") return;
    const conf = (state.settings.notifStatut && state.settings.notifStatut[cle]) || {};
    if (!conf.active) return;
    const langue = order.langue === "en" ? "en" : "fr";
    const ref = "CMD-" + String(order.id).padStart(4, "0");
    let texte = langue === "en"
      ? (conf.messageEn && conf.messageEn.trim()) || NOTIF_STATUT_DEFAUT[cle].en
      : (conf.message && conf.message.trim()) || NOTIF_STATUT_DEFAUT[cle].fr;
    texte = texte.split("{ref}").join(ref);
    texte = texte.split("{service}").join(serviceDeCommande(order, langue)); // Etape 104 : « demain à 12h30 » (vide hors cuisine a la commande)
    if (newStatus === "Annulée" && order.raisonAnnulation) {
      texte += langue === "en" ? "\nReason: " + order.raisonAnnulation : "\nRaison : " + order.raisonAnnulation;
    }
    const envoi = await envoyerProactif(order.fromWhatsapp, texte, { type: "statut_commande" });
    if (envoi && envoi.ok === false) return; // fenetre de 24 h fermee : rien n'est envoye (ni facture ni journalise)
    journaliser(order.fromWhatsapp, "bot", texte);
  }

  // `notifierClientActif` : decide par server.js a partir du marchand (option payante superadmin
  // "optionNotificationsStatut", voir db.js) - l'engine ne connait pas ce reglage-la, seulement les
  // reglages fins par statut (state.settings.notifStatut) via notifierChangementStatutCommande ci-dessus.
  function updateOrderStatus(orderId, newStatus, raisonAnnulation, notifierClientActif) {
    if (!state) return null;
    const order = state.orders.filter((o) => o.id === Number(orderId))[0];
    if (!order) return null;
    const oldStatus = order.statut;
    applyStatusChange(order, newStatus, raisonAnnulation);
    if (notifierClientActif && oldStatus !== newStatus) {
      notifierChangementStatutCommande(order, newStatus).catch((erreur) =>
        console.error("[" + merchantKey + "] Echec de la notification client (changement de statut " + newStatus + ") :", erreur)
      );
    }
    return order;
  }

  // Etape 49 : correction du telephone / de l'adresse d'une commande depuis /admin. Valide cote serveur
  // (jamais de confiance au navigateur) : telephone au format camerounais attendu, adresse <= 200 caracteres.
  function updateOrderContact(orderId, champs) {
    if (!state) return { erreur: "introuvable" };
    const order = state.orders.filter((o) => o.id === Number(orderId))[0];
    if (!order || order.source === "simulateur") return { erreur: "introuvable" };
    if (order.source === "pos") return { erreur: "Une vente en caisse n'a ni téléphone ni adresse à corriger." };
    const nouveauTel = champs && champs.telephone != null ? String(champs.telephone).trim() : null;
    const nouvelleAdresse = champs && champs.adresse != null ? String(champs.adresse).trim() : null;
    if (nouveauTel === null && nouvelleAdresse === null) return { erreur: "Aucune modification fournie." };
    const telNormalise = nouveauTel === null ? null : nouveauTel.replace(/[\s.-]/g, "");
    if (telNormalise !== null && !/^(\+?237)?[62]\d{7,8}$/.test(telNormalise)) {
      return { erreur: "Numéro de téléphone invalide (exemple : 6xxxxxxxx)." };
    }
    if (nouvelleAdresse !== null) {
      if (order.modeLivraison === "retrait") return { erreur: "L'adresse d'une commande en retrait ne se modifie pas." };
      if (nouvelleAdresse.replace(/[,\-\s]/g, "").length <= 3) return { erreur: "Adresse trop courte." };
      if (nouvelleAdresse.length > 200) return { erreur: "Adresse trop longue (200 caractères maximum)." };
    }
    if (telNormalise !== null) order.telephone = telNormalise;
    if (nouvelleAdresse !== null) order.adresse = nouvelleAdresse;
    order.coordonneesCorrigeesLe = new Date().toISOString();
    saveState();
    return { order };
  }

  // Lit une commande par id sans la modifier - utilise par server.js pour connaitre son statut AVANT un
  // appel a updateOrderStatus (celui-ci ne renvoie que la commande APRES changement), afin de savoir si le
  // statut vient reellement de basculer vers "Confirmee"/"Annulee" (voir le pont IzyFacture, izyfacture.js).
  function getOrderById(orderId) {
    if (!state) return null;
    return state.orders.find((o) => o.id === Number(orderId)) || null;
  }

  // ---------------- Caisse POS (29 septembre 2026) ----------------
  // Encaissement en boutique physique depuis /admin (voir POST /api/:id/pos/vente dans server.js, reserve
  // au role employe "caisse" + option payante superadmin "optionCaissePos") - decremente le MEME stock que
  // le bot WhatsApp, PAS un stock separe : une vente comptoir et une commande WhatsApp se disputent
  // honnetement les memes pieces (voir virtualStock ci-dessus, utilise ici pour verifier la disponibilite
  // AVANT de vendre, en tenant compte des commandes WhatsApp deja engagees Confirmee/Commandee/Expediee).
  //
  // Contrairement a une commande WhatsApp (qui nait "Nouvelle" et suit un vrai cycle de statuts), une vente
  // comptoir est immediate : le client paie et repart avec l'article sur-le-champ. Elle est donc creee
  // DIRECTEMENT au statut "Livrée", ce qui decremente reellement stockReel des la creation (meme ligne que
  // applyStatusChange plus haut pour la transition Livrée), pas seulement une reservation. Une annulation
  // ulterieure (erreur de caisse) passe par le meme PUT .../commandes/:id/statut que toute autre commande -
  // applyStatusChange restaure alors stockReel automatiquement (branche "oldStatus === Livrée" existante).
  //
  // ---------------- Session de caisse : ouverture/fermeture + billetage (29 septembre 2026) ----------------
  // Chaque marchand definit SES propres reglages (coupures manipulees, seuil de tolerance sur l'ecart, un
  // seul tiroir a la fois ou plusieurs simultanes) plutot que des valeurs imposees - voir configCaisse().
  // Jamais mute directement : toujours passer par updateSettings({ caisse: {...} }) cote appelant (server.js).
  function configCaisse() {
    if (!state) return Object.assign({}, CONFIG_CAISSE_PAR_DEFAUT, { coupures: COUPURES_CAISSE_PAR_DEFAUT.slice() });
    if (!state.settings.caisse) state.settings.caisse = Object.assign({}, CONFIG_CAISSE_PAR_DEFAUT, { coupures: COUPURES_CAISSE_PAR_DEFAUT.slice() });
    return state.settings.caisse;
  }

  // Additionne un billetage ({ "10000": 2, "500": 3, ... } - cle = coupure FCFA en chaine, valeur = quantite
  // comptee) en un montant total. Renvoie null si le billetage est invalide (quantite non entiere/negative),
  // pour distinguer explicitement "0 FCFA compte" (billetage vide, valide) d'un billetage malformé.
  function totalBilletage(billetage) {
    if (!billetage || typeof billetage !== "object") return null;
    let total = 0;
    for (const cle in billetage) {
      const coupure = Number(cle);
      const quantite = Number(billetage[cle]);
      if (!Number.isFinite(coupure) || coupure <= 0) continue;
      if (!Number.isInteger(quantite) || quantite < 0) return null;
      total += coupure * quantite;
    }
    return total;
  }

  // Session de caisse actuellement ouverte et utilisable par CE caissier : en mode "un seul tiroir a la
  // fois" (sessionUnique), n'importe quelle session ouverte compte (peu importe qui l'a ouverte) - en mode
  // multi-tiroirs, seule la propre session de ce caissier compte (deux caissiers peuvent vendre en meme
  // temps, chacun sur son propre tiroir).
  function sessionCaisseOuverte(caissier) {
    if (!state) return null;
    const cfg = configCaisse();
    return state.caisseSessions.find((s) => s.statut === "ouverte" && (cfg.sessionUnique || s.caissier === caissier)) || null;
  }

  // Etape 93 : session de ce caissier qui couvrait un instant donne (ouverte, ou fermee apres cet instant) ; null si aucune.
  function sessionPourDate(caissier, dateISO) {
    if (!state) return null;
    const t = new Date(dateISO).getTime();
    if (isNaN(t)) return null;
    const candidates = state.caisseSessions.filter((s) => s.caissier === (caissier || null) && new Date(s.dateOuverture).getTime() <= t + 60000 && (s.statut === "ouverte" || (s.dateFermeture && t <= new Date(s.dateFermeture).getTime() + 60000)));
    return candidates.sort((a, b) => new Date(b.dateOuverture) - new Date(a.dateOuverture))[0] || null;
  }

  function ouvrirSessionCaisse({ caissier, billetage }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const fondInitial = totalBilletage(billetage);
    if (fondInitial === null) return { erreur: "Billetage invalide (quantités attendues : nombres entiers positifs ou nuls par coupure)." };
    const dejaOuverte = sessionCaisseOuverte(caissier);
    if (dejaOuverte) {
      const cfg = configCaisse();
      return { erreur: cfg.sessionUnique
        ? "Une session de caisse est déjà ouverte (par " + (dejaOuverte.caissier || "un autre caissier") + "). Elle doit être fermée avant d'en ouvrir une nouvelle."
        : "Vous avez déjà une session de caisse ouverte." };
    }
    const session = {
      id: state.nextCaisseSessionId++,
      caissier: caissier || null,
      dateOuverture: new Date().toISOString(),
      billetageOuverture: billetage,
      fondInitial,
      statut: "ouverte",
      dateFermeture: null,
      fermePar: null,
      billetageFermeture: null,
      montantCompte: null,
      totalVentesEspeces: null,
      montantTheorique: null,
      ecart: null,
      raisonEcart: null
    };
    state.caisseSessions.push(session);
    saveState();
    return { session };
  }

  function fermerSessionCaisse({ sessionId, caissier, billetageFermeture, raisonEcart }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const session = state.caisseSessions.find((s) => s.id === Number(sessionId) && s.statut === "ouverte");
    if (!session) return { erreur: "Session de caisse introuvable ou déjà fermée." };
    const montantCompte = totalBilletage(billetageFermeture);
    if (montantCompte === null) return { erreur: "Billetage invalide (quantités attendues : nombres entiers positifs ou nuls par coupure)." };

    // Le total theorique ne compte QUE les ventes especes rattachees a CETTE session precise
    // (sessionCaisseId, tague par creerVentePos ci-dessous) - jamais une simple fenetre de dates, pour
    // rester juste meme si plusieurs sessions se chevauchent (mode multi-tiroirs).
    const totalVentesEspeces = state.orders
      .filter((o) => o.sessionCaisseId === session.id)
      .reduce((s, o) => s + paiementsLib.partEspeces(o), 0); // Etape 88 : seule la part en especes d'une vente (mixte comprise) entre dans le tiroir
    // Etape 87 : les remboursements en especes faits depuis CE tiroir (retours en caisse) sortent du theorique. 0 sans retour : calcul inchange.
    const retoursEspeces = state.orders.reduce((somme, o) => somme + (o.retours || []).filter((r) => r.sessionCaisseId === session.id && r.modeRemboursement === "especes").reduce((x, r) => x + ((r.montant || 0) - (r.reductionCreance || 0)), 0), 0);
    // Etape 90 : reglements de dettes encaisses en especes dans CETTE session (entrees), moins ceux annules/rembourses depuis CE tiroir (sorties).
    const reglementsEspeces = (state.reglementsClients || []).filter((r) => r.mode === "especes" && r.sessionCaisseId === session.id).reduce((x, r) => x + r.montant, 0)
      - (state.reglementsClients || []).filter((r) => r.mode === "especes" && r.annulation && r.annulation.sessionCaisseId === session.id).reduce((x, r) => x + r.montant, 0);
    const montantTheorique = session.fondInitial + totalVentesEspeces - retoursEspeces + reglementsEspeces;
    const ecart = montantCompte - montantTheorique;
    const cfg = configCaisse();
    const raisonNettoyee = (raisonEcart || "").toString().trim();
    if (Math.abs(ecart) > cfg.seuilEcart && !raisonNettoyee) {
      return { erreur: "Cet écart de caisse (" + ecart + " FCFA) dépasse le seuil autorisé (" + cfg.seuilEcart + " FCFA) : une raison est requise pour clôturer." };
    }

    session.statut = "fermee";
    session.dateFermeture = new Date().toISOString();
    session.fermePar = caissier || null;
    session.billetageFermeture = billetageFermeture;
    session.montantCompte = montantCompte;
    session.totalVentesEspeces = totalVentesEspeces;
    if (retoursEspeces) session.retoursEspeces = retoursEspeces;
    if (reglementsEspeces) session.reglementsEspeces = reglementsEspeces;
    session.montantTheorique = montantTheorique;
    session.ecart = ecart;
    session.raisonEcart = raisonNettoyee || null;
    saveState();
    return { session };
  }

  function getSessionsCaisse() {
    if (!state) return [];
    return state.caisseSessions.slice().sort((a, b) => new Date(b.dateOuverture) - new Date(a.dateOuverture));
  }

  function getSessionCaisseActive(caissier) {
    return sessionCaisseOuverte(caissier);
  }

  function getConfigCaisse() {
    return configCaisse();
  }

  // Validation de TOUTES les lignes AVANT de toucher au moindre stock, pour que la vente reste atomique :
  // jamais un article decompte puis un autre refuse en cours de route.
  function creerVentePos({ lignes, modePaiement, referencePaiement, caissier, remiseGlobale, motifRemise, verifierRemise, grossisteId, methodeGros, paiements, montantRecu, clientId, credit, cle, horsLigne, regularisation }) {
    if (!state) return { erreur: "Marchand introuvable." };
    // Etape 91 : cle d'idempotence (UUID genere par la caisse). Une vente deja enregistree avec la meme cle est RENVOYEE telle quelle, sans second
    // decompte de stock : couvre la double validation, la reponse perdue (coupure reseau) et la synchronisation d'une vente hors ligne deja passee.
    let cleVente = null;
    if (cle !== undefined && cle !== null && cle !== "") {
      cleVente = String(cle);
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(cleVente)) return { erreur: "Clé de vente invalide." };
      const deja = state.ventesCles && state.ventesCles[cleVente];
      if (deja) { const o = state.orders.filter((x) => x.id === deja.id)[0]; if (o) return { order: o, deja: true }; }
    }
    // Vente saisie hors ligne : la vente a DEJA eu lieu en boutique (stock physique sorti, client servi, prix annonce). Le serveur l'enregistre donc
    // meme si le stock ou le prix ont change entre-temps, et SIGNALE l'ecart (commande.horsLigne) au lieu de la refuser. Aucune remise, aucun credit,
    // aucun client, aucun prix de gros hors ligne : seules des ventes simples sont mises en file.
    let hl = null;
    if (horsLigne) {
      if (remiseGlobale || credit || (clientId !== undefined && clientId !== null && clientId !== "") || grossisteId) return { erreur: "Une vente hors ligne ne peut comporter ni remise, ni crédit, ni client, ni prix de gros." };
      let saisie = new Date(horsLigne.saisieLe), corrigee = false;
      const maintenant = Date.now();
      const fenetreJours = regularisation ? 60 : 14; // Etape 93 : une regularisation (vente perdue) peut remonter plus loin qu'une synchronisation normale
      if (isNaN(saisie.getTime()) || saisie.getTime() < maintenant - fenetreJours * 86400000 || saisie.getTime() > maintenant + 10 * 60000) { saisie = new Date(maintenant); corrigee = true; }
      hl = { saisieLe: saisie.toISOString(), synchroLe: new Date(maintenant).toISOString(), saisiPar: typeof horsLigne.saisiPar === "string" ? horsLigne.saisiPar.slice(0, 80) : null,
        appareil: typeof horsLigne.appareil === "string" ? horsLigne.appareil.slice(0, 40) : null, numeroLocal: typeof horsLigne.numeroLocal === "string" ? horsLigne.numeroLocal.slice(0, 20) : null,
        dateCorrigee: corrigee || undefined, stockInsuffisant: [], ecartsPrix: [] };
    }
    let grossisteVente = null;
    if (grossisteId) {
      if (!grosActif() || !venteGros.assurer(state.gros).caisse.identification) return { erreur: "La vente en gros n'est pas activée pour ce marchand.", statut: 403 };
      grossisteVente = venteGros.assurer(state.gros).grossistes.filter((x) => x.id === grossisteId && x.actif !== false)[0];
      if (!grossisteVente) return { erreur: "Grossiste introuvable ou désactivé." };
    }
    if (!Array.isArray(lignes) || !lignes.length) return { erreur: "Aucun article dans la vente." };
    // Etape 88 : « paiements » (liste) remplace modePaiement/referencePaiement et permet le paiement mixte + le rendu de monnaie ; il est
    // valide plus bas, une fois le total net connu (apres remises) et AVANT tout decompte de stock.
    const paiementsSaisis = Array.isArray(paiements) && paiements.length ? paiements : null;
    if (!credit && !paiementsSaisis && MODES_PAIEMENT_POS_VALIDES.indexOf(modePaiement) === -1) {
      return { erreur: "Mode de paiement invalide (attendu : " + MODES_PAIEMENT_POS_VALIDES.join("/") + ")." };
    }
    // Aucune vente sans caisse ouverte (29 sept 2026) : force la discipline du billetage avant d'encaisser -
    // voir ouvrirSessionCaisse ci-dessus. La commande cree ci-dessous est rattachee a CETTE session precise
    // (sessionCaisseId), pour que la fermeture puisse calculer un total theorique juste meme si plusieurs
    // sessions se chevauchent (mode multi-tiroirs).
    // Etape 93 : une REGULARISATION (vente perdue, saisie apres coup par le proprietaire) se rattache a la session de ce caissier qui couvrait la date de la vente
    // (ouverte ou deja fermee) ; sans session correspondante, elle n'entre dans aucun tiroir (sessionCaisseId = null) mais reste dans les ventes et le stock.
    const sessionActive = regularisation ? sessionPourDate(caissier, hl ? hl.saisieLe : new Date().toISOString()) : sessionCaisseOuverte(caissier);
    if (!sessionActive && !regularisation) {
      return { erreur: "Aucune session de caisse ouverte. Merci d'ouvrir la caisse (billetage) avant d'encaisser.", statut: hl ? 409 : undefined, code: hl ? "session_fermee" : undefined };
    }
    // La reference de paiement (ex. code de confirmation Orange Money/MTN MoMo reçu par le MARCHAND sur son
    // propre telephone, numero de cheque, etc.) est obligatoire pour tout mode autre que "especes" (29 sept 2026).
    const referenceNettoyee = (referencePaiement || "").toString().trim();
    if (!credit && !paiementsSaisis && modePaiement !== "especes" && !referenceNettoyee) {
      return { erreur: "La référence de paiement est obligatoire pour ce mode de paiement." };
    }

    const items = [];
    for (const ligne of lignes) {
      const p = state.catalog.filter((x) => x.id === (ligne && ligne.productId))[0];
      const v = p ? p.variantes.filter((vv) => vv.couleur === ligne.couleur && vv.taille === ligne.taille)[0] : null;
      if (!p || !v) return { erreur: "Article introuvable (" + ((ligne && ligne.productId) || "?") + ")." };
      // Etape 102 : un article cree par synchronisation sans prix de vente reste invendable tant que le prix n'est pas saisi dans CE point.
      if (v.prixADefinir === true) return { erreur: "Le prix de vente de \"" + p.nom + "\" (" + joindreVariante(" ", v.couleur, v.taille) + ") n'est pas encore défini dans ce point de vente.", code: "prix_a_definir" };
      // Etape 87 : un article marque « vente decimale » (au kilo, au metre...) accepte une quantite au millieme (0.250) ; tout autre
      // article exige un nombre ENTIER (comportement historique, desormais strict). Le montant d'une ligne est arrondi au FCFA.
      const decimal = p.venteDecimale === true;
      let quantite = Number(ligne.quantite);
      if (!Number.isFinite(quantite)) quantite = 0;
      if (decimal) quantite = arrondi3(quantite);
      if (decimal ? quantite < 0.001 : (!Number.isInteger(quantite) || quantite < 1)) return { erreur: "Quantité invalide pour \"" + p.nom + "\"." };
      const disponible = virtualStock(p.id, v);
      if (hl && quantite > disponible) hl.stockInsuffisant.push({ produit: p.nom, couleur: v.couleur, taille: v.taille, manque: arrondi3(quantite - Math.max(0, disponible)) });
      else if (quantite > disponible) {
        return { erreur: "Stock insuffisant pour \"" + p.nom + "\" (" + joindreVariante(" ", v.couleur, v.taille) + ") : " + disponible + " disponible(s)." };
      }
      // Etape 91 : hors ligne, le prix annonce au client (catalogue en cache) est conserve ; l'ecart avec le prix actuel est signale, jamais corrige en silence.
      let prixLigne = v.prix;
      if (hl && ligne.prixUnitaire !== undefined && ligne.prixUnitaire !== null) {
        const pu = Number(ligne.prixUnitaire);
        if (!Number.isFinite(pu) || pu < 0 || pu > 100000000) return { erreur: "Prix invalide pour \"" + p.nom + "\"." };
        prixLigne = Math.round(pu);
        if (prixLigne !== v.prix) hl.ecartsPrix.push({ produit: p.nom, couleur: v.couleur, taille: v.taille, vendu: prixLigne, actuel: v.prix });
      }
      items.push({ productId: p.id, produit: p.nom, couleur: v.couleur, taille: v.taille, quantite, unite: p.unite && p.unite !== "piece" ? p.unite : undefined, prixUnitaire: prixLigne, prix: Math.round(prixLigne * quantite), _variant: v, _remise: ligne.remise });
    }

    // Etape 78 : prix de gros (grille du marchand) calcules cote serveur ; un grossiste identifie n'a aucun minimum.
    if (grosOperationnel() && !hl) {
      const rg = venteGros.tarifer(state.gros, items.map((it) => ({ productId: it.productId, taille: it.taille, prixDetail: it.prixUnitaire, quantite: it.quantite })), !!grossisteVente, venteGros.assurer(state.gros).caisse.paliers);
      items.forEach((it, i) => {
        if (rg.appliques[i]) { it.prixDetail = it.prixUnitaire; it.prixUnitaire = rg.prix[i]; it.prix = Math.round(rg.prix[i] * it.quantite); it.gros = true; }
      });
    }
    // Remises (Etape 59) : calculees AVANT de toucher au stock. Le net de la vente reste le seul montant
    // qui compte ailleurs (rapports, journal comptable) ; le brut et le detail des remises sont conserves.
    const calcul = remisesLib.appliquer(items.map((it) => ({ brut: Math.round(it.prixUnitaire * it.quantite), remise: it._remise })), remiseGlobale);
    if (calcul.erreur) return { erreur: calcul.erreur };
    let motifNettoye = null;
    if (calcul.remiseTotale > 0) {
      motifNettoye = remisesLib.motifValide(motifRemise);
      if (!motifNettoye) return { erreur: "Indiquez le motif de la remise." };
      const refus = typeof verifierRemise === "function" ? verifierRemise({ pourcentEffectif: calcul.pourcentEffectif, montant: calcul.remiseTotale }) : null;
      if (refus) return { erreur: refus.erreur, statut: refus.statut || 403 };
    }
    items.forEach((it, i) => { it.prixBrut = calcul.lignes[i].brut; it.remiseLigne = calcul.lignes[i].remiseLigne; it.prix = calcul.lignes[i].final; });

    // Etape 90 : client rattache a la vente (historique d'achats) et part VENDUE A CREDIT, validees contre le total NET avant tout decompte de stock.
    let clientVente = null, montantCredit = 0;
    if (clientId !== undefined && clientId !== null && clientId !== "") {
      clientVente = clientPos(clientId);
      if (!clientVente) return { erreur: "Client introuvable." };
      if (clientVente.actif === false) return { erreur: "Ce client est désactivé." };
    }
    if (credit) {
      if (!clientVente) return { erreur: "Une vente à crédit exige un client." };
      montantCredit = Number(credit.montant);
      if (!Number.isInteger(montantCredit) || montantCredit <= 0) return { erreur: "Le montant à crédit doit être un entier supérieur à 0." };
      if (montantCredit > calcul.total) return { erreur: "Le montant à crédit (" + montantCredit + " FCFA) dépasse le total de la vente (" + calcul.total + " FCFA)." };
      const dette = soldeClientPos(clientVente.id), plafondClient = Number(clientVente.plafond) || 0;
      if (dette + montantCredit > plafondClient) return { erreur: "Plafond de crédit dépassé pour " + clientVente.nom + " : dette actuelle " + Math.max(0, dette) + " FCFA, plafond " + plafondClient + " FCFA." + (plafondClient === 0 ? " Le propriétaire doit d'abord fixer un plafond à ce client." : "") };
    }
    // Etape 88 : paiement(s) valide(s) contre le total NET, toujours avant de toucher au stock (vente atomique).
    let paiementFinal = null; // { mode, reference, paiements?, recu?, rendu? }
    if (credit) {
      // Etape 90 : la part payee comptant (« paiements ») se valide contre total - credit ; vente entierement a credit = aucun paiement, mode « credit ».
      const aPayerMaintenant = calcul.total - montantCredit;
      if (aPayerMaintenant > 0) {
        if (!paiementsSaisis) return { erreur: "Indiquez le paiement de la part réglée comptant (" + aPayerMaintenant + " FCFA)." };
        const npc = paiementsLib.normaliser(paiementsSaisis, aPayerMaintenant);
        if (npc.erreur) return { erreur: npc.erreur };
        paiementFinal = { mode: "mixte", reference: null, paiements: npc.paiements };
      } else {
        if (paiementsSaisis) return { erreur: "Vente entièrement à crédit : aucun paiement à saisir." };
        paiementFinal = { mode: "credit", reference: null, paiements: [] };
      }
    } else if (paiementsSaisis) {
      const np = paiementsLib.normaliser(paiementsSaisis, calcul.total);
      if (np.erreur) return { erreur: np.erreur };
      if (np.paiements.length === 1) {
        const un = np.paiements[0];
        paiementFinal = { mode: un.mode, reference: un.reference, recu: un.mode === "especes" ? np.recu : undefined, rendu: un.mode === "especes" ? np.rendu : undefined };
      } else {
        paiementFinal = { mode: "mixte", reference: null, paiements: np.paiements };
      }
    } else if (modePaiement === "especes" && montantRecu !== undefined && montantRecu !== null && montantRecu !== "") {
      const recu = Number(montantRecu);
      if (!Number.isInteger(recu) || recu < calcul.total) return { erreur: "Le montant reçu (" + montantRecu + ") est inférieur au total de la vente (" + calcul.total + " FCFA)." };
      paiementFinal = { mode: "especes", reference: null, recu, rendu: recu - calcul.total };
    } else {
      paiementFinal = { mode: modePaiement, reference: modePaiement === "especes" ? null : referenceNettoyee };
    }

    // Decremente reellement le stock, seulement maintenant que TOUTES les lignes ci-dessus sont validees.
    items.forEach((it) => { const avantVente = it._variant.stockReel; it._variant.stockReel = Math.max(0, arrondi3(it._variant.stockReel - it.quantite)); noterMouvement(it.productId, it._variant, "vente", avantVente); });

    const itemsPublics = items.map((it) => ({ productId: it.productId, produit: it.produit, couleur: it.couleur, taille: it.taille, quantite: it.quantite, unite: it.unite, prixUnitaire: it.prixUnitaire, prixBrut: it.prixBrut, remiseLigne: it.remiseLigne, prix: it.prix, prixDetail: it.gros ? it.prixDetail : undefined }));
    const order = {
      id: state.nextId++,
      dateISO: hl ? hl.saisieLe : new Date().toISOString(),
      items: itemsPublics,
      prix: calcul.total,
      prixBrut: calcul.brutTotal,
      remise: calcul.remiseTotale > 0 ? { montant: calcul.remiseTotale, pourcentEffectif: calcul.pourcentEffectif, lignes: calcul.remiseLignes, globale: calcul.remiseGlobale, motif: motifNettoye, accordePar: caissier || null } : null,
      telephone: null,
      adresse: null,
      modeLivraison: "sur_place",
      statut: "Livrée",
      raisonAnnulation: null,
      source: "pos",
      sessionCaisseId: sessionActive ? sessionActive.id : null,
      fromWhatsapp: null,
      langue: "fr",
      modePaiement: paiementFinal.mode,
      referencePaiement: paiementFinal.reference,
      caissier: caissier || null,
      izyfactureStatut: null,
      izyfactureFactureId: null,
      izyfactureNumero: null,
      izyfactureUrlVerification: null,
      izyfactureErreur: null,
      izyfactureAvoirNumero: null,
      izyfactureFactureStatut: null,
      izyfactureSolde: null,
      izyfactureRecuNumero: null,
      izyfacturePaiements: []
    };
    if (regularisation) order.regularisation = { motif: regularisation.motif, par: regularisation.par || null, creeLe: new Date().toISOString(), caissier: caissier || null };
    if (hl) { if (!hl.stockInsuffisant.length) delete hl.stockInsuffisant; if (!hl.ecartsPrix.length) delete hl.ecartsPrix; order.horsLigne = hl; }
    if (paiementFinal.paiements) order.paiements = paiementFinal.paiements;
    if (paiementFinal.recu !== undefined) { order.montantRecu = paiementFinal.recu; order.rendu = paiementFinal.rendu; }
    if (clientVente) { order.clientId = clientVente.id; order.clientNom = clientVente.nom; }
    if (montantCredit > 0) {
      const delai = getConfigCredit().delaiJours;
      order.creance = { clientId: clientVente.id, montant: montantCredit, regle: 0, reduit: 0, echeance: delai > 0 ? dateJourCameroun(delai) : null };
    }
    // Etape 90 : cout FIGE de la vente (marge), garde hors de la commande ; ligne sans prix d'achat = null (non comptee dans la marge).
    const coutsLignes = items.map((it) => { const c = it._variant && it._variant.prixAchat; return c !== undefined && c !== null && c !== "" && Number.isFinite(Number(c)) && Number(c) >= 0 ? Number(c) : null; });
    if (coutsLignes.some((x) => x !== null)) { if (!state.coutsVentes) state.coutsVentes = {}; state.coutsVentes[order.id] = { lignes: coutsLignes }; }
    if (grossisteVente) order.grossiste = { id: grossisteVente.id, nom: grossisteVente.nom, methode: methodeGros || "caisse" };
    if (items.some((x) => x.gros)) {
      order.venteGros = true;
      order.economieGros = Math.round(items.reduce((sm, x) => sm + (x.gros ? (x.prixDetail - x.prixUnitaire) * x.quantite : 0), 0));
    }
    state.orders.push(order);
    if (cleVente) {
      if (!state.ventesCles) state.ventesCles = {};
      state.ventesCles[cleVente] = { id: order.id, t: Date.now() };
      // Purge : les cles de plus de 60 jours n'ont plus de raison d'etre rejouees.
      const limite = Date.now() - 60 * 86400000;
      Object.keys(state.ventesCles).forEach((k) => { if (state.ventesCles[k].t < limite) delete state.ventesCles[k]; });
    }
    saveState();
    return { order };
  }


  // ---------------- Etape 87 : retours / remboursements depuis la Caisse ----------------
  // Un retour est rattache a la VENTE d'origine (order.retours) : l'article est remis en stock (meme stock que le robot), le montant
  // rembourse est proportionnel a ce que le client a reellement paye (remises comprises, le dernier retour d'une ligne solde exactement),
  // et le remboursement sort du tiroir de la session OUVERTE (modeRemboursement "especes" : voir fermerSessionCaisse). La vente d'origine
  // n'est jamais modifiee (ni son montant, ni sa date) : un jour deja cloture ne change donc pas.
  function creerRetourPos({ orderId, lignes, modeRemboursement, referenceRemboursement, motif, caissier }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const order = state.orders.filter((o) => o.id === Number(orderId))[0];
    if (!order || order.source !== "pos") return { erreur: "Vente de caisse introuvable.", statut: 404 };
    if (order.statut !== "Livrée") return { erreur: "Cette vente est annulée : aucun retour possible." };
    const sessionActive = sessionCaisseOuverte(caissier);
    if (!sessionActive) return { erreur: "Aucune session de caisse ouverte. Merci d'ouvrir la caisse avant un remboursement." };
    // Etape 90 : sur une vente a credit, le retour REDUIT D'ABORD la dette restante ; seul le surplus est rembourse en argent (mode alors requis).
    const reference = (referenceRemboursement || "").toString().trim();
    if (!order.creance) {
      if (MODES_PAIEMENT_POS_VALIDES.indexOf(modeRemboursement) === -1) return { erreur: "Mode de remboursement invalide (attendu : " + MODES_PAIEMENT_POS_VALIDES.join("/") + ")." };
      if (modeRemboursement !== "especes" && !reference) return { erreur: "La référence du remboursement est obligatoire pour ce mode." };
    }
    const motifNet = (motif || "").toString().trim().slice(0, 200);
    if (!motifNet) return { erreur: "Indiquez le motif du retour." };
    if (!Array.isArray(lignes) || !lignes.length) return { erreur: "Aucun article à retourner." };
    const vus = {};
    const detail = [];
    for (const l of lignes) {
      const idx = Number(l && l.index);
      const it = Number.isInteger(idx) ? (order.items || [])[idx] : null;
      if (!it) return { erreur: "Ligne de vente introuvable." };
      if (vus[idx]) return { erreur: "Une même ligne ne peut figurer qu'une fois." };
      vus[idx] = true;
      const vendue = Number(it.quantite) || 0;
      const entier = Number.isInteger(vendue);
      let q = Number(l.quantite);
      if (!Number.isFinite(q)) q = 0;
      if (!entier) q = arrondi3(q);
      if (entier ? (!Number.isInteger(q) || q < 1) : q < 0.001) return { erreur: "Quantité de retour invalide pour \"" + it.produit + "\"." };
      const deja = quantiteRetourneeLigne(order, idx);
      const restante = arrondi3(vendue - deja);
      if (q > restante) return { erreur: "Retour trop important pour \"" + it.produit + "\" : " + restante + " restant(s) à retourner." };
      const reste = arrondi3(deja + q) === arrondi3(vendue);
      const montant = reste ? Math.max(0, (Number(it.prix) || 0) - montantRembourseLigne(order, idx)) : Math.round((Number(it.prix) || 0) * q / vendue);
      detail.push({ index: idx, productId: it.productId, produit: it.produit, couleur: it.couleur, taille: it.taille, quantite: q, unite: it.unite, montant });
    }
    const montantRetour = detail.reduce((x, d) => x + d.montant, 0);
    let reductionCreance = 0;
    if (order.creance) {
      reductionCreance = Math.min(resteCreance(order), montantRetour);
      if (montantRetour - reductionCreance > 0) {
        if (MODES_PAIEMENT_POS_VALIDES.indexOf(modeRemboursement) === -1) return { erreur: "Une partie du retour (" + (montantRetour - reductionCreance) + " FCFA) est à rembourser : indiquez le mode de remboursement (" + MODES_PAIEMENT_POS_VALIDES.join("/") + ")." };
        if (modeRemboursement !== "especes" && !reference) return { erreur: "La référence du remboursement est obligatoire pour ce mode." };
      }
    }
    const modeRetour = montantRetour - reductionCreance > 0 || !order.creance ? modeRemboursement : "credit";
    detail.forEach((d) => {
      const v = findVariant(d.productId, d.couleur, d.taille);
      if (v && estPlat(state.catalog.filter((x) => x.id === d.productId)[0])) { /* Etape 104 : pas de stock a remettre pour un plat a la commande */ } else if (v) { const avantRetour = v.stockReel; v.stockReel = arrondi3(v.stockReel + d.quantite); noterMouvement(d.productId, v, "retour", avantRetour); } else d.sansRemiseEnStock = true; // article supprime du catalogue depuis la vente
    });
    if (reductionCreance > 0) order.creance.reduit = (Number(order.creance.reduit) || 0) + reductionCreance;
    const retour = {
      id: (order.retours || []).length + 1,
      dateISO: new Date().toISOString(),
      caissier: caissier || null,
      sessionCaisseId: sessionActive.id,
      motif: motifNet,
      modeRemboursement: modeRetour,
      referenceRemboursement: modeRetour === "especes" || modeRetour === "credit" ? null : reference,
      lignes: detail,
      montant: montantRetour
    };
    if (reductionCreance > 0) retour.reductionCreance = reductionCreance;
    if (!Array.isArray(order.retours)) order.retours = [];
    order.retours.push(retour);
    saveState();
    return { order, retour };
  }

  // ---------------- Etape 88 : ventes en attente de la Caisse ----------------
  // Un panier mis en attente ne reserve AUCUN stock et ne cree AUCUNE commande : il est simplement range (articles, quantites, remise
  // saisie, libelle libre : « Mme Ngo », « table 4 »...). A la reprise il retourne dans le panier du caissier, qui est revalide comme
  // une vente normale (stock, prix, remise) : un prix ou un stock modifie entre-temps est donc toujours pris en compte.
  const ATTENTE_MAX = 30, ATTENTE_LIGNES_MAX = 100;
  function ventesAttentePour(caissier, voirTout) {
    return state.ventesAttente.filter((v) => voirTout || v.caissier === (caissier || null));
  }
  function listerVentesAttente({ caissier, voirTout }) {
    if (!state) return [];
    return ventesAttentePour(caissier, voirTout).slice().sort((a, b) => (a.dateISO < b.dateISO ? 1 : -1)).map((v) => ({
      id: v.id, libelle: v.libelle, caissier: v.caissier, dateISO: v.dateISO, nbArticles: v.lignes.reduce((s, l) => s + (Number(l.quantite) || 0), 0), nbLignes: v.lignes.length
    }));
  }
  function mettreVenteEnAttente({ lignes, libelle, remiseGlobale, motifRemise, caissier }) {
    if (!state) return { erreur: "Marchand introuvable." };
    if (!Array.isArray(lignes) || !lignes.length) return { erreur: "Le panier est vide : rien à mettre en attente." };
    if (lignes.length > ATTENTE_LIGNES_MAX) return { erreur: "Panier trop long pour être mis en attente." };
    if (state.ventesAttente.length >= ATTENTE_MAX) return { erreur: "Trop de ventes en attente (" + ATTENTE_MAX + " maximum) : reprenez ou supprimez-en avant d'en ajouter." };
    const propres = [];
    for (const l of lignes) {
      const p = state.catalog.filter((x) => x.id === (l && l.productId))[0];
      if (!p) return { erreur: "Article introuvable (" + ((l && l.productId) || "?") + ")." };
      const q = Number(l.quantite);
      if (!Number.isFinite(q) || q <= 0) return { erreur: "Quantité invalide pour \"" + p.nom + "\"." };
      const ligne = { productId: p.id, couleur: l.couleur === undefined ? null : l.couleur, taille: l.taille === undefined ? null : l.taille, quantite: arrondi3(q) };
      if (l.remise && typeof l.remise === "object") ligne.remise = l.remise;
      propres.push(ligne);
    }
    const entree = {
      id: state.nextAttenteId++, caissier: caissier || null, dateISO: new Date().toISOString(),
      libelle: (libelle || "").toString().trim().slice(0, 40) || ("Vente " + (state.nextAttenteId - 1)),
      lignes: propres, remiseGlobale: remiseGlobale || null, motifRemise: (motifRemise || "").toString().slice(0, 200) || null
    };
    state.ventesAttente.push(entree);
    saveState();
    return { vente: { id: entree.id, libelle: entree.libelle, dateISO: entree.dateISO } };
  }
  // Reprise : renvoie le panier ET le retire (une seule reprise possible, donc jamais deux caissiers sur le meme panier).
  function reprendreVenteAttente({ id, caissier, voirTout }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const i = state.ventesAttente.findIndex((v) => v.id === Number(id) && (voirTout || v.caissier === (caissier || null)));
    if (i === -1) return { erreur: "Vente en attente introuvable.", statut: 404 };
    const [v] = state.ventesAttente.splice(i, 1);
    saveState();
    return { vente: v };
  }
  function supprimerVenteAttente({ id, caissier, voirTout }) {
    const r = reprendreVenteAttente({ id, caissier, voirTout });
    return r.erreur ? r : { ok: true };
  }


  // ---------------- Etape 89 : mode restauration (bar, snack, restaurant) ----------------
  // Une ADDITION est ouverte par table et reste ouverte pendant le service : on y ajoute des articles, on les envoie au bar / a la cuisine
  // (bons), puis on l'encaisse en une ou plusieurs fois (addition partagee : chaque client paie ses articles). Le stock n'est decompte qu'a
  // l'encaissement, par creerVentePos (donc une vente de caisse normale : session, remises, paiement mixte, journal, rapport) ; en attendant, un
  // article ne peut pas etre commande au-dela du stock disponible (quantites deja engagees dans les additions ouvertes comprises).
  // Les postes (bar / cuisine) se deduisent de la CATEGORIE de l'article, reglee par le proprietaire : aucun champ de plus dans le catalogue.
  const POSTES_RESTAURATION = ["bar", "cuisine"];
  function configRestauration() {
    if (!state.restauration) state.restauration = { tables: [], categoriesPoste: {} };
    return state.restauration;
  }
  function definirConfigRestauration({ tables, categoriesPoste }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const cfg = configRestauration();
    if (tables !== undefined) {
      if (!Array.isArray(tables) || tables.length > 80) return { erreur: "Liste de tables invalide (80 maximum)." };
      const propres = [], vus = {};
      for (const brute of tables) {
        const nom = (brute && typeof brute === "object" ? brute.nom : brute || "").toString().trim().slice(0, 30);
        if (!nom) continue;
        const cle = nom.toLowerCase();
        if (vus[cle]) return { erreur: "Table en double : « " + nom + " »." };
        vus[cle] = true;
        propres.push({ nom });
      }
      // Une table qui porte une addition ouverte ne peut pas disparaitre de la liste.
      const manquantes = state.additions.filter((a) => !vus[a.table.toLowerCase()]);
      if (manquantes.length) return { erreur: "La table « " + manquantes[0].table + " » a une addition ouverte : encaissez-la ou transférez-la avant de la retirer." };
      cfg.tables = propres;
    }
    if (categoriesPoste !== undefined) {
      if (!categoriesPoste || typeof categoriesPoste !== "object" || Array.isArray(categoriesPoste)) return { erreur: "Réglage des postes invalide." };
      const sortie = {};
      Object.keys(categoriesPoste).forEach((cat) => {
        const poste = categoriesPoste[cat];
        if (POSTES_RESTAURATION.indexOf(poste) !== -1) sortie[String(cat).slice(0, 60)] = poste;
      });
      cfg.categoriesPoste = sortie;
    }
    saveState();
    return { config: cfg };
  }
  function getConfigRestauration() {
    if (!state) return { tables: [], categoriesPoste: {}, categories: [] };
    const cfg = configRestauration();
    const categories = Array.from(new Set(state.catalog.map((p) => p.cat || "").filter(Boolean))).sort();
    return { tables: cfg.tables.map((t) => ({ nom: t.nom })), categoriesPoste: Object.assign({}, cfg.categoriesPoste), categories };
  }
  function posteDe(productId) {
    const p = state.catalog.filter((x) => x.id === productId)[0];
    return (p && configRestauration().categoriesPoste[p.cat || ""]) || null;
  }
  function tableConnue(nom) {
    return configRestauration().tables.filter((t) => t.nom.toLowerCase() === String(nom || "").trim().toLowerCase())[0] || null;
  }
  function trouverAddition(id) { return state.additions.filter((a) => a.id === Number(id))[0] || null; }
  function libelleLigneAddition(l) {
    const p = state.catalog.filter((x) => x.id === l.productId)[0];
    return (p ? p.nom : l.produit || l.productId) + ((l.couleur || l.taille) ? " (" + [l.couleur, l.taille].filter(Boolean).join(" ") + ")" : "");
  }
  function ligneAdditionPublique(l, i) {
    const p = state.catalog.filter((x) => x.id === l.productId)[0];
    const v = p ? p.variantes.filter((x) => x.couleur === l.couleur && x.taille === l.taille)[0] : null;
    const prixUnitaire = v ? v.prix : 0;
    return { index: i, productId: l.productId, produit: libelleLigneAddition(l), couleur: l.couleur, taille: l.taille, quantite: l.quantite, envoyee: l.envoyee || 0, note: l.note || "", poste: posteDe(l.productId), unite: p && p.unite && p.unite !== "piece" ? p.unite : undefined, decimal: !!(p && p.venteDecimale), prixUnitaire, prix: Math.round(prixUnitaire * l.quantite), indisponible: !v, par: l.par || null };
  }
  function additionPublique(a) {
    const lignes = a.lignes.map(ligneAdditionPublique);
    return { id: a.id, table: a.table, serveur: a.serveur, couverts: a.couverts || null, dateOuverture: a.dateOuverture, lignes, total: lignes.reduce((s, l) => s + l.prix, 0), nbArticles: arrondi3(lignes.reduce((s, l) => s + l.quantite, 0)), nbNonEnvoyes: arrondi3(lignes.reduce((s, l) => s + Math.max(0, l.quantite - l.envoyee), 0)), annulations: (a.annulations || []).length };
  }
  function listerTablesRestauration() {
    if (!state) return { tables: [], hors: [] };
    const cfg = configRestauration();
    const par = {}; state.additions.forEach((a) => { par[a.table.toLowerCase()] = a; });
    const resume = (a) => { const d = additionPublique(a); return { id: d.id, serveur: d.serveur, dateOuverture: d.dateOuverture, total: d.total, nbArticles: d.nbArticles, nbNonEnvoyes: d.nbNonEnvoyes, couverts: d.couverts }; };
    return { tables: cfg.tables.map((t) => ({ nom: t.nom, addition: par[t.nom.toLowerCase()] ? resume(par[t.nom.toLowerCase()]) : null })) };
  }
  function getAddition(id) {
    if (!state) return { erreur: "Marchand introuvable." };
    const a = trouverAddition(id);
    return a ? { addition: additionPublique(a) } : { erreur: "Addition introuvable.", statut: 404 };
  }
  function ouvrirAddition({ table, serveur, couverts }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const t = tableConnue(table);
    if (!t) return { erreur: configRestauration().tables.length ? "Table inconnue." : "Aucune table n'est configurée : le propriétaire doit d'abord les définir." };
    const existante = state.additions.filter((a) => a.table.toLowerCase() === t.nom.toLowerCase())[0];
    if (existante) return { addition: additionPublique(existante), existante: true };
    const c = couverts === undefined || couverts === null || couverts === "" ? null : Number(couverts);
    if (c !== null && (!Number.isInteger(c) || c < 1 || c > 99)) return { erreur: "Nombre de couverts invalide." };
    const a = { id: state.nextAdditionId++, table: t.nom, serveur: serveur || null, couverts: c, dateOuverture: new Date().toISOString(), lignes: [], envois: [], annulations: [] };
    state.additions.push(a);
    saveState();
    return { addition: additionPublique(a), existante: false };
  }
  function quantiteEngagee(productId, couleur, taille, sauf) {
    return arrondi3(state.additions.reduce((s, a) => s + a.lignes.reduce((x, l) => x + (l !== sauf && l.productId === productId && l.couleur === couleur && l.taille === taille ? l.quantite : 0), 0), 0));
  }
  function ajouterLignesAddition({ id, ajouts, serveur }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const a = trouverAddition(id);
    if (!a) return { erreur: "Addition introuvable.", statut: 404 };
    if (!Array.isArray(ajouts) || !ajouts.length) return { erreur: "Aucun article à ajouter." };
    if (ajouts.length > 100) return { erreur: "Trop d'articles d'un coup." };
    // Validation de TOUT avant la moindre modification (ajout atomique). Les quantites d'un meme article demandees dans cet appel s'additionnent.
    const demandees = {};
    const prets = [];
    for (const aj of ajouts) {
      const p = state.catalog.filter((x) => x.id === (aj && aj.productId))[0];
      const v = p ? p.variantes.filter((x) => x.couleur === (aj.couleur === undefined || aj.couleur === null ? "" : aj.couleur) && x.taille === (aj.taille === undefined || aj.taille === null ? "" : aj.taille))[0] : null;
      if (!p || !v) return { erreur: "Article introuvable (" + ((aj && aj.productId) || "?") + ")." };
      const decimal = p.venteDecimale === true;
      let q = Number(aj.quantite); if (!Number.isFinite(q)) q = 0; if (decimal) q = arrondi3(q);
      if (decimal ? q < 0.001 : (!Number.isInteger(q) || q < 1)) return { erreur: "Quantité invalide pour \"" + p.nom + "\"." };
      const cle = p.id + "|" + v.couleur + "|" + v.taille;
      demandees[cle] = arrondi3((demandees[cle] || 0) + q);
      const dispo = virtualStock(p.id, v);
      if (!p.stockIllimite && !estPlat(p) && quantiteEngagee(p.id, v.couleur, v.taille) + demandees[cle] > dispo) {
        return { erreur: "Stock insuffisant pour \"" + p.nom + "\" : " + Math.max(0, arrondi3(dispo - quantiteEngagee(p.id, v.couleur, v.taille))) + " encore disponible(s) (hors commandes déjà en cours sur les tables)." };
      }
      prets.push({ productId: p.id, couleur: v.couleur, taille: v.taille, quantite: q, note: (aj.note || "").toString().trim().slice(0, 60) });
    }
    prets.forEach((n) => {
      const existante = a.lignes.filter((l) => l.productId === n.productId && l.couleur === n.couleur && l.taille === n.taille && (l.note || "") === n.note)[0];
      if (existante) existante.quantite = arrondi3(existante.quantite + n.quantite);
      else a.lignes.push({ productId: n.productId, couleur: n.couleur, taille: n.taille, quantite: n.quantite, envoyee: 0, note: n.note, par: serveur || null });
    });
    saveState();
    return { addition: additionPublique(a) };
  }
  // Retrait d'une partie ou de la totalite d'une ligne. La part NON encore envoyee se retire librement ; toucher a la part DEJA envoyee au bar ou a
  // la cuisine exige le droit de gestion + un motif, est tracee, et produit un bon d'annulation pour le poste concerne.
  function retirerLigneAddition({ id, index, quantite, motif, autorise, par }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const a = trouverAddition(id);
    if (!a) return { erreur: "Addition introuvable.", statut: 404 };
    const l = a.lignes[Number(index)];
    if (!l) return { erreur: "Ligne introuvable." };
    const entier = Number.isInteger(l.quantite);
    let q = quantite === undefined || quantite === null || quantite === "" ? l.quantite : Number(quantite);
    if (!Number.isFinite(q)) q = 0; if (!entier) q = arrondi3(q);
    if (entier ? (!Number.isInteger(q) || q < 1) : q < 0.001) return { erreur: "Quantité à retirer invalide." };
    if (q > l.quantite) return { erreur: "Quantité supérieure à celle de la ligne." };
    const libre = arrondi3(l.quantite - (l.envoyee || 0));
    const partEnvoyee = Math.max(0, arrondi3(q - libre));
    let bonAnnulation = null;
    if (partEnvoyee > 0) {
      if (!autorise) return { erreur: "Cet article a déjà été envoyé en préparation : seul le propriétaire, ou un employé disposant du droit « remises », peut l'annuler.", statut: 403 };
      const motifNet = (motif || "").toString().trim().slice(0, 120);
      if (!motifNet) return { erreur: "Indiquez le motif de l'annulation (article déjà envoyé)." };
      a.annulations.push({ dateISO: new Date().toISOString(), par: par || null, produit: libelleLigneAddition(l), quantite: partEnvoyee, motif: motifNet });
      const poste = posteDe(l.productId);
      if (poste) bonAnnulation = { type: "annulation", poste, table: a.table, serveur: par || null, dateISO: new Date().toISOString(), numero: "A" + a.id + "-" + a.annulations.length, lignes: [{ produit: libelleLigneAddition(l), quantite: partEnvoyee, unite: undefined, note: motifNet }] };
      l.envoyee = arrondi3((l.envoyee || 0) - partEnvoyee);
    }
    l.quantite = arrondi3(l.quantite - q);
    if (l.quantite <= 0) a.lignes.splice(Number(index), 1);
    saveState();
    return { addition: additionPublique(a), bonAnnulation, partEnvoyeeAnnulee: partEnvoyee };
  }
  function envoyerAddition({ id, par }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const a = trouverAddition(id);
    if (!a) return { erreur: "Addition introuvable.", statut: 404 };
    const groupes = {};
    const sansPoste = [];
    a.lignes.forEach((l) => {
      const delta = arrondi3(l.quantite - (l.envoyee || 0));
      if (delta <= 0) return;
      const p = state.catalog.filter((x) => x.id === l.productId)[0];
      const ligne = { produit: libelleLigneAddition(l), quantite: delta, unite: p && p.unite && p.unite !== "piece" ? p.unite : undefined, note: l.note || "" };
      const poste = posteDe(l.productId);
      if (poste) (groupes[poste] = groupes[poste] || []).push(ligne); else sansPoste.push(ligne);
    });
    if (!Object.keys(groupes).length && !sansPoste.length) return { erreur: "Rien de nouveau à envoyer." };
    const maintenant = new Date().toISOString();
    const bons = POSTES_RESTAURATION.filter((po) => groupes[po]).map((po) => ({ type: "commande", poste: po, table: a.table, serveur: par || a.serveur || null, couverts: a.couverts || null, dateISO: maintenant, numero: "B" + a.id + "-" + (a.envois.length + 1) + po.charAt(0).toUpperCase(), lignes: groupes[po] }));
    a.lignes.forEach((l) => { l.envoyee = l.quantite; });
    a.envois.push({ dateISO: maintenant, par: par || null, nbBons: bons.length });
    saveState();
    return { addition: additionPublique(a), bons, sansPoste };
  }
  function transfererAddition({ id, table }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const a = trouverAddition(id);
    if (!a) return { erreur: "Addition introuvable.", statut: 404 };
    const t = tableConnue(table);
    if (!t) return { erreur: "Table inconnue." };
    if (t.nom.toLowerCase() === a.table.toLowerCase()) return { erreur: "L'addition est déjà sur cette table." };
    const cible = state.additions.filter((x) => x.table.toLowerCase() === t.nom.toLowerCase())[0];
    if (!cible) { a.table = t.nom; saveState(); return { addition: additionPublique(a), fusion: false }; }
    // Table occupee : fusion des deux additions (memes articles regroupes, etats « envoye » conserves).
    a.lignes.forEach((l) => {
      const m = cible.lignes.filter((x) => x.productId === l.productId && x.couleur === l.couleur && x.taille === l.taille && (x.note || "") === (l.note || ""))[0];
      if (m) { m.quantite = arrondi3(m.quantite + l.quantite); m.envoyee = arrondi3((m.envoyee || 0) + (l.envoyee || 0)); } else cible.lignes.push(l);
    });
    cible.annulations = (cible.annulations || []).concat(a.annulations || []);
    cible.envois = (cible.envois || []).concat(a.envois || []);
    state.additions = state.additions.filter((x) => x !== a);
    saveState();
    return { addition: additionPublique(cible), fusion: true };
  }
  function annulerAddition({ id, motif, autorise, par }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const a = trouverAddition(id);
    if (!a) return { erreur: "Addition introuvable.", statut: 404 };
    const envoye = a.lignes.some((l) => (l.envoyee || 0) > 0);
    if (envoye && !autorise) return { erreur: "Des articles ont déjà été envoyés en préparation : seul le propriétaire, ou un employé disposant du droit « remises », peut annuler cette addition.", statut: 403 };
    const motifNet = (motif || "").toString().trim().slice(0, 120);
    if (a.lignes.length && !motifNet) return { erreur: "Indiquez le motif de l'annulation." };
    state.additionsAnnulees.push({ id: a.id, table: a.table, dateISO: new Date().toISOString(), par: par || null, motif: motifNet || null, envoye, lignes: a.lignes.map((l) => ({ produit: libelleLigneAddition(l), quantite: l.quantite })) });
    if (state.additionsAnnulees.length > 200) state.additionsAnnulees.shift();
    state.additions = state.additions.filter((x) => x !== a);
    saveState();
    return { ok: true, table: a.table, nbLignes: a.lignes.length, envoye };
  }
  // Encaissement de tout ou partie d'une addition (addition partagee : on paie ses articles, le reste demeure ouvert). C'est une vente de caisse
  // ordinaire (creerVentePos) : si elle est refusee (session fermee, stock, paiement, remise), l'addition n'est PAS modifiee.
  function encaisserAddition({ id, selection, paiements, remiseGlobale, motifRemise, caissier, verifierRemise, clientId, credit }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const a = trouverAddition(id);
    if (!a) return { erreur: "Addition introuvable.", statut: 404 };
    if (!a.lignes.length) return { erreur: "L'addition est vide." };
    let choix;
    if (!selection || selection === "tout") choix = a.lignes.map((l, i) => ({ index: i, quantite: l.quantite }));
    else {
      if (!Array.isArray(selection) || !selection.length) return { erreur: "Aucun article sélectionné." };
      const vus = {}; choix = [];
      for (const c of selection) {
        const i = Number(c && c.index); const l = Number.isInteger(i) ? a.lignes[i] : null;
        if (!l) return { erreur: "Ligne d'addition introuvable." };
        if (vus[i]) return { erreur: "Une même ligne ne peut figurer qu'une fois." };
        vus[i] = true;
        const entier = Number.isInteger(l.quantite);
        let q = Number(c.quantite); if (!Number.isFinite(q)) q = 0; if (!entier) q = arrondi3(q);
        if (entier ? (!Number.isInteger(q) || q < 1) : q < 0.001) return { erreur: "Quantité invalide pour \"" + libelleLigneAddition(l) + "\"." };
        if (q > l.quantite) return { erreur: "Quantité supérieure à celle de l'addition pour \"" + libelleLigneAddition(l) + "\"." };
        choix.push({ index: i, quantite: q });
      }
    }
    const lignesVente = choix.map((c) => { const l = a.lignes[c.index]; return { productId: l.productId, couleur: l.couleur, taille: l.taille, quantite: c.quantite }; });
    const r = creerVentePos({ lignes: lignesVente, paiements, remiseGlobale, motifRemise, caissier, verifierRemise, clientId, credit });
    if (r.erreur) return r;
    const total = a.lignes.reduce((s, l) => s + l.quantite, 0);
    // Mise a jour de l'addition (apres une vente reussie seulement).
    choix.forEach((c) => { const l = a.lignes[c.index]; l.quantite = arrondi3(l.quantite - c.quantite); l.envoyee = Math.min(l.envoyee || 0, l.quantite); });
    a.lignes = a.lignes.filter((l) => l.quantite > 0);
    const soldee = a.lignes.length === 0;
    const paye = arrondi3(choix.reduce((s, c) => s + c.quantite, 0));
    r.order.table = a.table; r.order.serveur = a.serveur || null; r.order.additionId = a.id;
    if (a.couverts && soldee) r.order.couverts = a.couverts;
    if (!soldee || paye < total) r.order.additionPartielle = !soldee;
    if (soldee) state.additions = state.additions.filter((x) => x !== a);
    saveState();
    return { order: r.order, addition: soldee ? null : additionPublique(a), soldee };
  }

  // ---------------- Etape 90 : clients, credit (ardoise) et marge ----------------
  // FICHES CLIENTS de la Caisse (distinctes des contacts WhatsApp) : nom, telephone facultatif, note, PLAFOND de credit. Une vente peut etre rattachee a
  // un client (historique d'achats) ; elle peut etre vendue A CREDIT, en tout ou en partie : order.creance = { clientId, montant, regle, reduit, echeance }.
  // La dette d'un client = creances de ses ventes non annulees (moins les retours deduits) - reglements non annules. Un reglement (acompte, solde) est
  // impute automatiquement sur les creances les plus anciennes (jamais au-dela de la dette) ; l'argent encaisse entre dans le tiroir de la session ouverte
  // (fermerSessionCaisse). Plafond par defaut 0 : AUCUN credit tant que le proprietaire n'a pas fixe un plafond au client.
  // MARGE : prix d'achat facultatif par variante (variante.prixAchat, reserve au proprietaire cote serveur) ; le cout de chaque vente est FIGE a la vente
  // (state.coutsVentes, hors de la commande : aucune route de commandes ne l'expose), donc un changement de prix d'achat ne reecrit pas le passe.
  const CLIENTS_MAX = 5000, REGLEMENTS_MAX = 20000;
  function dateJourCameroun(decalageJours) { return new Date(Date.now() + 3600 * 1000 + (decalageJours || 0) * 86400000).toISOString().slice(0, 10); }
  function normaliserTelephoneClient(t) {
    const d = (t == null ? "" : String(t)).replace(/[^\d]/g, "");
    if (!d) return "";
    return d.length >= 6 && d.length <= 15 ? d : null;
  }
  function clientPos(id) { return (state.clientsPos || []).filter((c) => c.id === Number(id))[0] || null; }
  function resteCreance(o) { const c = o && o.creance; return c ? Math.max(0, (Number(c.montant) || 0) - (Number(c.regle) || 0) - (Number(c.reduit) || 0)) : 0; }
  function creancesOuvertes(clientId) {
    return state.orders.filter((o) => o.source === "pos" && o.creance && o.creance.clientId === clientId && o.statut !== "Annulée" && resteCreance(o) > 0)
      .sort((a, b) => (a.dateISO < b.dateISO ? -1 : a.dateISO > b.dateISO ? 1 : a.id - b.id));
  }
  function soldeClientPos(clientId) {
    let du = 0;
    state.orders.forEach((o) => { if (o.source === "pos" && o.creance && o.creance.clientId === clientId && o.statut !== "Annulée") du += (Number(o.creance.montant) || 0) - (Number(o.creance.reduit) || 0); });
    (state.reglementsClients || []).forEach((r) => { if (r.clientId === clientId && !r.annulation) du -= r.montant; });
    return du;
  }
  function vueClientPos(c) {
    const today = dateJourCameroun(0);
    let enRetard = 0, nbVentes = 0, totalAchats = 0, dernier = null;
    state.orders.forEach((o) => {
      if (o.source !== "pos" || o.clientId !== c.id || o.statut === "Annulée") return;
      nbVentes++; totalAchats += (Number(o.prix) || 0) - (o.retours || []).reduce((s, r) => s + (Number(r.montant) || 0), 0);
      if (!dernier || o.dateISO > dernier) dernier = o.dateISO;
      if (o.creance && o.creance.echeance && o.creance.echeance < today) enRetard += resteCreance(o);
    });
    return { id: c.id, nom: c.nom, telephone: c.telephone || "", note: c.note || "", plafond: Number(c.plafond) || 0, actif: c.actif !== false, creeLe: c.creeLe, solde: soldeClientPos(c.id), enRetard, nbVentes, totalAchats, dernierAchat: dernier };
  }
  function getConfigCredit() { return Object.assign({ delaiJours: 30, plafondParDefaut: 0 }, state.creditConfig || {}); }
  function definirConfigCredit({ delaiJours, plafondParDefaut }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const cfg = getConfigCredit();
    if (delaiJours !== undefined) {
      const d = Number(delaiJours);
      if (!Number.isInteger(d) || d < 0 || d > 365) return { erreur: "Délai de paiement invalide (0 à 365 jours ; 0 = pas d'échéance)." };
      cfg.delaiJours = d;
    }
    if (plafondParDefaut !== undefined) {
      const p = Number(plafondParDefaut);
      if (!Number.isInteger(p) || p < 0 || p > 1000000000) return { erreur: "Plafond par défaut invalide (entier de FCFA, 0 = aucun crédit)." };
      cfg.plafondParDefaut = p;
    }
    state.creditConfig = cfg;
    saveState();
    return { config: cfg };
  }
  function listerClientsPos({ recherche, seulementDette, inclureInactifs } = {}) {
    if (!state) return [];
    const q = (recherche || "").toString().trim().toLowerCase(), qn = q.replace(/[^\d]/g, "");
    let liste = (state.clientsPos || []).filter((c) => (inclureInactifs || c.actif !== false) && (!q || c.nom.toLowerCase().indexOf(q) !== -1 || (qn.length >= 3 && (c.telephone || "").indexOf(qn) !== -1)));
    let vues = liste.map(vueClientPos);
    if (seulementDette) vues = vues.filter((v) => v.solde > 0);
    vues.sort((a, b) => (seulementDette ? b.solde - a.solde : (a.nom < b.nom ? -1 : 1)));
    return vues.slice(0, 500);
  }
  function creerClientPos({ nom, telephone, note, plafond, par, peutFixerPlafond }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const n = (nom || "").toString().trim().replace(/\s+/g, " ");
    if (n.length < 2 || n.length > 60) return { erreur: "Le nom du client doit comporter 2 à 60 caractères." };
    const tel = normaliserTelephoneClient(telephone);
    if (tel === null) return { erreur: "Numéro de téléphone invalide (6 à 15 chiffres)." };
    if (tel) { const dup = state.clientsPos.filter((c) => c.telephone === tel)[0]; if (dup) return { erreur: "Un client porte déjà ce numéro : " + dup.nom + ".", statut: 409 }; }
    if (state.clientsPos.length >= CLIENTS_MAX) return { erreur: "Nombre maximum de clients atteint (" + CLIENTS_MAX + ")." };
    let pl = getConfigCredit().plafondParDefaut;
    if (peutFixerPlafond && plafond !== undefined && plafond !== null && plafond !== "") {
      pl = Number(plafond);
      if (!Number.isInteger(pl) || pl < 0 || pl > 1000000000) return { erreur: "Plafond de crédit invalide (entier de FCFA, 0 = aucun crédit)." };
    }
    const c = { id: state.nextClientPosId++, nom: n, telephone: tel, note: (note || "").toString().trim().slice(0, 200), plafond: pl, actif: true, creeLe: new Date().toISOString(), creePar: par || null };
    state.clientsPos.push(c);
    saveState();
    return { client: vueClientPos(c) };
  }
  function modifierClientPos(id, { nom, telephone, note, plafond, actif }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const c = clientPos(id);
    if (!c) return { erreur: "Client introuvable.", statut: 404 };
    if (nom !== undefined) { const n = (nom || "").toString().trim().replace(/\s+/g, " "); if (n.length < 2 || n.length > 60) return { erreur: "Le nom du client doit comporter 2 à 60 caractères." }; c.nom = n; }
    if (telephone !== undefined) {
      const tel = normaliserTelephoneClient(telephone);
      if (tel === null) return { erreur: "Numéro de téléphone invalide (6 à 15 chiffres)." };
      if (tel) { const dup = state.clientsPos.filter((x) => x.telephone === tel && x.id !== c.id)[0]; if (dup) return { erreur: "Un client porte déjà ce numéro : " + dup.nom + ".", statut: 409 }; }
      c.telephone = tel;
    }
    if (note !== undefined) c.note = (note || "").toString().trim().slice(0, 200);
    if (plafond !== undefined) { const p = Number(plafond); if (!Number.isInteger(p) || p < 0 || p > 1000000000) return { erreur: "Plafond de crédit invalide (entier de FCFA, 0 = aucun crédit)." }; c.plafond = p; }
    if (actif !== undefined) {
      if (actif === false && soldeClientPos(c.id) !== 0) return { erreur: "Ce client a un solde non nul : réglez-le avant de le désactiver." };
      c.actif = actif !== false;
    }
    saveState();
    return { client: vueClientPos(c) };
  }
  function releveClientPos(id) {
    if (!state) return { erreur: "Marchand introuvable." };
    const c = clientPos(id);
    if (!c) return { erreur: "Client introuvable.", statut: 404 };
    const piece = (o) => "POS-" + String(o.id).padStart(4, "0");
    const ventes = state.orders.filter((o) => o.source === "pos" && o.clientId === c.id).sort((a, b) => (a.dateISO < b.dateISO ? 1 : -1)).slice(0, 200).map((o) => ({
      id: o.id, piece: piece(o), dateISO: o.dateISO, montant: Number(o.prix) || 0, statut: o.statut === "Annulée" ? "annulee" : "valide",
      aCredit: o.creance ? o.creance.montant : 0, reste: o.statut === "Annulée" ? 0 : resteCreance(o), echeance: o.creance ? o.creance.echeance || null : null,
      articles: (o.items || []).map((it) => it.quantite + " x " + it.produit).join(" ; ")
    }));
    const reglements = state.reglementsClients.filter((r) => r.clientId === c.id).sort((a, b) => (a.dateISO < b.dateISO ? 1 : -1)).slice(0, 200).map((r) => ({
      id: r.id, dateISO: r.dateISO, montant: r.montant, mode: r.mode, reference: r.reference || null, caissier: r.caissier || null, note: r.note || null,
      annule: !!r.annulation, motifAnnulation: r.annulation ? r.annulation.motif : null, affectations: r.affectations.map((a) => ({ vente: "POS-" + String(a.orderId).padStart(4, "0"), montant: a.montant }))
    }));
    return { client: vueClientPos(c), ventes, reglements };
  }
  // Encaisse un reglement (acompte ou solde) : exige une session de caisse ouverte (comme toute entree d'argent), une reference hors especes, et ne
  // depasse jamais la dette. Imputation sur les creances les plus anciennes d'abord.
  function enregistrerReglementClient({ clientId, montant, mode, reference, note, caissier }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const c = clientPos(clientId);
    if (!c) return { erreur: "Client introuvable.", statut: 404 };
    const m = Number(montant);
    if (!Number.isInteger(m) || m <= 0) return { erreur: "Le montant du règlement doit être un entier supérieur à 0." };
    if (MODES_PAIEMENT_POS_VALIDES.indexOf(mode) === -1) return { erreur: "Mode de paiement invalide (attendu : " + MODES_PAIEMENT_POS_VALIDES.join("/") + ")." };
    const ref = (reference || "").toString().trim().slice(0, 80);
    if (mode !== "especes" && !ref) return { erreur: "La référence de paiement est obligatoire pour ce mode de paiement." };
    const session = sessionCaisseOuverte(caissier);
    if (!session) return { erreur: "Aucune session de caisse ouverte. Merci d'ouvrir la caisse (billetage) avant d'encaisser." };
    const ouvertes = creancesOuvertes(c.id);
    const dette = ouvertes.reduce((s, o) => s + resteCreance(o), 0);
    if (dette <= 0) return { erreur: "Ce client n'a aucune dette à régler." };
    if (m > dette) return { erreur: "Le règlement (" + m + " FCFA) dépasse la dette du client (" + dette + " FCFA)." };
    if (state.reglementsClients.length >= REGLEMENTS_MAX) return { erreur: "Nombre maximum de règlements atteint." };
    let restant = m;
    const affectations = [];
    for (const o of ouvertes) {
      if (restant <= 0) break;
      const part = Math.min(restant, resteCreance(o));
      o.creance.regle = (Number(o.creance.regle) || 0) + part;
      affectations.push({ orderId: o.id, montant: part });
      restant -= part;
    }
    const r = { id: state.nextReglementId++, clientId: c.id, clientNom: c.nom, dateISO: new Date().toISOString(), montant: m, mode, reference: mode === "especes" ? null : ref, caissier: caissier || null, sessionCaisseId: session.id, note: (note || "").toString().trim().slice(0, 200) || null, affectations, annulation: null };
    state.reglementsClients.push(r);
    saveState();
    return { reglement: r, client: vueClientPos(c) };
  }
  function annulerReglementClient({ id, motif, caissier }) {
    if (!state) return { erreur: "Marchand introuvable." };
    const r = state.reglementsClients.filter((x) => x.id === Number(id))[0];
    if (!r) return { erreur: "Règlement introuvable.", statut: 404 };
    if (r.annulation) return { erreur: "Ce règlement est déjà annulé." };
    const mt = (motif || "").toString().trim().slice(0, 200);
    if (!mt) return { erreur: "Indiquez le motif de l'annulation." };
    let sessionId = null;
    if (r.mode === "especes") {
      const s = sessionCaisseOuverte(caissier);
      if (!s) return { erreur: "Aucune session de caisse ouverte : l'argent rendu au client sort du tiroir, ouvrez la caisse d'abord." };
      sessionId = s.id;
    }
    r.affectations.forEach((a) => { const o = state.orders.filter((x) => x.id === a.orderId)[0]; if (o && o.creance) o.creance.regle = Math.max(0, (Number(o.creance.regle) || 0) - a.montant); });
    r.annulation = { dateISO: new Date().toISOString(), par: caissier || null, motif: mt, sessionCaisseId: sessionId };
    saveState();
    const c = clientPos(r.clientId);
    return { reglement: r, client: c ? vueClientPos(c) : null };
  }
  // Creances ouvertes (suivi du recouvrement) : une ligne par client debiteur, avec l'echeance la plus ancienne.
  function listerCreances() {
    if (!state) return { clients: [], total: 0, enRetard: 0 };
    const today = dateJourCameroun(0);
    const clients = [];
    let total = 0, enRetardTotal = 0;
    (state.clientsPos || []).forEach((c) => {
      const ouvertes = creancesOuvertes(c.id);
      const solde = soldeClientPos(c.id);
      if (solde <= 0 && !ouvertes.length) return;
      const retard = ouvertes.filter((o) => o.creance.echeance && o.creance.echeance < today).reduce((s, o) => s + resteCreance(o), 0);
      const echeances = ouvertes.map((o) => o.creance.echeance).filter(Boolean).sort();
      total += Math.max(0, solde); enRetardTotal += retard;
      clients.push({ id: c.id, nom: c.nom, telephone: c.telephone || "", solde, plafond: Number(c.plafond) || 0, enRetard: retard, premiereEcheance: echeances[0] || null, nbVentes: ouvertes.length });
    });
    clients.sort((a, b) => b.enRetard - a.enRetard || b.solde - a.solde);
    return { clients, total, enRetard: enRetardTotal };
  }
  function getReglementsClients() { return state ? (state.reglementsClients || []) : []; }
  function getCoutsVentes() { return state ? (state.coutsVentes || {}) : {}; }

  // ---------------- Etape 95 : transferts de stock entre points de vente - API pour server.js ----------------
  // ---------------- Etape 100 : journal des mouvements de stock ----------------
  // A appeler APRES avoir modifie v.stockReel ; `stockAvant` = valeur avant la modification. Le mouvement enregistre est le CHANGEMENT REEL (apres arrondi / plancher a 0).
  function noterMouvementP(p, v, type, stockAvant, stockApres) {
    if (!state || !p || p.stockIllimite || estPlat(p)) return;
    const delta = arrondi3((stockApres === undefined ? Number(v.stockReel) || 0 : stockApres) - (Number(stockAvant) || 0));
    if (!delta) return;
    state.mouvements = mouvementsLib.assurer(state.mouvements);
    mouvementsLib.noter(state.mouvements, transferts.jourCameroun(new Date().toISOString()), mouvementsLib.cle(p.id, v.couleur, v.taille),
      { nom: p.nom, reference: p.reference || "", categorie: p.cat || "", couleur: v.couleur || "", taille: v.taille || "", unite: p.unite || "" }, type, delta, Number(stockAvant) || 0);
  }
  function noterMouvement(productId, v, type, stockAvant) {
    if (!state) return;
    noterMouvementP(state.catalog.filter((x) => x.id === productId)[0], v, type, stockAvant);
  }
  function variantesPourRapport() {
    const l = [];
    (state ? state.catalog : []).forEach((p) => {
      if (p.stockIllimite || estPlat(p)) return;
      (p.variantes || []).forEach((v) => l.push({ cle: mouvementsLib.cle(p.id, v.couleur, v.taille), nom: p.nom, reference: p.reference || "", categorie: p.cat || "", couleur: v.couleur || "", taille: v.taille || "", unite: p.unite || "", stock: Number(v.stockReel) || 0, prixAchat: v.prixAchat, prix: v.prix }));
    });
    return l;
  }
  function getRapportStock(du, au) {
    if (!state) return null;
    return mouvementsLib.rapport(mouvementsLib.assurer(state.mouvements), variantesPourRapport(), du, au);
  }
  // Entree fournisseur : verifie TOUT avant de toucher au stock. lignes : [{ productId, couleur, taille, quantite, prixAchat }]. Le cout moyen pondere de l'article est mis a jour si `avecCouts`.
  function appliquerEntreeFournisseur(lignes, avecCouts) {
    if (!state) return { erreur: "Marchand introuvable." };
    const trouves = [];
    for (const l of lignes) {
      const p = state.catalog.filter((x) => x.id === l.productId)[0];
      const v = p && (p.variantes || []).filter((x) => (x.couleur || "") === l.couleur && (x.taille || "") === l.taille)[0];
      if (!p || !v) return { erreur: "Article introuvable dans ce point : " + l.productId + (l.couleur || l.taille ? " (" + [l.couleur, l.taille].filter(Boolean).join(" / ") + ")" : "") + ". Créez-le d'abord dans « Catalogue & stock ».", code: "article_introuvable" };
      if (p.stockIllimite) return { erreur: "« " + p.nom + " » est à stock illimité : il n'a pas de quantité à enregistrer.", code: "stock_illimite" };
      if (p.venteDecimale !== true && Math.abs(l.quantite - Math.round(l.quantite)) > 1e-9) return { erreur: "« " + p.nom + " » se reçoit par quantités entières.", code: "quantite_entiere" };
      trouves.push([p, v, l]);
    }
    const details = trouves.map(([p, v, l]) => {
      const avant = Number(v.stockReel) || 0;
      if (avecCouts) { const nc = transferts.coutMoyen(avant, v.prixAchat, l.quantite, l.prixAchat); if (nc !== null) v.prixAchat = nc; }
      v.stockReel = arrondi3(avant + l.quantite);
      noterMouvementP(p, v, "entree", avant);
      return { productId: p.id, nom: p.nom, reference: p.reference || "", categorie: p.cat || "", couleur: v.couleur || "", taille: v.taille || "", codeBarres: v.codeBarres || "", unite: p.unite || "", venteDecimale: p.venteDecimale === true, quantite: l.quantite, cout: l.prixAchat, stockAvant: avant, stockApres: v.stockReel };
    });
    saveState();
    return { details };
  }

  function getTransferts() { return state ? (state.transferts = transferts.assurer(state.transferts)) : null; }
  function enregistrerTransferts() { saveState(); }
  // Stock de ce point, pour composer un bon (articles a stock illimite exclus : ils n'ont pas de quantite a transferer).
  function stockPourTransfert() {
    const l = [];
    (state ? state.catalog : []).forEach((p) => {
      if (p.stockIllimite) return;
      (p.variantes || []).forEach((v) => l.push({ productId: p.id, nom: p.nom, reference: p.reference || "", categorie: p.cat || "", couleur: v.couleur || "", taille: v.taille || "", codeBarres: v.codeBarres || "", unite: p.unite || "", stock: virtualStock(p.id, v), stockReel: v.stockReel }));
    });
    return l;
  }
  // Retire du stock de CE point les quantites d'un bon (verifie TOUT avant de toucher a quoi que ce soit). Renvoie { details } (snapshot des lignes, cout d'origine compris) ou { erreur }.
  function retirerStockTransfert(lignes) {
    if (!state) return { erreur: "Marchand introuvable." };
    const trouves = [];
    for (const l of lignes) {
      const p = state.catalog.filter((x) => x.id === l.productId)[0];
      const v = p && (p.variantes || []).filter((x) => (x.couleur || "") === l.couleur && (x.taille || "") === l.taille)[0];
      if (!p || !v) return { erreur: "Article introuvable dans ce point de vente : " + l.productId + (l.couleur || l.taille ? " (" + [l.couleur, l.taille].filter(Boolean).join(" / ") + ")" : "") + ".", code: "article_introuvable" };
      if (p.stockIllimite) return { erreur: "« " + p.nom + " » est à stock illimité : il n'a pas de quantité à transférer.", code: "stock_illimite" };
      const dispo = virtualStock(p.id, v);
      if (l.quantite > dispo + 1e-9) return { erreur: "Stock insuffisant pour « " + p.nom + " » : " + dispo + " disponible(s) (les commandes en cours sont déjà réservées), " + l.quantite + " demandé(s).", code: "stock_insuffisant" };
      if (p.venteDecimale !== true && Math.abs(l.quantite - Math.round(l.quantite)) > 1e-9) return { erreur: "« " + p.nom + " » se transfère par quantités entières.", code: "quantite_entiere" };
      trouves.push([p, v, l]);
    }
    const details = trouves.map(([p, v, l]) => {
      const avantEnvoi = v.stockReel;
      v.stockReel = Math.max(0, arrondi3(v.stockReel - l.quantite));
      noterMouvementP(p, v, "envoye", avantEnvoi);
      const c = v.prixAchat;
      return { productId: p.id, nom: p.nom, reference: p.reference || "", categorie: p.cat || "", couleur: v.couleur || "", taille: v.taille || "", codeBarres: v.codeBarres || "", unite: p.unite || "", venteDecimale: p.venteDecimale === true, quantite: l.quantite, cout: c !== undefined && c !== null && c !== "" && Number.isFinite(Number(c)) && Number(c) >= 0 ? Number(c) : null, prixVenteOrigine: Number.isFinite(Number(v.prix)) ? Number(v.prix) : null };
    });
    saveState();
    return { details };
  }
  // Ajoute au stock de CE point des quantites recues (ou restituees). entrees : [{ index, nom, reference, categorie, couleur, taille, codeBarres, unite, venteDecimale, productId, quantite, cout, prix }].
  // Appariement par reference interne (sinon par nom) puis couleur / taille. Un article absent n'est cree que si `prix` (prix de vente de CE point) est fourni ; sinon { erreur, code:"article_manquant", manquants:[index] }.
  function appliquerReceptionTransfert(entrees, avecCouts) {
    if (!state) return { erreur: "Marchand introuvable." };
    const manquants = [];
    entrees.forEach((e) => {
      const t = transferts.trouverArticle(state.catalog, e);
      if (t && t.variante) return;
      const prix = Number(e.prix);
      if (e.prix === undefined || e.prix === null || e.prix === "" || !Number.isFinite(prix) || prix < 0) manquants.push(e.index);
    });
    if (manquants.length) return { erreur: "Certains articles n'existent pas encore dans ce point de vente : indiquez leur prix de vente pour les créer.", code: "article_manquant", manquants };
    const crees = [];
    entrees.forEach((e) => {
      const q = e.quantite;
      let t = transferts.trouverArticle(state.catalog, e);
      if (t && t.variante) {
        const v = t.variante;
        if (avecCouts) { const nc = transferts.coutMoyen(v.stockReel, v.prixAchat, q, e.cout); if (nc !== null) v.prixAchat = nc; }
        const avantRecu = v.stockReel;
        v.stockReel = arrondi3(v.stockReel + q);
        noterMouvementP(t.produit, v, "recu", avantRecu);
        return;
      }
      const variante = { couleur: e.couleur || "", taille: e.taille || "", prix: Math.round(Number(e.prix)), stockReel: q, seuilAlerte: 1 };
      if (avecCouts && e.cout != null) variante.prixAchat = e.cout;
      const codePris = e.codeBarres && state.catalog.some((p) => (p.variantes || []).some((v) => v.codeBarres === e.codeBarres));
      if (e.codeBarres && !codePris) variante.codeBarres = e.codeBarres;
      if (t && t.produit) { t.produit.variantes.push(variante); noterMouvementP(t.produit, variante, "recu", 0); }
      else {
        let id = e.productId || ("art-" + Date.now()); if (state.catalog.some((p) => p.id === id)) { let n = 2; while (state.catalog.some((p) => p.id === id + "-" + n)) n++; id = id + "-" + n; }
        const np = { id, nom: e.nom, cat: e.categorie || "", photos: [], variantes: [variante] };
        if (e.reference) np.reference = e.reference; if (e.unite) np.unite = e.unite; if (e.venteDecimale === true) np.venteDecimale = true;
        state.catalog.push(np);
        noterMouvementP(np, variante, "recu", 0);
      }
      crees.push(e.index);
    });
    saveState();
    return { crees };
  }

  // ---------------- Etape 102 : synchronisation du catalogue (point source -> autres points) ----------------
  // Lecture cote SOURCE : articles (tous, ou ceux dont l'id est dans `ids`) sous une forme neutre ; les photos ne sont jamais copiees (une URL partagee
  // serait supprimee dans tous les points des qu'un point la retire).
  function exporterPourSynchro(ids) {
    if (!state) return [];
    return state.catalog.filter((p) => !ids || ids.indexOf(p.id) !== -1).map((p) => ({
      id: p.id, nom: p.nom, cat: p.cat || "", reference: p.reference || "", unite: p.unite || "", venteDecimale: p.venteDecimale === true,
      variantes: (p.variantes || []).map((v) => ({ couleur: v.couleur || "", taille: v.taille || "", codeBarres: v.codeBarres || "", prix: v.prix, prixAchat: v.prixAchat, seuilAlerte: v.seuilAlerte }))
    }));
  }
  // Cote CIBLE. Un article absent est CREE (stock 0) ; un article present (meme reference, sinon meme nom) n'est jamais cree en double : avec `aligner`, son nom,
  // sa categorie, son unite et ses variantes manquantes sont alignes sur la source. Le stock et les prix d'un article ou d'une variante EXISTANTS ne sont
  // jamais touches. `avecPrix` : le prix de vente de la source est copie une fois ; sinon la variante est creee « prix a definir » (invendable tant que le
  // proprietaire de ce point n'a pas saisi son prix). `avecCouts` : le prix d'achat est copie (jamais le stock). `simuler` : compte sans rien modifier.
  function appliquerSynchro(articles, opts) {
    if (!state) return { erreur: "Marchand introuvable." };
    const o = opts || {};
    const r = { crees: 0, variantesAjoutees: 0, alignes: 0, ignores: 0, sansPrix: 0 };
    const codes = new Set();
    state.catalog.forEach((p) => (p.variantes || []).forEach((v) => { if (v.codeBarres) codes.add(String(v.codeBarres).toLowerCase()); }));
    const nouvelleVariante = (sv) => {
      const v = { couleur: sv.couleur || "", taille: sv.taille || "", prix: 0, stockReel: 0, seuilAlerte: Number.isFinite(Number(sv.seuilAlerte)) ? Number(sv.seuilAlerte) : 1 };
      const prix = Number(sv.prix);
      if (o.avecPrix && Number.isFinite(prix) && prix > 0) v.prix = Math.round(prix); else { v.prixADefinir = true; r.sansPrix++; }
      if (o.avecCouts && sv.prixAchat !== undefined && sv.prixAchat !== null && sv.prixAchat !== "" && Number.isFinite(Number(sv.prixAchat))) v.prixAchat = Number(sv.prixAchat);
      const code = sv.codeBarres ? String(sv.codeBarres) : "";
      if (code && !codes.has(code.toLowerCase())) { v.codeBarres = code; codes.add(code.toLowerCase()); }
      return v;
    };
    (articles || []).forEach((sp) => {
      const t = transferts.trouverArticle(state.catalog, { reference: sp.reference, nom: sp.nom, couleur: "\u0000", taille: "\u0000" });
      if (!t || !t.produit) {
        r.crees++; r.variantesAjoutees += (sp.variantes || []).length;
        if (o.simuler) { (sp.variantes || []).forEach((sv) => { const prix = Number(sv.prix); if (!(o.avecPrix && Number.isFinite(prix) && prix > 0)) r.sansPrix++; }); return; }
        let id = sp.id || ("art-" + Date.now());
        if (state.catalog.some((x) => x.id === id)) { let n = 2; while (state.catalog.some((x) => x.id === id + "-" + n)) n++; id = id + "-" + n; }
        const np = { id, nom: sp.nom, cat: sp.cat || "", photos: [], variantes: (sp.variantes || []).map(nouvelleVariante) };
        if (sp.reference) np.reference = sp.reference;
        if (sp.unite) np.unite = sp.unite;
        if (sp.venteDecimale === true && o.caisseActive === true) np.venteDecimale = true;
        state.catalog.push(np);
        return;
      }
      if (!o.aligner) { r.ignores++; return; }
      const prod = t.produit; let change = false;
      if (sp.nom && prod.nom !== sp.nom) { change = true; if (!o.simuler) prod.nom = sp.nom; }
      if ((sp.cat || "") !== (prod.cat || "")) { change = true; if (!o.simuler) prod.cat = sp.cat || ""; }
      if (sp.reference && !prod.reference) { change = true; if (!o.simuler) prod.reference = sp.reference; }
      if ((sp.unite || "") !== (prod.unite || "")) { change = true; if (!o.simuler) { if (sp.unite) prod.unite = sp.unite; else delete prod.unite; } }
      (sp.variantes || []).forEach((sv) => {
        const tv = transferts.trouverArticle([prod], { reference: prod.reference, nom: prod.nom, couleur: sv.couleur, taille: sv.taille });
        if (tv && tv.variante) return;
        change = true; r.variantesAjoutees++;
        if (o.simuler) { const prix = Number(sv.prix); if (!(o.avecPrix && Number.isFinite(prix) && prix > 0)) r.sansPrix++; return; }
        prod.variantes.push(nouvelleVariante(sv));
      });
      if (change) r.alignes++; else r.ignores++;
    });
    if (!o.simuler && (r.crees || r.alignes)) saveState();
    return r;
  }

  // ---------------- Etape 78 : vente en gros - API pour server.js ----------------
  function getGros() { return state ? venteGros.assurer(state.gros) : null; }
  function enregistrerGros() { saveState(); }
  function definirReglesGros(regles) {
    if (!state) return { erreur: "Marchand introuvable." };
    const v = venteGros.validerRegles(regles, state.catalog.map((p) => p.id));
    if (v.erreur) return v;
    venteGros.assurer(state.gros).regles = v.regles;
    saveState();
    return { regles: v.regles };
  }
  // Etape 82 : import CSV des tarifs de gros (fusion, rien n'est supprime).
  function importerReglesGros(lignes) {
    if (!state) return { erreur: "Marchand introuvable." };
    const g = venteGros.assurer(state.gros);
    const r = venteGros.importerRegles(g, lignes, state.catalog);
    if (r.erreur) return r;
    g.regles = r.regles;
    saveState();
    return r;
  }
  function definirConfigGros(cfg) {
    if (!state) return { erreur: "Marchand introuvable." };
    const g = venteGros.assurer(state.gros);
    if (cfg.criteresCaisse !== undefined) {
      if (!Array.isArray(cfg.criteresCaisse) || !cfg.criteresCaisse.length || cfg.criteresCaisse.some((c) => venteGros.CRITERES_VALIDES.indexOf(c) === -1)) {
        return { erreur: "Choisissez au moins un critère de recherche valide (nom, code, téléphone)." };
      }
      g.criteresCaisse = venteGros.normaliserCriteres(cfg.criteresCaisse);
    }
    ["paliersAuto", "tarifsVisibles", "demanderAuxInconnus", "devenirGrossiste"].forEach((k) => { if (cfg[k] !== undefined) g[k] = !!cfg[k]; });
    saveState();
    return { criteresCaisse: g.criteresCaisse, paliersAuto: g.paliersAuto, tarifsVisibles: g.tarifsVisibles, demanderAuxInconnus: g.demanderAuxInconnus, devenirGrossiste: g.devenirGrossiste };
  }
  // Reglages de la CAISSE : reserves au super-administrateur (la route le verifie).
  function definirCaisseGros(cfg) {
    if (!state) return { erreur: "Marchand introuvable." };
    const g = venteGros.assurer(state.gros);
    if (cfg.identification !== undefined) g.caisse.identification = !!cfg.identification;
    if (cfg.paliers !== undefined) g.caisse.paliers = !!cfg.paliers;
    saveState();
    return { caisse: g.caisse };
  }
  function ajouterGrossiste(entree) { if (!state) return { erreur: "Marchand introuvable." }; const r = venteGros.ajouterGrossiste(state.gros, entree); if (!r.erreur) saveState(); return r; }
  function modifierGrossiste(id, patch) { if (!state) return { erreur: "Marchand introuvable." }; const r = venteGros.modifierGrossiste(state.gros, id, patch); if (!r.erreur) saveState(); return r; }
  function retirerGrossiste(id) { if (!state) return { erreur: "Marchand introuvable." }; const r = venteGros.retirerGrossiste(state.gros, id); if (!r.erreur) saveState(); return r; }
  function regenererCodeGrossiste(id) { if (!state) return { erreur: "Marchand introuvable." }; const r = venteGros.regenererCode(state.gros, id); if (!r.erreur) saveState(); return r; }
  function importerGrossistes(lignes) { if (!state) return { erreur: "Marchand introuvable." }; const r = venteGros.importerGrossistes(state.gros, lignes); if (r.ajoutes.length) saveState(); return r; }
  // Caisse : critere(s) choisi(s) par le proprietaire. Ne renvoie QUE les grossistes trouves (jamais la liste).
  function rechercherGrossisteCaisse(saisie) {
    if (!state) return [];
    const g = venteGros.assurer(state.gros);
    return venteGros.rechercher(g, saisie, g.criteresCaisse);
  }
  function grossistePourVente(id) {
    if (!state) return null;
    return venteGros.assurer(state.gros).grossistes.filter((x) => x.id === id && x.actif !== false)[0] || null;
  }
  // Apercu des prix de la caisse (meme calcul que creerVentePos) : lignes [{ productId, couleur, taille, quantite }].
  function apercuPrixGros(lignes, grossisteId) {
    if (!state || !grosOperationnel()) return { actif: false, lignes: [] };
    const cfg = venteGros.assurer(state.gros);
    const g = grossisteId && cfg.caisse.identification ? grossistePourVente(grossisteId) : null;
    const items = (lignes || []).map((l) => {
      const v = findVariant(l && l.productId, l && l.couleur, l && l.taille);
      return { productId: l && l.productId, taille: l && l.taille, prixDetail: v ? v.prix : 0, quantite: Number(l && l.quantite) || 0 };
    });
    const r = venteGros.tarifer(state.gros, items, !!g, cfg.caisse.paliers);
    return { actif: true, grossiste: g ? { id: g.id, nom: g.nom } : null, totalPieces: r.totalPieces, manque: r.manque,
      lignes: items.map((it, i) => ({ prixUnitaire: r.prix[i], prixDetail: it.prixDetail, gros: r.appliques[i] })) };
  }

  return {
    type: "catalogue",
    init,
    getRapportStock, appliquerEntreeFournisseur, getTransferts, enregistrerTransferts, stockPourTransfert, retirerStockTransfert, appliquerReceptionTransfert,
    getGros, enregistrerGros, definirReglesGros, importerReglesGros, definirConfigGros, definirCaisseGros, ajouterGrossiste, modifierGrossiste, retirerGrossiste, regenererCodeGrossiste,
    importerGrossistes, rechercherGrossisteCaisse, grossistePourVente, apercuPrixGros,
    balayerSessions: () => persistance.balayer(),
    handleMessage,
    getOrders,
    getOrderById,
    creerVentePos,
    creerRetourPos,
    listerVentesAttente, mettreVenteEnAttente, reprendreVenteAttente, supprimerVenteAttente,
    getConfigCredit, definirConfigCredit, listerClientsPos, creerClientPos, modifierClientPos, releveClientPos, enregistrerReglementClient, annulerReglementClient, listerCreances, getReglementsClients, getCoutsVentes,
    definirConfigRestauration, getConfigRestauration, listerTablesRestauration, getAddition, ouvrirAddition, ajouterLignesAddition, retirerLigneAddition, envoyerAddition, transfererAddition, annulerAddition, encaisserAddition,
    ouvrirSessionCaisse,
    fermerSessionCaisse,
    getSessionsCaisse,
    getSessionCaisseActive,
    getConfigCaisse,
    getCatalog,
    getSettings,
    updateSettings,
    cuisineVue, cuisineDefinirReglages, cuisineDefinirPlats, cuisineDefinirJour, // Etape 104
    updateCatalog,
    ajouterPhotoProduit,
    supprimerPhotoProduit,
    updateOrderStatus,
    updateOrderContact,
    enregistrerEtatIzyFacture,
    getConversationsEnAttente,
    repondreConversationHumain,
    getEtatSession,
    prendrePhotoEnAttente,
    commandesEnCoursDuClient,
    nbCommandesEnCours,
    aRelancer,
    definirDelaiRelanceHeures,
    marquerRelance,
    definirLangueSession,
    reponseDeReprise,
    estEnPauseHumain,
    langueDeSession,
    handleMessageSimulateur,
    resetSimulateur,
    getTableauDeBord,
    getSyntheseStock, exporterPourSynchro, appliquerSynchro,
    getRapportCommandes,
    listerInstantanesInventaire,
    enregistrerInstantaneInventaire,
    supprimerInstantaneInventaire,
    listerAttenteReassort,
    marquerAttenteReassortContactee,
    getInventaireActuel,
    // Etape 84 : volet enseigne
    getEnseigne, ensAjouterMagasin, ensModifierMagasin, ensRetirerMagasin, ensDefinirRuptures, ensDefinirFidelite,
    ensStatistiques, ensCommandesPreparation, ensChangerPrepa, ensVerifierBon, ensUtiliserBon, ensListeBons
  };
}

module.exports = createCatalogEngine;
