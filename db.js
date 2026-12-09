// IzyVendeur - Couche de persistance (multi-marchand)
//
// Deux modes, choisis automatiquement selon la presence de la variable d'environnement DATABASE_URL :
//
//   - DATABASE_URL definie (production, Render) -> tout est sauvegarde dans PostgreSQL :
//       - table "merchants" : le REGISTRE des marchands (une ligne par marchand : id, nom, type,
//         phone_number_id WhatsApp, identifiants admin). C'est ce registre qui permet au webhook de
//         savoir, pour un message entrant, a quel marchand il appartient (via le phone_number_id que
//         Meta indique toujours dans la charge utile).
//       - table "app_state" : une ligne JSON par marchand (meme cle "merchant_key" que son id dans le
//         registre) contenant ses donnees propres (catalogue+commandes pour un marchand "catalogue",
//         services+rendez-vous pour un marchand "service").
//
//   - DATABASE_URL absente (dev local) -> deux fichiers a cote du serveur : merchants.json (registre) et
//     data.json (etat, un objet par merchant_key a l'interieur). Pratique pour tester sans Postgres.
//
// Avant le passage au multi-marchand, un seul marchand existait ("default", type catalogue, branche sur
// les variables d'environnement PHONE_NUMBER_ID/WHATSAPP_TOKEN historiques). Au demarrage, si le registre
// est vide, on le recree automatiquement a partir de ces variables pour ne rien casser en production.

const fs = require("fs");
const path = require("path");

const DATA_FILE = path.join(__dirname, "data.json");
const MERCHANTS_FILE = path.join(__dirname, "merchants.json");
const CONVERSATION_LOG_FILE = path.join(__dirname, "conversation-log.json");
const AUDIT_LOG_FILE = path.join(__dirname, "audit-log.json");
const DATABASE_URL = process.env.DATABASE_URL;

// Nombre max de messages conserves PAR client (au-dela, les plus anciens sont abandonnes) - evite une
// croissance illimitee pour un client tres bavard sur le tres long terme, tout en couvrant tres largement
// l'historique utile pour un marchand qui consulte une conversation.
const MAX_MESSAGES_PAR_CLIENT = 500;

let pool = null;
if (DATABASE_URL) {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: DATABASE_URL,
    // Render exige une connexion SSL ; son certificat n'est pas signe par une autorite standard,
    // donc on desactive la verification stricte (comportement recommande par Render pour "pg").
    ssl: { rejectUnauthorized: false }
  });
}

// ---------------- Registre des marchands ----------------

async function ensureMerchantsTable() {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS merchants (" +
      "id TEXT PRIMARY KEY, " +
      "nom TEXT NOT NULL, " +
      "type TEXT NOT NULL, " + // 'catalogue' ou 'service'
      "phone_number_id TEXT UNIQUE, " +
      "admin_user TEXT, " +
      "admin_password TEXT, " +
      "created_at TIMESTAMPTZ NOT NULL DEFAULT now()" +
    ")"
  );
  // Migration : ajoute la colonne si la table existait deja avant son introduction (installations en
  // production). Sans effet si elle existe deja.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS phone_notification TEXT");
  // Suspension d'un marchand (ex: facture impayee) : coupe ses reponses automatiques sans toucher a ses
  // donnees. Actif par defaut pour ne suspendre personne au moment de la migration.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS actif BOOLEAN NOT NULL DEFAULT true");
  // Comptes "employe" d'un marchand : chacun a son propre identifiant/mot de passe et une liste de roles
  // (voir ROLES_EMPLOYE_VALIDES dans server.js) qui limite les onglets/actions auxquels il a acces, par
  // opposition au compte principal du marchand (adminUser/adminPassword) qui a toujours acces a tout ce
  // qui concerne SON marchand. Tableau vide par defaut : aucun marchand existant n'a d'employe tant qu'il
  // n'en cree pas depuis /admin.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS employes JSONB NOT NULL DEFAULT '[]'::jsonb");
  // Logo du marchand (URL hebergee sur Cloudflare R2, voir storage.js) - facultatif, NULL par defaut.
  // Affiche UNIQUEMENT dans /admin (en-tete) - identite de marque stable du marchand. Voir
  // image_accueil_whatsapp_url ci-dessous pour l'image envoyee cote client WhatsApp : deux emplacements
  // volontairement INDEPENDANTS (aucun repli de l'un vers l'autre), pour qu'un marchand puisse garder un
  // logo officiel stable dans /admin tout en changeant librement l'image d'accueil WhatsApp au gre de ses
  // promotions (flyers, offres du moment...) sans jamais toucher a son logo.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS logo_url TEXT");
  // Image envoyee par le bot en tout premier (avant le message de bienvenue bilingue), au tout premier
  // message d'un nouveau contact WhatsApp - voir server.js. Facultatif, NULL par defaut : un marchand qui
  // ne la configure pas ne voit RIEN de nouveau (pas de repli automatique sur logo_url, voir commentaire
  // ci-dessus).
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS image_accueil_whatsapp_url TEXT");
  // Numero WhatsApp "affichable" du marchand (celui que ses clients contactent reellement, au format
  // international avec indicatif pays - ex: 237677123456), distinct du phone_number_id technique (l'ID
  // interne Meta utilise pour appeler l'API, illisible et inutilisable pour construire un lien). Sert
  // UNIQUEMENT a generer les liens de commande wa.me par article (voir /api/.../lien-commande dans
  // server.js) - facultatif, NULL par defaut, aucun impact sur l'envoi/reception de messages.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS numero_whatsapp_public TEXT");
  // Options payantes (demandees le 15 septembre 2026) : "Stock illimite" (case a cocher par article, voir
  // conversation.js/virtualStock) et "Lien de commande" (numero WhatsApp public + bouton "Copier le lien"
  // par article, voir server.js) n'etaient au depart accessibles a tous les marchands sans distinction —
  // desormais reservees, chacune independamment, aux marchands pour qui LE SUPER-ADMINISTRATEUR les a
  // explicitement debloquees (voir PUT /api/marchands/:id/options-payantes). Faux par defaut : aucun
  // marchand existant n'y a acces tant qu'il n'est pas explicitement debloque.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_stock_illimite BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_lien_commande BOOLEAN NOT NULL DEFAULT false");
  // "Notifications de statut" (demandee le 16 septembre 2026) : le marchand peut faire envoyer un message
  // WhatsApp automatique au CLIENT quand une commande passe a Commandee/Expediee/Livree/Annulee (statuts et
  // textes reglables individuellement dans Parametres - voir conversation.js) - meme principe d'option
  // payante que les deux precedentes, reservee aux marchands debloques par le super-administrateur.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_notifications_statut BOOLEAN NOT NULL DEFAULT false");
  // Cles des migrations de roles employe (voir migrerRolesEmployes plus bas) deja appliquees a ce marchand -
  // vide par defaut (aucune migration encore appliquee). CHAQUE cle n'est appliquee QU'UNE SEULE FOIS par
  // marchand, jamais reappliquee ensuite meme si un employe n'a plus le role migre : sans cette colonne, la
  // migration (basee uniquement sur les roles actuels d'un employe) se represente a chaque redemarrage du
  // serveur et re-ajouterait silencieusement un role qu'un marchand aurait volontairement retire a un
  // employe apres coup - ce qui viderait de son sens l'independance nouvellement introduite entre ces roles.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS roles_migres JSONB NOT NULL DEFAULT '[]'::jsonb");
  // Pont IzyFacture (25 septembre 2026) : cle d'API IzyFacture du marchand, stockee CHIFFREE (voir
  // crypto-util.js - jamais en clair en base) et bascule "creer automatiquement les factures". NULL/false
  // par defaut : aucun marchand existant n'a la facturation automatique active tant qu'il n'a pas lui-meme
  // enregistre sa cle depuis /admin.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS izyfacture_api_key TEXT");
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS izyfacture_auto_facturation BOOLEAN NOT NULL DEFAULT false");
  // Facturation IzyFacture rendue option payante (26 septembre 2026, meme principe que Stock illimite/Lien
  // de commande/Notifications de statut) : reservee, comme les 3 precedentes, aux marchands pour qui LE
  // SUPER-ADMINISTRATEUR l'a explicitement debloquee (voir PUT /api/marchands/:id/options-payantes). Faux
  // par defaut : tant qu'elle n'est pas debloquee, le bloc "Facturation IzyFacture" (onglet Parametres) et
  // la colonne "Facture" (onglet Commandes) restent totalement invisibles cote marchand, et les routes
  // /api/:id/izyfacture/* refusent toute action meme par appel direct a l'API (voir server.js).
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_facturation_izyfacture BOOLEAN NOT NULL DEFAULT false");
  // Dernier echec de LIVRAISON reel (pas d'envoi) d'une alerte au numero de notification du marchand,
  // signale par Meta via l'evenement "statuses" du webhook (voir server.js, POST /webhook) - jamais via la
  // reponse HTTP synchrone de l'envoi, qui ne confirme que l'acceptation du message par Meta, pas sa
  // livraison reelle sur le telephone (Etape 25, 27 septembre 2026, suite a un souci de notification signale
  // par un marchand ou "Tester l'alerte maintenant" affichait "Reussi" sans que rien n'arrive vraiment).
  // NULL par defaut (aucun echec connu). Forme : {horodatage, destinataire, wamid, code, titre, message}.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS derniere_erreur_alerte JSONB");
  // Marchand HYBRIDE (Etape 47) : second volet accorde par le super-administrateur seul ("catalogue" ou
  // "service", toujours different de `type`, qui reste le volet principal choisi a la creation). NULL pour
  // tous les marchands existants : ils gardent exactement leur comportement d'avant. L'etat du second
  // moteur est conserve sous une cle d'etat separee (voir cleEtatSecondaire dans server.js), donc retirer le
  // second volet ne supprime JAMAIS ses donnees.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS module_secondaire TEXT");
  // Filigrane du logo /admin en arriere-plan de la zone de contenu, pour personnaliser l'espace de travail
  // de chaque marchand (29 septembre 2026) - voir appliquerFiligraneLogo() dans admin.html. Vrai par
  // defaut (DEFAULT true, donc backfille automatiquement TOUS les marchands existants a l'ajout de cette
  // colonne) : affiche automatiquement des qu'un marchand a un logo (comportement "automatique" choisi),
  // desactivable ensuite au cas par cas via une case a cocher dans Mon compte si un logo particulier rend
  // mal en filigrane (fond plein, contraste genant...). Sans effet tant que logo_url est NULL.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS filigrane_logo_actif BOOLEAN NOT NULL DEFAULT true");
  // Caisse POS (29 septembre 2026, meme principe que Stock illimite/Lien de commande/Notifications de
  // statut/Facturation IzyFacture) : encaissement en boutique physique via /admin (nouveau role employe
  // "caisse"), qui decremente le MEME stock que le bot WhatsApp - voir creerVentePos dans conversation.js.
  // Reservee, comme les 4 precedentes, aux marchands pour qui LE SUPER-ADMINISTRATEUR l'a explicitement
  // debloquee (voir PUT /api/marchands/:id/options-payantes). Faux par defaut : tant qu'elle n'est pas
  // debloquee, l'onglet Caisse et le role employe "caisse" restent totalement invisibles cote marchand, et
  // la route POST /api/:id/pos/vente refuse toute action meme par appel direct a l'API (voir server.js).
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_caisse_pos BOOLEAN NOT NULL DEFAULT false");
  // Etape 78 : option payante « Vente en gros » (grille de prix par palier, liste de grossistes, identification WhatsApp / caisse).
  // Comme les precedentes : debloquee UNIQUEMENT par le super-administrateur (PUT /api/marchands/:id/options-payantes), faux par defaut.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_vente_gros BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_enseigne BOOLEAN NOT NULL DEFAULT false"); // Etape 84
  // Etape 87 : mode « Caisse seule » (point de vente sans WhatsApp). Debloque UNIQUEMENT par le super-administrateur (PUT /api/marchands/:id/options-payantes), faux par defaut.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_caisse_seule BOOLEAN NOT NULL DEFAULT false");
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_restauration BOOLEAN NOT NULL DEFAULT false"); // Etape 89
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_clients_credit BOOLEAN NOT NULL DEFAULT false"); // Etape 90
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_hors_ligne BOOLEAN NOT NULL DEFAULT false"); // Etape 91
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS option_cuisine_commande BOOLEAN NOT NULL DEFAULT false"); // Etape 104
  // Etape 76 : numeros SUPPLEMENTAIRES recevant les alertes (commande, conseiller humain, rendez-vous...). Option payante : le
  // QUOTA (nb_numeros_notification_supp, 0 = option fermee) n'est reglable que par le super-administrateur ; la liste
  // elle-meme (numeros_notification_supp) est remplie par le marchand dans la limite de ce quota. Le numero historique
  // (phone_notification) reste a part, toujours disponible.
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS nb_numeros_notification_supp INTEGER NOT NULL DEFAULT 0");
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS numeros_notification_supp JSONB NOT NULL DEFAULT '[]'::jsonb");
  // Etape 80 : nombre de photos envoyees AUTOMATIQUEMENT quand le client choisit une chambre ou un service (1 = photo de couverture, 3 = toutes).
  // Reglable par le SEUL super-administrateur (chaque photo est un message WhatsApp facture par Meta).
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS nb_photos_auto INTEGER NOT NULL DEFAULT 1");
  // Etape 85 : reglages de notification et de reduction des couts Meta (alertes WhatsApp commande/RDV en option payante,
  // regroupement, rappels, modeles hors fenetre). NULL = marchand HISTORIQUE : comportement inchange (voir reglagesNotifDe).
  await pool.query("ALTER TABLE merchants ADD COLUMN IF NOT EXISTS reglages_notif JSONB");
  // Etape 94 : points de vente multiples. Table a part (une ligne par marchand concerne) : `principal` = compte principal d'un point secondaire (NULL pour le compte
  // principal lui-meme) ; `nb_points` = quota de points (principal compris), fixe par le SEUL super-administrateur. Aucune colonne ajoutee a « merchants ».
  await pool.query("CREATE TABLE IF NOT EXISTS merchant_groupe (merchant_id TEXT PRIMARY KEY, principal TEXT, nb_points INTEGER NOT NULL DEFAULT 1)");
  await pool.query("ALTER TABLE merchant_groupe ADD COLUMN IF NOT EXISTS type_point TEXT"); // Etape 95 : « entrepot » pour un point sans caisse ni vente
}

// Etape 94 : lit les liens de groupe (points de vente) et les applique aux fiches marchands (pointDe, nbPointsVente). En mode fichier, ces champs sont deja dans merchants.json.
async function appliquerGroupes(marchands) {
  if (!pool || !Array.isArray(marchands)) return marchands;
  try {
    await ensureMerchantsTable();
    const res = await pool.query("SELECT merchant_id, principal, nb_points, type_point FROM merchant_groupe");
    const parId = {}; res.rows.forEach((r) => { parId[r.merchant_id] = r; });
    marchands.forEach((m) => { const g = parId[m.id]; if (g) { m.pointDe = g.principal || null; if (g.type_point === "entrepot") m.typePoint = "entrepot"; if (!g.principal) m.nbPointsVente = Number.isInteger(g.nb_points) && g.nb_points >= 1 ? g.nb_points : 1; } });
  } catch (erreur) { console.error("Lecture des groupes de points de vente :", erreur); }
  return marchands;
}

// Etape 94 : enregistre le lien de groupe d'un marchand. champs = { pointDe?: id du principal | null, nbPointsVente?: entier }.
async function setMerchantGroupe(id, champs) {
  const c = champs || {};
  if (pool) {
    await ensureMerchantsTable();
    const actuel = await pool.query("SELECT principal, nb_points, type_point FROM merchant_groupe WHERE merchant_id = $1", [id]);
    const principal = c.pointDe !== undefined ? (c.pointDe || null) : (actuel.rows[0] ? actuel.rows[0].principal : null);
    const nb = c.nbPointsVente !== undefined ? c.nbPointsVente : (actuel.rows[0] ? actuel.rows[0].nb_points : 1);
    const typePoint = c.typePoint !== undefined ? (c.typePoint || null) : (actuel.rows[0] ? actuel.rows[0].type_point : null);
    await pool.query("INSERT INTO merchant_groupe (merchant_id, principal, nb_points, type_point) VALUES ($1,$2,$3,$4) ON CONFLICT (merchant_id) DO UPDATE SET principal=$2, nb_points=$3, type_point=$4", [id, principal, nb, typePoint]);
    return;
  }
  const liste = fs.existsSync(MERCHANTS_FILE) ? JSON.parse(fs.readFileSync(MERCHANTS_FILE, "utf8")) : [];
  const idx = liste.findIndex((x) => x.id === id);
  if (idx === -1) return;
  if (c.pointDe !== undefined) liste[idx].pointDe = c.pointDe || null;
  if (c.nbPointsVente !== undefined) liste[idx].nbPointsVente = c.nbPointsVente;
  if (c.typePoint !== undefined) liste[idx].typePoint = c.typePoint || null;
  fs.writeFileSync(MERCHANTS_FILE, JSON.stringify(liste, null, 2));
}

// Cles de migration connues pour les roles employe (voir migrerRolesEmployes ci-dessous). Un marchand cree
// APRES l'introduction de ces migrations (voir POST /api/marchands dans server.js) n'a jamais connu
// l'ancien regroupement de roles - il est cree directement avec toutes ces cles deja marquees "appliquees",
// pour qu'un de ses employes puisse avoir par exemple "tableaudebord" sans "rapports" des le depart, sans
// qu'un redemarrage ulterieur du serveur ne revienne dessus.
const CLES_MIGRATIONS_ROLES_CONNUES = [
  "commandes_depuis_conversations",
  "tableaudebord_depuis_parametres",
  "rapports_depuis_tableaudebord",
  "inventaire_depuis_rapports"
];

// Migrations ponctuelles (25 septembre 2026) sur les roles employe (voir ROLES_EMPLOYE_VALIDES dans
// server.js) : des roles autrefois regroupes avec un autre deviennent independants, et on ajoute
// automatiquement le nouveau role a tout employe qui beneficiait deja de l'acces via l'ancien
// regroupement, pour ne retirer d'acces a personne au moment du changement.
//   - "commandes" : jusque-la rattache au role "conversations" (marchands catalogue uniquement).
//   - "tableaudebord" : jusque-la rattache au role "parametres" (Tableau de bord commun aux deux types de
//     marchand).
//   - "rapports" : jusque-la rattache au role "tableaudebord" (Rapports et Inventaire, marchand catalogue
//     uniquement).
//   - "inventaire" : jusque-la rattache au role "rapports" (l'onglet unique "Rapports" scinde en deux,
//     marchand catalogue uniquement).
// IMPORTANT : chaque cle de migration ne s'applique QU'UNE SEULE FOIS par marchand (voir roles_migres,
// ensureMerchantsTable) - une fois marquee, elle n'est plus jamais reappliquee, meme a un futur
// redemarrage du serveur. Sans ca, un marchand qui retirerait volontairement "rapports" a un employe ayant
// gardé "tableaudebord" se le verrait silencieusement rendre au prochain redemarrage : la migration se
// re-representerait indefiniment puisqu'elle ne fait que regarder les roles ACTUELS de l'employe, sans se
// souvenir qu'elle a deja fait son travail une fois. Les quatre cles sont verifiees DANS L'ORDRE pour
// chaque marchand a sa toute premiere migration (parametres -> tableaudebord d'abord, PUIS tableaudebord ->
// rapports, PUIS rapports -> inventaire juste apres, sur le tableau de roles deja mis a jour a chaque
// etape) : un employe qui n'a jamais eu que "parametres" recoit donc bien "tableaudebord", "rapports" ET
// "inventaire" en une seule passe, meme si ce marchand n'a jamais ete migre auparavant.
// Mute et persiste directement les marchands concernes (un seul insertMerchant meme si plusieurs cles
// s'appliquent au meme marchand), puis retourne la liste (inchangee dans son contenu, sauf les roles et
// roles_migres migres).
async function migrerRolesEmployes(marchands) {
  for (const m of marchands) {
    const dejaAppliquees = new Set(Array.isArray(m.rolesMigres) ? m.rolesMigres : []);
    let modifie = false;

    if (!dejaAppliquees.has("commandes_depuis_conversations")) {
      if (m.type === "catalogue" && Array.isArray(m.employes)) {
        for (const emp of m.employes) {
          if (Array.isArray(emp.roles) && emp.roles.indexOf("conversations") !== -1 && emp.roles.indexOf("commandes") === -1) {
            emp.roles.push("commandes");
          }
        }
      }
      dejaAppliquees.add("commandes_depuis_conversations");
      modifie = true;
    }

    if (!dejaAppliquees.has("tableaudebord_depuis_parametres")) {
      if (Array.isArray(m.employes)) {
        for (const emp of m.employes) {
          if (Array.isArray(emp.roles) && emp.roles.indexOf("parametres") !== -1 && emp.roles.indexOf("tableaudebord") === -1) {
            emp.roles.push("tableaudebord");
          }
        }
      }
      dejaAppliquees.add("tableaudebord_depuis_parametres");
      modifie = true;
    }

    if (!dejaAppliquees.has("rapports_depuis_tableaudebord")) {
      if (m.type === "catalogue" && Array.isArray(m.employes)) {
        for (const emp of m.employes) {
          if (Array.isArray(emp.roles) && emp.roles.indexOf("tableaudebord") !== -1 && emp.roles.indexOf("rapports") === -1) {
            emp.roles.push("rapports");
          }
        }
      }
      dejaAppliquees.add("rapports_depuis_tableaudebord");
      modifie = true;
    }

    if (!dejaAppliquees.has("inventaire_depuis_rapports")) {
      if (m.type === "catalogue" && Array.isArray(m.employes)) {
        for (const emp of m.employes) {
          if (Array.isArray(emp.roles) && emp.roles.indexOf("rapports") !== -1 && emp.roles.indexOf("inventaire") === -1) {
            emp.roles.push("inventaire");
          }
        }
      }
      dejaAppliquees.add("inventaire_depuis_rapports");
      modifie = true;
    }

    if (modifie) {
      m.rolesMigres = Array.from(dejaAppliquees);
      await insertMerchant(m);
    }
  }
  return marchands;
}

// Etape 66 : le champ `moduleSecondaire` (colonne module_secondaire) contient jusqu'a DEUX volets secondaires
// separes par une virgule ("service", "service,hebergement"...). Valeur inconnue ou doublon : ignore.
function normaliserModulesSecondaires(brut) {
  const liste = Array.isArray(brut) ? brut : String(brut || "").split(",");
  const vus = [];
  liste.forEach((v) => {
    const t = String(v || "").trim();
    if ((t === "catalogue" || t === "service" || t === "hebergement" || t === "transport") && vus.indexOf(t) === -1) vus.push(t);
  });
  return vus.slice(0, 3).join(",") || null; // Etape 74 : jusqu'a trois volets secondaires (quatre volets au total)
}

// ---------------- Etape 85 : reglages de notification / reduction des couts Meta ----------------
// Un marchand HISTORIQUE (colonne NULL) garde EXACTEMENT son comportement d'avant : alertes WhatsApp commande/RDV actives,
// rappels et modeles hors fenetre actifs, aucun regroupement. Un marchand CREE APRES cette etape demarre avec les options
// payantes FERMEES (alertes WhatsApp commande/RDV, rappels de RDV hors fenetre de 24 h) : seul le super-administrateur les ouvre.
// `regroupementMinimumMinutes` (plancher) n'est reglable que par le super-administrateur ; `regroupementMinutes` par le marchand.
const CHOIX_REGROUPEMENT_MINUTES = [0, 5, 10, 15, 30];
const REGLAGES_NOTIF_HISTORIQUE = { alertesWhatsapp: true, rappelsRdv: true, regroupementMinutes: 0, regroupementMinimumMinutes: 0, pastillesInitialisees: false };
const REGLAGES_NOTIF_NOUVEAU = { alertesWhatsapp: false, rappelsRdv: false, regroupementMinutes: 10, regroupementMinimumMinutes: 0, pastillesInitialisees: true };
function entierChoisi(v, choix, defaut) { const n = Number(v); return choix.indexOf(n) !== -1 ? n : defaut; }
function normaliserReglagesNotif(r) {
  const b = r && typeof r === "object" ? r : {};
  return {
    alertesWhatsapp: b.alertesWhatsapp === true,
    rappelsRdv: b.rappelsRdv === true,
    regroupementMinutes: entierChoisi(b.regroupementMinutes, CHOIX_REGROUPEMENT_MINUTES, 10),
    regroupementMinimumMinutes: entierChoisi(b.regroupementMinimumMinutes, CHOIX_REGROUPEMENT_MINUTES, 0),
    // Pastilles : une fois initialisees (a la premiere lecture des compteurs), les elements deja Confirme sont consideres comme vus.
    pastillesInitialisees: b.pastillesInitialisees === true
  };
}
// Reglages EFFECTIFS d'un marchand (historique ou non), avec le plafond propre a l'enseigne : l'intervalle ne peut pas depasser
// la moitie du delai minimum de retrait des magasins (`plafondMinutes`, fourni par l'appelant qui connait les magasins).
function reglagesNotifDe(m, plafondMinutes) {
  const r = m && m.reglagesNotif ? normaliserReglagesNotif(m.reglagesNotif) : Object.assign({}, REGLAGES_NOTIF_HISTORIQUE);
  let intervalle = Math.max(r.regroupementMinutes, r.regroupementMinimumMinutes);
  if (Number.isFinite(plafondMinutes) && plafondMinutes >= 0) intervalle = Math.min(intervalle, Math.floor(plafondMinutes));
  r.intervalleEffectifMinutes = intervalle;
  r.plafondMinutes = Number.isFinite(plafondMinutes) ? Math.floor(plafondMinutes) : null;
  return r;
}

function defaultMerchantFromEnv() {
  // Migration automatique : recree le marchand historique "default" a partir des variables
  // d'environnement existantes, pour que les installations deja en production ne perdent rien.
  return {
    id: "default",
    nom: "Marchand par defaut",
    type: "catalogue",
    phoneNumberId: process.env.PHONE_NUMBER_ID || null,
    adminUser: process.env.ADMIN_USER || "admin",
    adminPassword: process.env.ADMIN_PASSWORD || null,
    phoneNotification: null,
    actif: true,
    employes: [],
    logoUrl: null,
    imageAccueilWhatsappUrl: null,
    numeroWhatsappPublic: null,
    optionStockIllimite: false,
    optionLienCommande: false,
    optionNotificationsStatut: false,
    // Marchand HISTORIQUE (pas nouvellement cree) : contrairement a un marchand cree via l'API (voir
    // insertMerchant), on ne suppose rien - il peut deja avoir des employes avec d'anciens roles regroupes,
    // donc [] (a migrer normalement) plutot que CLES_MIGRATIONS_ROLES_CONNUES.
    rolesMigres: [],
    izyfactureApiKey: null,
    izyfactureAutoFacturation: false,
    optionFacturationIzyfacture: false,
    filigraneLogoActif: true,
    optionCaissePos: false,
    optionVenteGros: false,
    optionEnseigne: false,
    optionCaisseSeule: false,
    optionRestauration: false,
    optionClientsCredit: false,
    optionHorsLigne: false,
    optionCuisineCommande: false, // Etape 104
    nbNumerosNotificationSupp: 0,
    numerosNotificationSupp: [],
    nbPhotosAuto: 1
  };
}

// A appeler une fois au demarrage. Retourne la liste des marchands connus (cree le marchand "default"
// s'il n'y en a encore aucun).
async function initRegistry() {
  if (pool) {
    await ensureMerchantsTable();
    const res = await pool.query("SELECT id, nom, type, phone_number_id, admin_user, admin_password, phone_notification, actif, employes, logo_url, image_accueil_whatsapp_url, numero_whatsapp_public, option_stock_illimite, option_lien_commande, option_notifications_statut, roles_migres, izyfacture_api_key, izyfacture_auto_facturation, option_facturation_izyfacture, derniere_erreur_alerte, filigrane_logo_actif, option_caisse_pos, option_vente_gros, module_secondaire, nb_numeros_notification_supp, numeros_notification_supp, nb_photos_auto, option_enseigne, option_caisse_seule, option_restauration, option_clients_credit, option_hors_ligne, option_cuisine_commande, reglages_notif FROM merchants ORDER BY created_at ASC");
    if (res.rows.length) {
      return migrerRolesEmployes(await appliquerGroupes(res.rows.map(rowToMerchant)));
    }
    const initial = defaultMerchantFromEnv();
    await insertMerchant(initial);
    console.log("Registre des marchands initialise avec le marchand par defaut (migration automatique).");
    return [initial];
  }

  try {
    if (fs.existsSync(MERCHANTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MERCHANTS_FILE, "utf8"));
      if (Array.isArray(parsed) && parsed.length) return migrerRolesEmployes(parsed);
    }
  } catch (erreur) {
    console.error("Erreur de lecture de merchants.json, on repart du registre par defaut :", erreur);
  }
  const initial = [defaultMerchantFromEnv()];
  fs.writeFileSync(MERCHANTS_FILE, JSON.stringify(initial, null, 2));
  return initial;
}

function rowToMerchant(row) {
  return {
    id: row.id,
    nom: row.nom,
    type: row.type,
    phoneNumberId: row.phone_number_id,
    adminUser: row.admin_user,
    adminPassword: row.admin_password,
    phoneNotification: row.phone_notification || null,
    actif: row.actif !== false,
    employes: Array.isArray(row.employes) ? row.employes : [],
    logoUrl: row.logo_url || null,
    imageAccueilWhatsappUrl: row.image_accueil_whatsapp_url || null,
    numeroWhatsappPublic: row.numero_whatsapp_public || null,
    optionStockIllimite: row.option_stock_illimite === true,
    optionLienCommande: row.option_lien_commande === true,
    optionNotificationsStatut: row.option_notifications_statut === true,
    rolesMigres: Array.isArray(row.roles_migres) ? row.roles_migres : [],
    izyfactureApiKey: row.izyfacture_api_key || null,
    izyfactureAutoFacturation: row.izyfacture_auto_facturation === true,
    optionFacturationIzyfacture: row.option_facturation_izyfacture === true,
    derniereErreurAlerte: row.derniere_erreur_alerte || null,
    filigraneLogoActif: row.filigrane_logo_actif !== false,
    optionCaissePos: row.option_caisse_pos === true,
    optionVenteGros: row.option_vente_gros === true,
    optionEnseigne: row.option_enseigne === true, // Etape 84
    optionCaisseSeule: row.option_caisse_seule === true, // Etape 87
    optionRestauration: row.option_restauration === true, // Etape 89
    optionClientsCredit: row.option_clients_credit === true, // Etape 90
    optionHorsLigne: row.option_hors_ligne === true, // Etape 91
    optionCuisineCommande: row.option_cuisine_commande === true, // Etape 104
    // Etape 66 : liste (max 2) de volets secondaires separes par une virgule, ex. "service,hebergement".
    moduleSecondaire: normaliserModulesSecondaires(row.module_secondaire),
    // Etape 76 : quota (super-administrateur seul) et liste (marchand) des numeros supplementaires d'alerte.
    nbNumerosNotificationSupp: Number.isInteger(row.nb_numeros_notification_supp) && row.nb_numeros_notification_supp > 0 ? row.nb_numeros_notification_supp : 0,
    numerosNotificationSupp: Array.isArray(row.numeros_notification_supp) ? row.numeros_notification_supp.map(String) : [],
    nbPhotosAuto: row.nb_photos_auto === 3 ? 3 : 1,
    reglagesNotif: row.reglages_notif && typeof row.reglages_notif === "object" ? normaliserReglagesNotif(row.reglages_notif) : null // Etape 85
  };
}

async function insertMerchant(m) {
  if (pool) {
    await ensureMerchantsTable();
    await pool.query(
      "INSERT INTO merchants (id, nom, type, phone_number_id, admin_user, admin_password, phone_notification, actif, employes, logo_url, image_accueil_whatsapp_url, numero_whatsapp_public, option_stock_illimite, option_lien_commande, option_notifications_statut, roles_migres, izyfacture_api_key, izyfacture_auto_facturation, option_facturation_izyfacture, derniere_erreur_alerte, filigrane_logo_actif, option_caisse_pos, option_vente_gros, module_secondaire, nb_numeros_notification_supp, numeros_notification_supp, nb_photos_auto, option_enseigne, option_caisse_seule, option_restauration, option_clients_credit, option_hors_ligne, option_cuisine_commande, reglages_notif) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$18,$19,$20::jsonb,$21,$22,$23,$24,$25,$26::jsonb,$27,$28,$29,$30,$31,$32,$33,$34::jsonb) " +
        "ON CONFLICT (id) DO UPDATE SET nom=$2, type=$3, phone_number_id=$4, admin_user=$5, admin_password=$6, phone_notification=$7, actif=$8, employes=$9::jsonb, logo_url=$10, image_accueil_whatsapp_url=$11, numero_whatsapp_public=$12, option_stock_illimite=$13, option_lien_commande=$14, option_notifications_statut=$15, roles_migres=$16::jsonb, izyfacture_api_key=$17, izyfacture_auto_facturation=$18, option_facturation_izyfacture=$19, derniere_erreur_alerte=$20::jsonb, filigrane_logo_actif=$21, option_caisse_pos=$22, option_vente_gros=$23, module_secondaire=$24, nb_numeros_notification_supp=$25, numeros_notification_supp=$26::jsonb, nb_photos_auto=$27, option_enseigne=$28, option_caisse_seule=$29, option_restauration=$30, option_clients_credit=$31, option_hors_ligne=$32, option_cuisine_commande=$33, reglages_notif=$34::jsonb",
      // rolesMigres absent (nouveau marchand cree via l'API, voir server.js POST /api/marchands) -> on
      // suppose qu'il n'a jamais connu l'ancien regroupement de roles, donc toutes les cles de migration
      // connues sont deja "appliquees" par defaut (rien a migrer pour un marchand qui vient de naitre).
      [m.id, m.nom, m.type, m.phoneNumberId, m.adminUser, m.adminPassword, m.phoneNotification || null, m.actif !== false, JSON.stringify(m.employes || []), m.logoUrl || null, m.imageAccueilWhatsappUrl || null, m.numeroWhatsappPublic || null, !!m.optionStockIllimite, !!m.optionLienCommande, !!m.optionNotificationsStatut, JSON.stringify(Array.isArray(m.rolesMigres) ? m.rolesMigres : CLES_MIGRATIONS_ROLES_CONNUES), m.izyfactureApiKey || null, !!m.izyfactureAutoFacturation, !!m.optionFacturationIzyfacture, JSON.stringify(m.derniereErreurAlerte || null), m.filigraneLogoActif !== false, !!m.optionCaissePos, !!m.optionVenteGros, normaliserModulesSecondaires(m.moduleSecondaire), Number.isInteger(m.nbNumerosNotificationSupp) && m.nbNumerosNotificationSupp > 0 ? m.nbNumerosNotificationSupp : 0, JSON.stringify(Array.isArray(m.numerosNotificationSupp) ? m.numerosNotificationSupp : []), m.nbPhotosAuto === 3 ? 3 : 1, !!m.optionEnseigne, !!m.optionCaisseSeule, m.optionRestauration === true, m.optionClientsCredit === true, m.optionHorsLigne === true, m.optionCuisineCommande === true, m.reglagesNotif ? JSON.stringify(normaliserReglagesNotif(m.reglagesNotif)) : null]
    );
    return;
  }
  const liste = fs.existsSync(MERCHANTS_FILE) ? JSON.parse(fs.readFileSync(MERCHANTS_FILE, "utf8")) : [];
  if (!Array.isArray(m.rolesMigres)) m.rolesMigres = CLES_MIGRATIONS_ROLES_CONNUES.slice();
  const idx = liste.findIndex((x) => x.id === m.id);
  if (idx === -1) liste.push(m); else liste[idx] = m;
  fs.writeFileSync(MERCHANTS_FILE, JSON.stringify(liste, null, 2));
}

// Lit la fiche COMPLETE d'un marchand (utilisee en interne par addEmploye/updateEmploye/deleteEmploye pour
// lire son tableau `employes` avant de le muter puis le reecrire via insertMerchant). Retourne null si ce
// marchand n'existe pas.
async function getMerchantRecord(id) {
  if (pool) {
    await ensureMerchantsTable();
    const res = await pool.query(
      "SELECT id, nom, type, phone_number_id, admin_user, admin_password, phone_notification, actif, employes, logo_url, image_accueil_whatsapp_url, numero_whatsapp_public, option_stock_illimite, option_lien_commande, option_notifications_statut, roles_migres, izyfacture_api_key, izyfacture_auto_facturation, option_facturation_izyfacture, derniere_erreur_alerte, filigrane_logo_actif, option_caisse_pos, option_vente_gros, module_secondaire, nb_numeros_notification_supp, numeros_notification_supp, nb_photos_auto, option_enseigne, option_caisse_seule, option_restauration, option_clients_credit, option_hors_ligne, option_cuisine_commande, reglages_notif FROM merchants WHERE id = $1",
      [id]
    );
    if (!res.rows.length) return null;
    return rowToMerchant(res.rows[0]);
  }
  const liste = fs.existsSync(MERCHANTS_FILE) ? JSON.parse(fs.readFileSync(MERCHANTS_FILE, "utf8")) : [];
  return liste.find((x) => x.id === id) || null;
}

// Ajoute un nouveau marchand au registre (utilise lors de l'onboarding manuel d'un nouveau marchand).
async function addMerchant(m) {
  await insertMerchant(m);
  return m;
}

// Met a jour un ou plusieurs champs (identifiants de connexion et/ou numero de notification personnel)
// d'UN marchand existant, sans toucher a ses autres champs (nom, type, phone_number_id). Utilise pour :
// la creation d'un mot de passe initial par le super-administrateur, la reinitialisation d'un mot de
// passe oublie, le changement de mot de passe par le marchand lui-meme, et la configuration du numero de
// notification (celui qui recoit un message WhatsApp quand un client demande a parler a un humain).
// Retourne le marchand mis a jour, ou null s'il n'existe pas.
async function updateMerchantFields(id, patch) {
  if (pool) {
    await ensureMerchantsTable();
    // IMPORTANT : cette lecture doit inclure TOUTES les colonnes que rowToMerchant() lit, meme celles que
    // cette fonction ne modifie jamais elle-meme (employes, logo_url...) - sinon rowToMerchant() leur
    // applique sa valeur par defaut (employes: [], logoUrl: null) et l'ecriture plus bas (insertMerchant,
    // un UPSERT qui reecrit TOUTES les colonnes) efface silencieusement la vraie valeur en base. C'etait le
    // cas pour "employes" avant ce correctif : changer par ex. le numero de notification d'un marchand
    // ayant des employes les supprimait tous sans le vouloir.
    const res = await pool.query(
      "SELECT id, nom, type, phone_number_id, admin_user, admin_password, phone_notification, actif, employes, logo_url, image_accueil_whatsapp_url, numero_whatsapp_public, option_stock_illimite, option_lien_commande, option_notifications_statut, roles_migres, izyfacture_api_key, izyfacture_auto_facturation, option_facturation_izyfacture, derniere_erreur_alerte, filigrane_logo_actif, option_caisse_pos, option_vente_gros, module_secondaire, nb_numeros_notification_supp, numeros_notification_supp, nb_photos_auto, option_enseigne, option_caisse_seule, option_restauration, option_clients_credit, option_hors_ligne, option_cuisine_commande, reglages_notif FROM merchants WHERE id = $1",
      [id]
    );
    if (!res.rows.length) return null;
    const m = rowToMerchant(res.rows[0]);
    if (patch.adminUser !== undefined) m.adminUser = patch.adminUser;
    if (patch.adminPassword !== undefined) m.adminPassword = patch.adminPassword;
    if (patch.phoneNotification !== undefined) m.phoneNotification = patch.phoneNotification;
    if (patch.actif !== undefined) m.actif = !!patch.actif;
    if (patch.logoUrl !== undefined) m.logoUrl = patch.logoUrl || null;
    if (patch.imageAccueilWhatsappUrl !== undefined) m.imageAccueilWhatsappUrl = patch.imageAccueilWhatsappUrl || null;
    if (patch.numeroWhatsappPublic !== undefined) m.numeroWhatsappPublic = patch.numeroWhatsappPublic || null;
    if (patch.optionStockIllimite !== undefined) m.optionStockIllimite = !!patch.optionStockIllimite;
    if (patch.optionLienCommande !== undefined) m.optionLienCommande = !!patch.optionLienCommande;
    if (patch.optionNotificationsStatut !== undefined) m.optionNotificationsStatut = !!patch.optionNotificationsStatut;
    // Pont IzyFacture : izyfactureApiKey doit arriver ICI deja chiffree (voir crypto-util.js) - cette
    // fonction ne chiffre rien elle-meme, elle stocke tel quel ce qu'on lui donne. Une chaine vide efface la
    // cle enregistree (autoFacturation repasse alors a false cote appelant, voir server.js).
    if (patch.izyfactureApiKey !== undefined) m.izyfactureApiKey = patch.izyfactureApiKey || null;
    if (patch.izyfactureAutoFacturation !== undefined) m.izyfactureAutoFacturation = !!patch.izyfactureAutoFacturation;
    if (patch.optionFacturationIzyfacture !== undefined) m.optionFacturationIzyfacture = !!patch.optionFacturationIzyfacture;
    if (patch.filigraneLogoActif !== undefined) m.filigraneLogoActif = !!patch.filigraneLogoActif;
    if (patch.optionCaissePos !== undefined) m.optionCaissePos = !!patch.optionCaissePos;
    if (patch.optionVenteGros !== undefined) m.optionVenteGros = !!patch.optionVenteGros;
    if (patch.optionEnseigne !== undefined) m.optionEnseigne = !!patch.optionEnseigne;
    if (patch.optionCaisseSeule !== undefined) m.optionCaisseSeule = !!patch.optionCaisseSeule;
    if (patch.optionRestauration !== undefined) m.optionRestauration = !!patch.optionRestauration;
    if (patch.optionClientsCredit !== undefined) m.optionClientsCredit = !!patch.optionClientsCredit;
    if (patch.optionHorsLigne !== undefined) m.optionHorsLigne = !!patch.optionHorsLigne;
    if (patch.optionCuisineCommande !== undefined) m.optionCuisineCommande = patch.optionCuisineCommande === true;
    if (patch.moduleSecondaire !== undefined) m.moduleSecondaire = normaliserModulesSecondaires(patch.moduleSecondaire);
    if (patch.nbNumerosNotificationSupp !== undefined) m.nbNumerosNotificationSupp = patch.nbNumerosNotificationSupp;
    if (patch.numerosNotificationSupp !== undefined) m.numerosNotificationSupp = patch.numerosNotificationSupp;
    if (patch.nbPhotosAuto !== undefined) m.nbPhotosAuto = patch.nbPhotosAuto === 3 ? 3 : 1;
    if (patch.reglagesNotif !== undefined) m.reglagesNotif = patch.reglagesNotif ? normaliserReglagesNotif(patch.reglagesNotif) : null;
    // Dernier echec de livraison d'alerte signale par Meta (voir POST /webhook, Etape 25) - `null` explicite
    // accepte (efface volontairement l'ancien echec affiche), jamais reecrit avec une valeur "vide" par erreur.
    if (patch.derniereErreurAlerte !== undefined) m.derniereErreurAlerte = patch.derniereErreurAlerte || null;
    // NOUVEAU : nom affiche et phone_number_id WhatsApp corrigeables apres coup (ex: faute de frappe a la
    // creation). Volontairement PAS "id" ni "type" ici : "id" sert de cle a tout l'etat deja persiste
    // (app_state, journal des conversations) et de cle aux sessions/moteurs EN MEMOIRE — le changer
    // orphelinerait tout l'historique existant sans un vrai outil de migration. "type" determine quel
    // moteur de conversation (catalogue/service) tourne, avec une forme d'etat totalement differente : le
    // changer casserait la lecture de l'etat deja enregistre. Si l'un ou l'autre est errone, il est plus
    // sur de supprimer ce marchand (voir deleteMerchant) et d'en recreer un avec les bonnes valeurs.
    if (patch.nom !== undefined) m.nom = patch.nom;
    if (patch.phoneNumberId !== undefined) m.phoneNumberId = patch.phoneNumberId || null;
    await insertMerchant(m);
    return m;
  }

  const liste = fs.existsSync(MERCHANTS_FILE) ? JSON.parse(fs.readFileSync(MERCHANTS_FILE, "utf8")) : [];
  const idx = liste.findIndex((x) => x.id === id);
  if (idx === -1) return null;
  if (patch.adminUser !== undefined) liste[idx].adminUser = patch.adminUser;
  if (patch.adminPassword !== undefined) liste[idx].adminPassword = patch.adminPassword;
  if (patch.phoneNotification !== undefined) liste[idx].phoneNotification = patch.phoneNotification;
  if (patch.actif !== undefined) liste[idx].actif = !!patch.actif;
  if (patch.nom !== undefined) liste[idx].nom = patch.nom;
  if (patch.phoneNumberId !== undefined) liste[idx].phoneNumberId = patch.phoneNumberId || null;
  if (patch.logoUrl !== undefined) liste[idx].logoUrl = patch.logoUrl || null;
  if (patch.imageAccueilWhatsappUrl !== undefined) liste[idx].imageAccueilWhatsappUrl = patch.imageAccueilWhatsappUrl || null;
  if (patch.numeroWhatsappPublic !== undefined) liste[idx].numeroWhatsappPublic = patch.numeroWhatsappPublic || null;
  if (patch.optionStockIllimite !== undefined) liste[idx].optionStockIllimite = !!patch.optionStockIllimite;
  if (patch.optionLienCommande !== undefined) liste[idx].optionLienCommande = !!patch.optionLienCommande;
  if (patch.optionNotificationsStatut !== undefined) liste[idx].optionNotificationsStatut = !!patch.optionNotificationsStatut;
  if (patch.izyfactureApiKey !== undefined) liste[idx].izyfactureApiKey = patch.izyfactureApiKey || null;
  if (patch.izyfactureAutoFacturation !== undefined) liste[idx].izyfactureAutoFacturation = !!patch.izyfactureAutoFacturation;
  if (patch.optionFacturationIzyfacture !== undefined) liste[idx].optionFacturationIzyfacture = !!patch.optionFacturationIzyfacture;
  if (patch.filigraneLogoActif !== undefined) liste[idx].filigraneLogoActif = !!patch.filigraneLogoActif;
  if (patch.optionCaissePos !== undefined) liste[idx].optionCaissePos = !!patch.optionCaissePos;
  if (patch.optionVenteGros !== undefined) liste[idx].optionVenteGros = !!patch.optionVenteGros;
  if (patch.optionEnseigne !== undefined) liste[idx].optionEnseigne = !!patch.optionEnseigne;
  if (patch.optionCaisseSeule !== undefined) liste[idx].optionCaisseSeule = !!patch.optionCaisseSeule;
  if (patch.optionRestauration !== undefined) liste[idx].optionRestauration = !!patch.optionRestauration;
  if (patch.optionClientsCredit !== undefined) liste[idx].optionClientsCredit = !!patch.optionClientsCredit;
  if (patch.optionHorsLigne !== undefined) liste[idx].optionHorsLigne = !!patch.optionHorsLigne;
  if (patch.optionCuisineCommande !== undefined) liste[idx].optionCuisineCommande = patch.optionCuisineCommande === true;
  if (patch.moduleSecondaire !== undefined) liste[idx].moduleSecondaire = normaliserModulesSecondaires(patch.moduleSecondaire);
  if (patch.nbNumerosNotificationSupp !== undefined) liste[idx].nbNumerosNotificationSupp = patch.nbNumerosNotificationSupp;
  if (patch.numerosNotificationSupp !== undefined) liste[idx].numerosNotificationSupp = patch.numerosNotificationSupp;
  if (patch.nbPhotosAuto !== undefined) liste[idx].nbPhotosAuto = patch.nbPhotosAuto === 3 ? 3 : 1;
  if (patch.reglagesNotif !== undefined) liste[idx].reglagesNotif = patch.reglagesNotif ? normaliserReglagesNotif(patch.reglagesNotif) : null;
  if (patch.derniereErreurAlerte !== undefined) liste[idx].derniereErreurAlerte = patch.derniereErreurAlerte || null;
  fs.writeFileSync(MERCHANTS_FILE, JSON.stringify(liste, null, 2));
  return liste[idx];
}

// Supprime DEFINITIVEMENT un marchand du registre (utilise quand il a ete cree par erreur - ex: mauvais
// "id" ou mauvais type, deux champs volontairement non modifiables ci-dessus - ou quand le marchand quitte
// IzyVendeur). Ne touche PAS a son etat deja enregistre (app_state) ni a son journal de conversations : ces
// donnees restent en base, simplement orphelines (rattachees a un merchant_key qui n'a plus de ligne dans
// "merchants"), ce qui les rend inaccessibles depuis /admin sans jamais les effacer completement - un
// compromis volontairement prudent plutot qu'une suppression en cascade irreversible. Pour un marchand qui
// ne paie plus mais dont on veut garder l'historique, preferer la suspension (updateMerchantFields avec
// {actif:false}) a cette suppression. Retourne true si une ligne a bien ete supprimee, false si ce
// marchand n'existait deja pas.
async function deleteMerchant(id) {
  if (pool) {
    await ensureMerchantsTable();
    const res = await pool.query("DELETE FROM merchants WHERE id = $1", [id]);
    await pool.query("DELETE FROM merchant_groupe WHERE merchant_id = $1", [id]).catch(() => {});
    return res.rowCount > 0;
  }
  const liste = fs.existsSync(MERCHANTS_FILE) ? JSON.parse(fs.readFileSync(MERCHANTS_FILE, "utf8")) : [];
  const idx = liste.findIndex((x) => x.id === id);
  if (idx === -1) return false;
  liste.splice(idx, 1);
  fs.writeFileSync(MERCHANTS_FILE, JSON.stringify(liste, null, 2));
  return true;
}

// ---------------- Employes d'un marchand (comptes a acces restreint) ----------------
// Stockes DANS la fiche du marchand (colonne "employes", tableau JSON) plutot que dans une table a part :
// un employe n'existe jamais independamment d'un marchand, et leur nombre par marchand reste toujours
// petit (quelques employes tout au plus) - inutile d'alourdir le schema d'une table dediee pour ca. Chaque
// employe : { id, nom, identifiant, motDePasseHash, roles: [...] } (voir ROLES_EMPLOYE_VALIDES et le
// controle d'acces dans server.js).

// Ajoute un employe a un marchand existant. Retourne l'employe ajoute, ou null si ce marchand n'existe pas.
async function addEmploye(merchantId, employe) {
  const m = await getMerchantRecord(merchantId);
  if (!m) return null;
  if (!Array.isArray(m.employes)) m.employes = [];
  m.employes.push(employe);
  await insertMerchant(m);
  return employe;
}

// Met a jour un ou plusieurs champs (nom, roles, motDePasseHash) d'UN employe existant, sans toucher aux
// autres. Retourne l'employe mis a jour, ou null si le marchand ou l'employe n'existe pas.
async function updateEmploye(merchantId, employeId, patch) {
  const m = await getMerchantRecord(merchantId);
  if (!m) return null;
  const emp = (m.employes || []).find((e) => e.id === employeId);
  if (!emp) return null;
  if (patch.nom !== undefined) emp.nom = patch.nom;
  if (patch.roles !== undefined) emp.roles = patch.roles;
  if (patch.plafondRemise !== undefined) emp.plafondRemise = patch.plafondRemise;
  if (patch.magasinId !== undefined) { if (patch.magasinId) emp.magasinId = patch.magasinId; else delete emp.magasinId; } // Etape 84 : magasin de rattachement (volet enseigne)
  if (patch.motDePasseHash !== undefined) emp.motDePasseHash = patch.motDePasseHash;
  await insertMerchant(m);
  return emp;
}

// Supprime definitivement un employe. Retourne true si une entree a bien ete supprimee, false sinon
// (marchand ou employe introuvable).
async function deleteEmploye(merchantId, employeId) {
  const m = await getMerchantRecord(merchantId);
  if (!m) return false;
  const avant = (m.employes || []).length;
  m.employes = (m.employes || []).filter((e) => e.id !== employeId);
  if (m.employes.length === avant) return false;
  await insertMerchant(m);
  return true;
}

// ---------------- Etat d'un marchand (catalogue+commandes, ou services+rendez-vous) ----------------

async function ensureAppStateTable() {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS app_state (" +
      "merchant_key TEXT PRIMARY KEY, " +
      "data JSONB NOT NULL, " +
      "updated_at TIMESTAMPTZ NOT NULL DEFAULT now()" +
    ")"
  );
}

// Charge l'etat d'UN marchand (identifie par sa cle = son id dans le registre). `seedFn` fournit l'etat
// de depart si ce marchand n'a encore jamais ete sauvegarde.
async function initMerchantState(merchantKey, seedFn) {
  if (pool) {
    await ensureAppStateTable();
    const res = await pool.query("SELECT data FROM app_state WHERE merchant_key = $1", [merchantKey]);
    if (res.rows.length) {
      console.log("Etat du marchand '" + merchantKey + "' charge depuis PostgreSQL.");
      return res.rows[0].data;
    }
    const initial = seedFn();
    await pool.query("INSERT INTO app_state (merchant_key, data) VALUES ($1, $2)", [merchantKey, initial]);
    console.log("Nouvel etat PostgreSQL initialise pour le marchand '" + merchantKey + "'.");
    return initial;
  }

  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      if (parsed && parsed[merchantKey]) {
        console.log("Etat du marchand '" + merchantKey + "' charge depuis data.json (mode local).");
        return parsed[merchantKey];
      }
    }
  } catch (erreur) {
    console.error("Erreur de lecture de data.json, on repart de l'etat de depart pour '" + merchantKey + "' :", erreur);
  }
  console.log("Aucun etat existant pour '" + merchantKey + "' : demarrage avec l'etat de depart (mode local).");
  return seedFn();
}

// Sauvegarde l'etat courant d'UN marchand.
async function persistMerchantState(merchantKey, state) {
  if (pool) {
    await ensureAppStateTable();
    await pool.query(
      "INSERT INTO app_state (merchant_key, data, updated_at) VALUES ($1, $2, now()) " +
        "ON CONFLICT (merchant_key) DO UPDATE SET data = $2, updated_at = now()",
      [merchantKey, state]
    );
    return;
  }
  let toutEtats = {};
  if (fs.existsSync(DATA_FILE)) {
    try { toutEtats = JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) || {}; } catch (e) { toutEtats = {}; }
  }
  toutEtats[merchantKey] = state;
  fs.writeFileSync(DATA_FILE, JSON.stringify(toutEtats, null, 2));
}

// ---------------- Sessions de conversation des clients (Etape 72) ----------------
//
// Le fil d'une conversation (panier en cours, question en attente, langue choisie, rendez-vous « Nouvelle » en
// attente du « oui »...) n'etait gardee qu'en memoire : un redemarrage de Render (deploiement, plantage, mise en
// veille) la faisait disparaitre. On la garde maintenant dans une table SEPAREE (une petite ligne par client et par
// moteur) plutot que dans l'etat du marchand, qui est reecrit en entier a chaque sauvegarde. `cle` est la cle d'etat
// du moteur (identifiant du marchand, ou « <id>::<volet> », ou « <id>::routeur »).
//
//   - PostgreSQL : table sessions_clients (merchant_key, telephone) -> data JSONB.
//   - Mode local (sans DATABASE_URL) : fichier sessions-clients.json, UNIQUEMENT si IZY_SESSIONS_LOCALES=1 (sinon
//     rien n'est garde, comme avant : les tests et le dev local ne se contaminent pas entre deux demarrages).
//
// Ce n'est PAS le journal des conversations (table conversation_log, consultable dans /admin) : celui-ci n'est jamais
// modifie ni purge par ces fonctions.

const SESSIONS_FILE = path.join(__dirname, "sessions-clients.json");
const SESSIONS_FICHIER_ACTIF = process.env.IZY_SESSIONS_LOCALES === "1";
let sessionsTablePrete = false;
let sessionsFichier = null; // cache memoire du fichier : { [cle]: { [telephone]: { data, updatedAtMs } } }
let sessionsFichierTimer = null;

async function ensureSessionsTable() {
  if (sessionsTablePrete) return;
  await pool.query(
    "CREATE TABLE IF NOT EXISTS sessions_clients (" +
      "merchant_key TEXT NOT NULL, " +
      "telephone TEXT NOT NULL, " +
      "data JSONB NOT NULL, " +
      "updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), " +
      "PRIMARY KEY (merchant_key, telephone)" +
    ")"
  );
  sessionsTablePrete = true;
}

function lireSessionsFichier() {
  if (sessionsFichier) return sessionsFichier;
  try {
    sessionsFichier = fs.existsSync(SESSIONS_FILE) ? (JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8")) || {}) : {};
  } catch (e) { sessionsFichier = {}; }
  return sessionsFichier;
}
function planifierEcritureSessionsFichier() {
  if (sessionsFichierTimer) return;
  sessionsFichierTimer = setTimeout(() => {
    sessionsFichierTimer = null;
    try { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessionsFichier || {})); } catch (e) { console.error("Ecriture de sessions-clients.json impossible :", e); }
  }, 200);
  if (sessionsFichierTimer.unref) sessionsFichierTimer.unref();
}

// Ecrit tout de suite le fichier local des sessions s'il y a une ecriture differee en attente (arret propre du serveur).
function viderSessionsFichier() {
  if (!sessionsFichierTimer) return;
  clearTimeout(sessionsFichierTimer);
  sessionsFichierTimer = null;
  try { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessionsFichier || {})); } catch (e) { console.error("Ecriture de sessions-clients.json impossible :", e); }
}

// -> [{ telephone, data, updatedAtMs }]
async function chargerSessionsClients(cle) {
  if (pool) {
    await ensureSessionsTable();
    const res = await pool.query("SELECT telephone, data, updated_at FROM sessions_clients WHERE merchant_key = $1", [cle]);
    return res.rows.map((r) => ({ telephone: r.telephone, data: r.data, updatedAtMs: new Date(r.updated_at).getTime() }));
  }
  if (!SESSIONS_FICHIER_ACTIF) return [];
  const f = lireSessionsFichier()[cle] || {};
  return Object.keys(f).map((tel) => ({ telephone: tel, data: f[tel].data, updatedAtMs: f[tel].updatedAtMs }));
}

async function enregistrerSessionClient(cle, telephone, data) {
  if (pool) {
    await ensureSessionsTable();
    await pool.query(
      "INSERT INTO sessions_clients (merchant_key, telephone, data, updated_at) VALUES ($1, $2, $3, now()) " +
        "ON CONFLICT (merchant_key, telephone) DO UPDATE SET data = $3, updated_at = now()",
      [cle, telephone, data]
    );
    return;
  }
  if (!SESSIONS_FICHIER_ACTIF) return;
  const tout = lireSessionsFichier();
  if (!tout[cle]) tout[cle] = {};
  tout[cle][telephone] = { data, updatedAtMs: Date.now() };
  planifierEcritureSessionsFichier();
}

async function supprimerSessionClient(cle, telephone) {
  if (pool) {
    await ensureSessionsTable();
    await pool.query("DELETE FROM sessions_clients WHERE merchant_key = $1 AND telephone = $2", [cle, telephone]);
    return;
  }
  if (!SESSIONS_FICHIER_ACTIF) return;
  const tout = lireSessionsFichier();
  if (tout[cle] && tout[cle][telephone]) { delete tout[cle][telephone]; planifierEcritureSessionsFichier(); }
}

// Supprime les sessions sans activite depuis plus de `jours` jours (toutes cles confondues). Renvoie le nombre supprime.
async function purgerSessionsClients(jours) {
  const j = Math.max(1, Number(jours) || 90);
  if (pool) {
    await ensureSessionsTable();
    const res = await pool.query("DELETE FROM sessions_clients WHERE updated_at < now() - ($1 || ' days')::interval", [String(j)]);
    return res.rowCount || 0;
  }
  if (!SESSIONS_FICHIER_ACTIF) return 0;
  const tout = lireSessionsFichier();
  const limite = Date.now() - j * 86400000;
  let n = 0;
  Object.keys(tout).forEach((cle) => Object.keys(tout[cle]).forEach((tel) => {
    if ((tout[cle][tel].updatedAtMs || 0) < limite) { delete tout[cle][tel]; n++; }
  }));
  if (n) planifierEcritureSessionsFichier();
  return n;
}

// ---------------- Journal complet des conversations (client <-> bot/marchand) ----------------
//
// Contrairement a `conversationsHumain` (memoire seulement, dans shared.js - juste pour la mise en
// relation avec un humain), ce journal garde TOUS les echanges, durablement, pour que le marchand puisse
// consulter depuis /admin ce que le bot a dit a un client donne, meme des mois plus tard. Une ligne par
// message ; `de` vaut "client", "bot" (reponse automatique) ou "marchand" (reponse manuelle envoyee depuis
// /admin, onglet Conversations).

async function ensureConversationLogTable() {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS conversation_log (" +
      "id SERIAL PRIMARY KEY, " +
      "merchant_key TEXT NOT NULL, " +
      "telephone TEXT NOT NULL, " +
      "de TEXT NOT NULL, " + // 'client' | 'bot' | 'marchand'
      "texte TEXT NOT NULL, " +
      "horodatage TIMESTAMPTZ NOT NULL DEFAULT now()" +
    ")"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_conversation_log_marchand_tel ON conversation_log (merchant_key, telephone, horodatage)");
}

function lireJournalLocal() {
  try {
    if (fs.existsSync(CONVERSATION_LOG_FILE)) {
      return JSON.parse(fs.readFileSync(CONVERSATION_LOG_FILE, "utf8")) || {};
    }
  } catch (erreur) {
    console.error("Erreur de lecture de conversation-log.json, on repart d'un journal vide :", erreur);
  }
  return {};
}

// Enregistre un message. Jamais bloquant pour l'appelant en cas d'echec : la conversation elle-meme (le
// message envoye au client) ne doit jamais dependre de la reussite de cette ecriture - voir les
// appels cote conversation.js/conversationService.js (fire-and-forget, avec `.catch(console.error)`).
async function logConversationMessage(merchantKey, telephone, de, texte) {
  if (!telephone || !texte) return;
  if (pool) {
    await ensureConversationLogTable();
    await pool.query(
      "INSERT INTO conversation_log (merchant_key, telephone, de, texte) VALUES ($1, $2, $3, $4)",
      [merchantKey, telephone, de, String(texte).slice(0, 4000)]
    );
    return;
  }
  const journal = lireJournalLocal();
  if (!journal[merchantKey]) journal[merchantKey] = {};
  if (!journal[merchantKey][telephone]) journal[merchantKey][telephone] = [];
  journal[merchantKey][telephone].push({ de, texte: String(texte).slice(0, 4000), horodatageISO: new Date().toISOString() });
  if (journal[merchantKey][telephone].length > MAX_MESSAGES_PAR_CLIENT) {
    journal[merchantKey][telephone] = journal[merchantKey][telephone].slice(-MAX_MESSAGES_PAR_CLIENT);
  }
  fs.writeFileSync(CONVERSATION_LOG_FILE, JSON.stringify(journal, null, 2));
}

// Un resume par client (telephone, dernier message, date du dernier echange, nombre total de messages),
// trie du plus recent au plus ancien - utilise pour la liste "Historique des conversations" de /admin.
async function getConversationSummaries(merchantKey) {
  if (pool) {
    await ensureConversationLogTable();
    const compteurs = await pool.query(
      "SELECT telephone, COUNT(*) AS nombre, MAX(horodatage) AS dernier_horodatage " +
      "FROM conversation_log WHERE merchant_key = $1 GROUP BY telephone",
      [merchantKey]
    );
    const derniers = await pool.query(
      "SELECT DISTINCT ON (telephone) telephone, de, texte, horodatage " +
      "FROM conversation_log WHERE merchant_key = $1 ORDER BY telephone, horodatage DESC",
      [merchantKey]
    );
    const parTelephone = {};
    derniers.rows.forEach((r) => { parTelephone[r.telephone] = r; });
    return compteurs.rows
      .map((c) => {
        const dernier = parTelephone[c.telephone] || {};
        return {
          telephone: c.telephone,
          nombreMessages: Number(c.nombre),
          dernierHorodatageISO: new Date(c.dernier_horodatage).toISOString(),
          dernierDe: dernier.de || null,
          dernierMessage: dernier.texte || null
        };
      })
      .sort((a, b) => new Date(b.dernierHorodatageISO) - new Date(a.dernierHorodatageISO));
  }

  const journal = lireJournalLocal()[merchantKey] || {};
  return Object.keys(journal)
    .map((telephone) => {
      const messages = journal[telephone];
      const dernier = messages[messages.length - 1];
      return {
        telephone,
        nombreMessages: messages.length,
        dernierHorodatageISO: dernier ? dernier.horodatageISO : null,
        dernierDe: dernier ? dernier.de : null,
        dernierMessage: dernier ? dernier.texte : null
      };
    })
    .sort((a, b) => new Date(b.dernierHorodatageISO) - new Date(a.dernierHorodatageISO));
}

// Etape 85 : horodatage (ISO) du DERNIER message ENVOYE PAR LE CLIENT (de = 'client') - sert a savoir si la fenetre de service de
// 24 h de WhatsApp est ouverte (seul un message du client l'ouvre). null si le client n'a jamais ecrit.
async function dernierMessageClientISO(merchantKey, telephone) {
  if (!telephone) return null;
  if (pool) {
    await ensureConversationLogTable();
    const res = await pool.query(
      "SELECT MAX(horodatage) AS dernier FROM conversation_log WHERE merchant_key = $1 AND telephone = $2 AND de = 'client'",
      [merchantKey, telephone]
    );
    return res.rows[0] && res.rows[0].dernier ? new Date(res.rows[0].dernier).toISOString() : null;
  }
  const messages = ((lireJournalLocal()[merchantKey] || {})[telephone] || []).filter((x) => x.de === "client");
  return messages.length ? messages[messages.length - 1].horodatageISO : null;
}

// Historique complet (borne a MAX_MESSAGES_PAR_CLIENT) d'UN client, du plus ancien au plus recent - pret a
// afficher tel quel dans une fenetre de discussion.
async function getConversationHistory(merchantKey, telephone) {
  if (pool) {
    await ensureConversationLogTable();
    const res = await pool.query(
      "SELECT de, texte, horodatage FROM conversation_log WHERE merchant_key = $1 AND telephone = $2 " +
      "ORDER BY horodatage DESC LIMIT $3",
      [merchantKey, telephone, MAX_MESSAGES_PAR_CLIENT]
    );
    return res.rows.reverse().map((r) => ({ de: r.de, texte: r.texte, horodatageISO: new Date(r.horodatage).toISOString() }));
  }
  const journal = lireJournalLocal();
  return ((journal[merchantKey] || {})[telephone] || []).slice();
}

// ============================================================================
// Journal d'audit (Etape 40) : journal des MODIFICATIONS et journal des CONNEXIONS.
// Table generique, en ajout seul (aucune route ne modifie ni ne supprime une ligne). Visible uniquement du
// marchand proprietaire (pour SES donnees) et du superadmin (pour tout) - voir les routes /journal dans server.js.
// On n'y stocke JAMAIS de mot de passe, de jeton ni de corps de requete brut : seulement un resume lisible.
// ============================================================================
const MAX_AUDIT_LOCAL = 20000;          // plafond du fichier local (mode sans base)
const RETENTION_AUDIT_JOURS = 365;      // purge des lignes plus anciennes (mode base)
let auditTableVerifiee = false;

async function ensureAuditTable() {
  if (auditTableVerifiee) return;
  await pool.query(
    "CREATE TABLE IF NOT EXISTS journal_audit (" +
      "id SERIAL PRIMARY KEY, " +
      "type TEXT NOT NULL, " +              // 'modification' | 'connexion'
      "merchant_key TEXT NOT NULL DEFAULT '', " +
      "acteur_role TEXT, acteur_nom TEXT, acteur_id TEXT, " +
      "action TEXT NOT NULL, " +
      "detail TEXT, " +
      "statut TEXT, " +                     // 'ok' | 'echec' | 'refuse'
      "ip TEXT, user_agent TEXT, " +
      "horodatage TIMESTAMPTZ NOT NULL DEFAULT now()" +
    ")"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_journal_audit_marchand ON journal_audit (type, merchant_key, horodatage)");
  await pool.query("DELETE FROM journal_audit WHERE horodatage < now() - ($1 || ' days')::interval", [String(RETENTION_AUDIT_JOURS)]);
  auditTableVerifiee = true;
}

function lireAuditLocal() {
  try {
    if (fs.existsSync(AUDIT_LOG_FILE)) {
      const v = JSON.parse(fs.readFileSync(AUDIT_LOG_FILE, "utf8"));
      if (Array.isArray(v)) return v;
    }
  } catch (erreur) {
    console.error("Erreur de lecture de audit-log.json, on repart d'un journal vide :", erreur);
  }
  return [];
}

function nettoyerChampAudit(v, max) {
  if (v === undefined || v === null) return null;
  return String(v).replace(/[\u0000-\u001f]+/g, " ").slice(0, max);
}

// entree : { type, merchantKey, acteurRole, acteurNom, acteurId, action, detail, statut, ip, userAgent }
// Ne leve jamais d'exception vers l'appelant (le journal ne doit jamais casser l'action elle-meme).
async function journalAjouter(entree) {
  try {
    const e = {
      type: entree.type === "connexion" ? "connexion" : "modification",
      merchantKey: nettoyerChampAudit(entree.merchantKey, 120) || "",
      acteurRole: nettoyerChampAudit(entree.acteurRole, 30),
      acteurNom: nettoyerChampAudit(entree.acteurNom, 120),
      acteurId: nettoyerChampAudit(entree.acteurId, 120),
      action: nettoyerChampAudit(entree.action, 120) || "inconnue",
      detail: entree.detail === undefined || entree.detail === null ? null : String(entree.detail).slice(0, 4000),
      statut: nettoyerChampAudit(entree.statut, 20) || "ok",
      ip: nettoyerChampAudit(entree.ip, 80),
      userAgent: nettoyerChampAudit(entree.userAgent, 300)
    };
    if (pool) {
      await ensureAuditTable();
      await pool.query(
        "INSERT INTO journal_audit (type, merchant_key, acteur_role, acteur_nom, acteur_id, action, detail, statut, ip, user_agent) " +
          "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [e.type, e.merchantKey, e.acteurRole, e.acteurNom, e.acteurId, e.action, e.detail, e.statut, e.ip, e.userAgent]
      );
      return;
    }
    const liste = lireAuditLocal();
    liste.push({ ...e, horodatageISO: new Date().toISOString() });
    const aEcrire = liste.length > MAX_AUDIT_LOCAL ? liste.slice(-MAX_AUDIT_LOCAL) : liste;
    fs.writeFileSync(AUDIT_LOG_FILE, JSON.stringify(aEcrire));
  } catch (erreur) {
    console.error("Erreur d'ecriture du journal d'audit :", erreur);
  }
}

// Lecture (du plus recent au plus ancien). filtre : { type, merchantKey (undefined = tous les marchands),
// limite, avantId (pagination par curseur : lignes d'id < avantId) }.
async function journalLister(filtre) {
  const type = filtre.type === "connexion" ? "connexion" : "modification";
  const limite = Math.max(1, Math.min(500, parseInt(filtre.limite, 10) || 100));
  const mk = filtre.merchantKey;
  if (pool) {
    await ensureAuditTable();
    const params = [type];
    let where = "type = $1";
    if (Array.isArray(mk)) { params.push(mk); where += " AND merchant_key = ANY($" + params.length + ")"; } // Etape 95 : journal d'un groupe (compte principal + points)
    else if (mk !== undefined) { params.push(mk); where += " AND merchant_key = $" + params.length; }
    if (filtre.avantId) { params.push(parseInt(filtre.avantId, 10) || 0); where += " AND id < $" + params.length; }
    params.push(limite);
    const res = await pool.query(
      "SELECT id, type, merchant_key, acteur_role, acteur_nom, acteur_id, action, detail, statut, ip, user_agent, horodatage " +
        "FROM journal_audit WHERE " + where + " ORDER BY id DESC LIMIT $" + params.length,
      params
    );
    return res.rows.map(r => ({
      id: r.id, type: r.type, merchantKey: r.merchant_key, acteurRole: r.acteur_role, acteurNom: r.acteur_nom,
      acteurId: r.acteur_id, action: r.action, detail: r.detail, statut: r.statut, ip: r.ip, userAgent: r.user_agent,
      horodatageISO: new Date(r.horodatage).toISOString()
    }));
  }
  const toutes = lireAuditLocal();
  const avecId = toutes.map((e, i) => ({ ...e, id: i + 1 }));
  return avecId
    .filter(e => e.type === type && (mk === undefined || (Array.isArray(mk) ? mk.indexOf(e.merchantKey) !== -1 : e.merchantKey === mk)) && (!filtre.avantId || e.id < parseInt(filtre.avantId, 10)))
    .reverse()
    .slice(0, limite);
}

// ============================================================================
// Etape 80 : CONSOMMATION DE MESSAGERIE META, par marchand et par mois (super-administrateur seul).
// Chaque message envoye par le bot (reponse, liste, boutons, photo, modele) donne lieu a un evenement « statuses / sent » de
// Meta, qui precise la categorie (service / utility / marketing / authentication) et si le message est facturable.
// On ne stocke que des COMPTEURS (jamais le numero du client ni le contenu). Le bareme (tarifs, taux de change, quota gratuit)
// est reglable par le super-administrateur : Meta change ses tarifs 4 fois par an. C'est une ESTIMATION : la facture Meta fait foi.
// ============================================================================
const CONSO_META_FILE = path.join(__dirname, "conso-meta.json");
const CLE_BAREME_META = "__bareme_meta__";
let consoTableVerifiee = false;
let consoLocale = null;
let consoTimer = null;

async function ensureConsoMetaTable() {
  if (consoTableVerifiee) return;
  await pool.query(
    "CREATE TABLE IF NOT EXISTS conso_meta (" +
      "merchant_key TEXT NOT NULL, mois TEXT NOT NULL, categorie TEXT NOT NULL, " +
      "nb INTEGER NOT NULL DEFAULT 0, nb_facturables INTEGER NOT NULL DEFAULT 0, " +
      "PRIMARY KEY (merchant_key, mois, categorie)" +
    ")"
  );
  consoTableVerifiee = true;
}

function lireConsoLocale() {
  if (consoLocale) return consoLocale;
  let v = null;
  try { if (fs.existsSync(CONSO_META_FILE)) v = JSON.parse(fs.readFileSync(CONSO_META_FILE, "utf8")); } catch (erreur) { console.error("Erreur de lecture de conso-meta.json, on repart de zero :", erreur); }
  consoLocale = (v && typeof v === "object") ? v : {};
  if (!consoLocale.compteurs || typeof consoLocale.compteurs !== "object") consoLocale.compteurs = {};
  if (!("bareme" in consoLocale)) consoLocale.bareme = null;
  return consoLocale;
}

function ecrireConsoLocaleMaintenant() {
  if (consoTimer) { clearTimeout(consoTimer); consoTimer = null; }
  if (!consoLocale) return;
  try { fs.writeFileSync(CONSO_META_FILE, JSON.stringify(consoLocale)); } catch (erreur) { console.error("Erreur d'ecriture de conso-meta.json :", erreur); }
}

function planifierEcritureConso() {
  if (consoTimer) return;
  consoTimer = setTimeout(ecrireConsoLocaleMaintenant, 1500);
  if (consoTimer.unref) consoTimer.unref();
}

// Ne leve jamais d'exception vers l'appelant : le comptage ne doit jamais gener le traitement du webhook.
async function consoMetaCompter(merchantKey, mois, categorie, facturable) {
  try {
    const cat = String(categorie || "inconnu").slice(0, 40);
    if (pool) {
      await ensureConsoMetaTable();
      await pool.query(
        "INSERT INTO conso_meta (merchant_key, mois, categorie, nb, nb_facturables) VALUES ($1,$2,$3,1,$4) " +
          "ON CONFLICT (merchant_key, mois, categorie) DO UPDATE SET nb = conso_meta.nb + 1, nb_facturables = conso_meta.nb_facturables + $4",
        [merchantKey, mois, cat, facturable ? 1 : 0]
      );
      return;
    }
    const c = lireConsoLocale().compteurs;
    const k = merchantKey + "|" + mois + "|" + cat;
    if (!c[k]) c[k] = { nb: 0, nbFacturables: 0 };
    c[k].nb += 1;
    if (facturable) c[k].nbFacturables += 1;
    planifierEcritureConso();
  } catch (erreur) {
    console.error("Erreur de comptage de la consommation Meta :", erreur);
  }
}

// [{ merchantKey, categorie, nb, nbFacturables }] pour un mois « AAAA-MM ».
async function consoMetaLire(mois) {
  if (pool) {
    await ensureConsoMetaTable();
    const res = await pool.query("SELECT merchant_key, categorie, nb, nb_facturables FROM conso_meta WHERE mois = $1", [mois]);
    return res.rows.map((r) => ({ merchantKey: r.merchant_key, categorie: r.categorie, nb: r.nb, nbFacturables: r.nb_facturables }));
  }
  const out = [];
  const c = lireConsoLocale().compteurs;
  Object.keys(c).forEach((k) => { const p = k.split("|"); if (p[1] === mois) out.push({ merchantKey: p[0], categorie: p[2], nb: c[k].nb, nbFacturables: c[k].nbFacturables }); });
  return out;
}

async function consoMetaMoisDisponibles() {
  if (pool) {
    await ensureConsoMetaTable();
    const res = await pool.query("SELECT DISTINCT mois FROM conso_meta ORDER BY mois DESC LIMIT 24");
    return res.rows.map((r) => r.mois);
  }
  const set = {};
  Object.keys(lireConsoLocale().compteurs).forEach((k) => { set[k.split("|")[1]] = true; });
  return Object.keys(set).sort().reverse().slice(0, 24);
}

async function consoMetaBaremeLire() {
  try {
    if (pool) {
      await ensureAppStateTable();
      const res = await pool.query("SELECT data FROM app_state WHERE merchant_key = $1", [CLE_BAREME_META]);
      return res.rows.length ? res.rows[0].data : null;
    }
    return lireConsoLocale().bareme || null;
  } catch (erreur) {
    console.error("Erreur de lecture du bareme Meta :", erreur);
    return null;
  }
}

async function consoMetaBaremeEcrire(bareme) {
  if (pool) {
    await ensureAppStateTable();
    await pool.query(
      "INSERT INTO app_state (merchant_key, data) VALUES ($1, $2) ON CONFLICT (merchant_key) DO UPDATE SET data = $2, updated_at = now()",
      [CLE_BAREME_META, bareme]
    );
    return;
  }
  lireConsoLocale().bareme = bareme;
  ecrireConsoLocaleMaintenant();
}

// A appeler a l'arret du serveur : vide l'ecriture differee du mode local.
function consoMetaVider() { if (!pool) ecrireConsoLocaleMaintenant(); }

module.exports = {
  consoMetaCompter,
  consoMetaLire,
  consoMetaMoisDisponibles,
  consoMetaBaremeLire,
  consoMetaBaremeEcrire,
  consoMetaVider,
  normaliserModulesSecondaires,
  initRegistry,
  addMerchant,
  updateMerchantFields,
  deleteMerchant,
  addEmploye,
  updateEmploye,
  deleteEmploye,
  initMerchantState,
  persistMerchantState,
  viderSessionsFichier,
  chargerSessionsClients,
  enregistrerSessionClient,
  supprimerSessionClient,
  purgerSessionsClients,
  logConversationMessage,
  dernierMessageClientISO,
  reglagesNotifDe,
  normaliserReglagesNotif,
  REGLAGES_NOTIF_NOUVEAU,
  CHOIX_REGROUPEMENT_MINUTES,
  getConversationSummaries,
  getConversationHistory,
  journalAjouter,
  setMerchantGroupe,
  journalLister,
  usingDatabase: !!pool,
  CLES_MIGRATIONS_ROLES_CONNUES
};
