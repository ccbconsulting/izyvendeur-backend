"use strict";
// IzyVendeur - Etape 104 : « Cuisine a la commande » (restaurant, traiteur, cuisine maison).
//
// Option payante debloquee par le SEUL super-administrateur (merchant.optionCuisineCommande, voir db.js et
// PUT /api/marchands/:id/options-payantes). Ce module ne contient que la LOGIQUE PURE (horaires, jour de service,
// delai de preparation, portions du jour) : aucun acces reseau, aucune session, aucun etat - c'est conversation.js
// qui l'appelle, et server.js qui valide les reglages. Rien ici n'est atteignable sans l'option.
//
// Regles retenues avec la marchande :
//   - les commandes se limitent a AUJOURD'HUI et DEMAIN (au-dela : le bot renvoie vers le numero d'appel) ;
//   - avant l'heure limite (ex. 16 h) toute la carte est commandable pour aujourd'hui ; apres l'heure limite
//     seuls les plats dont la marchande a annonce des portions pour aujourd'hui restent commandables ;
//   - apres la fermeture, tout passe a demain ; l'heure d'un retrait demain est choisie par le client, celle
//     d'aujourd'hui est estimee (maintenant + plus long delai de preparation du panier) ;
//   - les portions et l'« indisponible aujourd'hui » se remettent a zero d'eux-memes a minuit (ils portent leur date).

const SENTINELLE = 999999; // meme valeur que STOCK_ILLIMITE_SENTINELLE de conversation.js

const REGLAGES_PAR_DEFAUT = { ouverture: "10:00", limite: "16:00", fermeture: "20:00", numeroAppel: "" };
const FUSEAU_PAR_DEFAUT = "Africa/Douala";
const RE_HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

function enMinutes(hhmm) {
  const m = RE_HHMM.exec(String(hhmm == null ? "" : hhmm).trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}
function enHHMM(minutes) {
  const t = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0");
}
// « 12:30 » -> « 12h30 » ; « 12:00 » -> « 12h » (lecture naturelle dans un message WhatsApp).
// En anglais : « 12:30 » (24 h, jamais « 12h30 »).
function libelleHeure(hhmm, langue) {
  const m = RE_HHMM.exec(String(hhmm || ""));
  if (!m) return String(hhmm || "");
  if (langue === "en") return String(Number(m[1])).padStart(2, "0") + ":" + m[2];
  return Number(m[1]) + "h" + (m[2] === "00" ? "" : m[2]);
}

// Reglages : valides une fois pour toutes cote serveur (jamais de confiance au navigateur).
// Retourne { reglages } ou { erreur }.
function validerReglages(entree, existant) {
  const base = Object.assign({}, REGLAGES_PAR_DEFAUT, existant || {});
  const e = entree || {};
  const out = {
    ouverture: e.ouverture !== undefined ? String(e.ouverture).trim() : base.ouverture,
    limite: e.limite !== undefined ? String(e.limite).trim() : base.limite,
    fermeture: e.fermeture !== undefined ? String(e.fermeture).trim() : base.fermeture,
    numeroAppel: e.numeroAppel !== undefined ? String(e.numeroAppel).replace(/[^\d+ ]/g, "").trim().slice(0, 20) : base.numeroAppel
  };
  const o = enMinutes(out.ouverture), l = enMinutes(out.limite), f = enMinutes(out.fermeture);
  if (o === null || l === null || f === null) return { erreur: "Les horaires doivent être au format HH:MM (exemple : 16:00)." };
  if (!(o < f)) return { erreur: "L'heure d'ouverture doit être avant l'heure de fermeture." };
  if (l < o || l > f) return { erreur: "L'heure limite doit être comprise entre l'ouverture et la fermeture." };
  out.ouverture = enHHMM(o); out.limite = enHHMM(l); out.fermeture = enHHMM(f);
  return { reglages: out };
}
function reglagesDe(settings) {
  const c = (settings && settings.cuisine) || {};
  const v = validerReglages(c, null);
  return v.reglages || Object.assign({}, REGLAGES_PAR_DEFAUT);
}

// Date et minute locales dans le fuseau du marchand (Africa/Douala = UTC+1 sans heure d'ete).
function pointTemporel(date, fuseau) {
  const d = date instanceof Date ? date : new Date(date);
  let tz = fuseau || FUSEAU_PAR_DEFAUT;
  let parts;
  try {
    parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(d);
  } catch (e) {
    tz = FUSEAU_PAR_DEFAUT;
    parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(d);
  }
  const g = (t) => (parts.filter((p) => p.type === t)[0] || {}).value;
  const jours = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { date: g("year") + "-" + g("month") + "-" + g("day"), minutes: Number(g("hour")) * 60 + Number(g("minute")), jourSemaine: jours[g("weekday")] };
}
function jourSuivant(dateISO) {
  const d = new Date(dateISO + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
const NOMS_JOURS_FR = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const NOMS_JOURS_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function norm(s) { return String(s == null ? "" : s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim(); }

const RE_AU_DELA = /apres[- ]?demain|day after tomorrow|dans\s+\d+\s*(jours?|days?)|semaine\s+prochaine|next\s+week|next\s+(mon|tues|wednes|thurs|fri|satur|sun)day|\bprochain\b|\b\d{1,2}\s*[\/-]\s*\d{1,2}(\s*[\/-]\s*\d{2,4})?\b|\b\d{1,2}(er)?\s+(janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|january|february|march|april|may|june|july|august|september|october|november|december)\b|\b(janvier|fevrier|mars|avril|juin|juillet|aout|septembre|octobre|novembre|decembre)\b/;
const JOURS_RECONNUS = [
  [0, /\b(dimanche|sunday)\b/], [1, /\b(lundi|monday)\b/], [2, /\b(mardi|tuesday)\b/], [3, /\b(mercredi|wednesday)\b/],
  [4, /\b(jeudi|thursday)\b/], [5, /\b(vendredi|friday)\b/], [6, /\b(samedi|saturday)\b/]
];
const RE_AUJOURDHUI = /aujourd|ce\s+jour|ce\s+midi|ce\s+soir|tout\s+de\s+suite|maintenant|\btoday\b|\btonight\b|right\s+now|\bnow\b|this\s+(evening|noon|afternoon)/;
const RE_DEMAIN = /\bdemain\b|\btomorrow\b/;

// Jour demandé par le client, d'apres sa reponse libre : "today" | "tomorrow" | "beyond" | null (non compris).
// `ref` = { date, jourSemaine } du moment present dans le fuseau du marchand.
function analyserJour(text, ref) {
  const t = norm(text);
  if (!t) return null;
  if (RE_AU_DELA.test(t)) return "beyond";
  if (RE_DEMAIN.test(t)) return "tomorrow";
  if (RE_AUJOURDHUI.test(t)) return "today";
  for (const [num, re] of JOURS_RECONNUS) {
    if (!re.test(t)) continue;
    if (num === ref.jourSemaine) return "today";
    if (num === (ref.jourSemaine + 1) % 7) return "tomorrow";
    return "beyond";
  }
  return null;
}

// Heure libre -> minutes depuis minuit, ou null. « 12h30 », « 12:30 », « 12 heures », « midi », « 7pm », « 19 », « vers 13h ».
function analyserHeure(text) {
  const t = norm(text);
  if (!t) return null;
  if (/\bmidi\b|\bnoon\b/.test(t)) return 720;
  const ampm = /\b(\d{1,2})(?:\s*[h:]\s*(\d{2}))?\s*(am|pm|a\.m\.?|p\.m\.?)\b/.exec(t);
  if (ampm) {
    let h = Number(ampm[1]); const mn = ampm[2] ? Number(ampm[2]) : 0; const pm = /^p/.test(ampm[3]);
    if (h < 1 || h > 12 || mn > 59) return null;
    if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0;
    return h * 60 + mn;
  }
  const m = /\b(\d{1,2})\s*(?:h|:|heures?|hrs?)\s*(\d{2})?\b/.exec(t) || /^\s*(?:vers\s+|at\s+|a\s+)?(\d{1,2})\s*$/.exec(t);
  if (!m) return null;
  let h = Number(m[1]); const mn = m[2] ? Number(m[2]) : 0;
  if (h > 23 || mn > 59) return null;
  const matin = /\bmatin\b|\bmorning\b/.test(t);
  if (h >= 1 && h <= 7 && !matin) h += 12; // « 7 » ou « 1h30 » pour un repas = apres-midi / soir
  return h * 60 + mn;
}

// Texte « jour + heure » d'une commande (alertes, recapitulatifs, admin).
function libelleService(cuisine, langue) {
  if (!cuisine || !cuisine.date) return "";
  const en = langue === "en";
  const jour = cuisine.jour === "tomorrow" ? (en ? "tomorrow" : "demain") : (en ? "today" : "aujourd'hui");
  const heure = cuisine.heure ? (en ? " at " + libelleHeure(cuisine.heure, "en") : " à " + libelleHeure(cuisine.heure)) : "";
  return jour + heure + (cuisine.estimee ? (en ? " (estimated)" : " (estimée)") : "");
}

// Portions annoncees pour la date donnee (null si aucune annonce pour ce jour : l'annonce d'hier ne compte plus).
function portionsAnnoncees(plat, date) {
  const pj = plat && plat.portionsJour;
  return pj && pj.date === date && Number.isFinite(Number(pj.qty)) ? Math.max(0, Math.floor(Number(pj.qty))) : null;
}

// Disponibilite d'un plat « a la commande » : nombre de portions commandables (SENTINELLE = illimite).
//   jour "today"    : ctx = { date, minutes, reglages, reserve } ; `reserve(date)` = portions deja prises sur cette date.
//   jour "tomorrow" : toujours commandable (la marchande prepare a la demande).
function disponibilitePlat(plat, jour, ctx) {
  if (jour !== "today") return SENTINELLE;
  const { date, minutes, reglages } = ctx;
  const f = enMinutes(reglages.fermeture), l = enMinutes(reglages.limite);
  if (minutes >= f) return 0;
  if (plat.indispoJour === date) return 0;
  const annoncees = portionsAnnoncees(plat, date);
  const prises = typeof ctx.reserve === "function" ? ctx.reserve(date) : 0;
  if (annoncees !== null) return Math.max(0, annoncees - prises);
  return minutes < l ? SENTINELLE : 0; // avant l'heure limite : toute la carte ; apres : rien sans annonce
}

// Retrait « aujourd'hui » : heure estimee = max(maintenant, ouverture) + plus long delai du panier, arrondie aux 5 min.
// Retourne { possible, minutes, raison } ; raison = "ferme" si l'estimation depasse la fermeture.
function estimerAujourdhui(ctx, delaiMax) {
  const o = enMinutes(ctx.reglages.ouverture), f = enMinutes(ctx.reglages.fermeture);
  const depart = Math.max(ctx.minutes, o);
  const brut = depart + Math.max(0, Number(delaiMax) || 0);
  const arrondi = Math.ceil(brut / 5) * 5;
  if (ctx.minutes >= f || arrondi > f) return { possible: false, raison: "ferme", minutes: arrondi };
  return { possible: true, minutes: arrondi };
}

// Fenetre d'un retrait demain : [ouverture + plus long delai, fermeture].
function fenetreDemain(reglages, delaiMax) {
  const o = enMinutes(reglages.ouverture), f = enMinutes(reglages.fermeture);
  const debut = Math.min(f, Math.ceil((o + Math.max(0, Number(delaiMax) || 0)) / 5) * 5);
  return { debut, fin: f };
}

// Nettoie les champs « cuisine » d'un plat recu du navigateur (valeurs bornees, jamais de confiance au client).
function nettoyerChampsPlat(p) {
  const out = {};
  if (p.aLaCommande === true) out.aLaCommande = true;
  const d = Number(p.delaiPrepMin);
  out.delaiPrepMin = Number.isFinite(d) ? Math.min(720, Math.max(0, Math.round(d))) : 0;
  return out;
}
const CHAMPS_PLAT = ["aLaCommande", "delaiPrepMin", "portionsJour", "indispoJour"];

module.exports = {
  SENTINELLE, REGLAGES_PAR_DEFAUT, FUSEAU_PAR_DEFAUT, CHAMPS_PLAT, NOMS_JOURS_FR, NOMS_JOURS_EN,
  enMinutes, enHHMM, libelleHeure, validerReglages, reglagesDe, pointTemporel, jourSuivant,
  analyserJour, analyserHeure, libelleService, portionsAnnoncees, disponibilitePlat, estimerAujourdhui, fenetreDemain, nettoyerChampsPlat
};
