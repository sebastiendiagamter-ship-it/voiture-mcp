// Script « Ma voiture – agenda »
// Donne à l'appli « Ma voiture » tes rendez-vous des prochains jours : titre,
// heure, adresse (avec son identifiant Google Maps, pour envoyer un trajet à
// plusieurs étapes à la voiture) et nom de l'agenda. Rien d'autre n'est lu ni
// envoyé. Calcule aussi, sur demande, les temps de trajet avec le trafic
// prévu (Google Maps), pour l'onglet Trajet.
//
// Installation (une seule fois) :
//  1. Colle ce code dans un nouveau projet sur script.google.com, puis enregistre.
//  2. Choisis la fonction « installer » en haut, clique sur Exécuter et autorise
//     l'accès à ton agenda. Le journal affiche la clé (AGENDA_KEY).
//  3. Déployer > Nouveau déploiement > Application Web :
//     « Exécuter en tant que : Moi », « Qui a accès : Tout le monde ».
//     Copie l'URL de l'application Web (AGENDA_URL).
//  4. Colle ces deux valeurs dans Cloudflare, comme secrets du Worker voiture-mcp.
//
// Après chaque modification du code : Déployer > Gérer les déploiements >
// crayon > Version : « Nouvelle version » > Déployer (l'adresse ne change pas).

// Noms des agendas Google à lire, par exemple ['Diagnostics']. Vide : tous les
// agendas cochés dans Google Agenda.
const AGENDAS = [];

// Agendas publiés au format ICS (Exchange / Outlook : Paramètres > Calendrier >
// Calendriers partagés > Publier un calendrier > lien ICS). Colle le lien entre
// les guillemets. Ces rendez-vous portent l'étiquette « Perso » dans l'appli.
const AGENDAS_ICS = [{ nom: "Perso", url: "" }];

// biome-ignore lint/correctness/noUnusedVariables: Apps Script calls doGet for each web request.
function doGet(e) {
  const p = e?.parameter || {};
  const cle = PropertiesService.getScriptProperties().getProperty("CLE");
  if (!cle || p.k !== cle) return reponse({ ok: false, erreur: "cle" });
  // ?adresse=… : seulement l'identifiant Google Maps de cette adresse.
  if (p.adresse) return reponse({ ok: true, placeId: identifiantLieu(String(p.adresse).slice(0, 300)) });
  // ?trajet={depart, points} : temps de trajet étape par étape, avec le trafic.
  if (p.trajet) return reponse(trajet(String(p.trajet).slice(0, 8000)));
  // ?peage={from, to, depart} : l'itinéraire le plus rapide et celui sans péage.
  if (p.peage) return reponse(peage(String(p.peage).slice(0, 2000)));
  // ?chemin={points} : le tracé de la route par ces points, pour la carte.
  if (p.chemin) return reponse(chemin(String(p.chemin).slice(0, 6000)));
  const jours = Math.min(14, Math.max(1, Number(p.jours) || 7));
  // ?frais=1 : l'appli demande les agendas à jour (pas la copie en cache).
  const frais = p.frais === "1";
  const debut = new Date();
  debut.setHours(0, 0, 0, 0);
  const fin = new Date(debut.getTime() + jours * 24 * 3600 * 1000);
  const events = [];
  calendriers().forEach((cal) => {
    cal.getEvents(debut, fin).forEach((ev) => {
      events.push({
        title: ev.getTitle(),
        start: ev.getStartTime().toISOString(),
        end: ev.getEndTime().toISOString(),
        allDay: ev.isAllDayEvent(),
        place: lieu(ev.getLocation(), ev.getDescription()),
        calendar: cal.getName(),
      });
    });
  });
  AGENDAS_ICS.forEach((agenda) => {
    if (!agenda.url) return;
    evenementsIcs(agenda, debut, fin, frais).forEach((ev) => {
      events.push(ev);
    });
  });
  events.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const retenus = events.slice(0, 80);
  retenus.forEach((ev) => {
    ev.placeId = identifiantLieu(ev.place);
  });
  return reponse({ ok: true, events: retenus });
}

function calendriers() {
  if (AGENDAS.length) {
    return AGENDAS.map((nom) => CalendarApp.getCalendarsByName(nom)[0]).filter(Boolean);
  }
  return CalendarApp.getAllCalendars().filter((cal) => cal.isSelected() && !cal.isHidden());
}

// Le lieu du rendez-vous ; à défaut, la première ligne de la description qui
// contient un code postal.
function lieu(location, description) {
  const l = (location || "").trim();
  if (l) return l;
  const lignes = (description || "").replace(/<[^>]+>/g, "\n").split("\n");
  for (let i = 0; i < lignes.length; i++) {
    const ligne = lignes[i].trim();
    if (/\b\d{5}\b/.test(ligne)) return ligne;
  }
  return "";
}

// L'identifiant Google Maps (« ChIJ… ») d'une adresse, gardé 6 heures en cache.
// Vide si Google ne trouve pas l'adresse.
function identifiantLieu(adresse) {
  if (!adresse) return "";
  const cache = CacheService.getScriptCache();
  const empreinte = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, adresse, Utilities.Charset.UTF_8);
  const cleCache = `lieu:${Utilities.base64EncodeWebSafe(empreinte)}`;
  const enCache = cache.get(cleCache);
  if (enCache !== null) return enCache;
  let id = "";
  try {
    const resultat = Maps.newGeocoder().setRegion("fr").setLanguage("fr").geocode(adresse);
    if (resultat.status === "OK" && resultat.results.length) id = resultat.results[0].place_id || "";
  } catch (_erreur) {
    return "";
  }
  cache.put(cleCache, id, 21600);
  return id;
}

// ---------------------------------------------------------------------------
// Temps de trajet avec le trafic (Google Maps)
// ---------------------------------------------------------------------------

// demande : { depart: date ISO ou rien (maintenant), points: [{lat, lng, stay}
// ou {address, start, end}] }. Chaque étape part à l'heure où l'on quitte la
// précédente : arrivée, ou fin du rendez-vous s'il commence plus tard.
function trajet(texte) {
  let demande;
  try {
    demande = JSON.parse(texte);
  } catch (_erreur) {
    return { ok: false, erreur: "trajet" };
  }
  const points = Array.isArray(demande.points) ? demande.points.slice(0, 12) : [];
  const depart = demande.depart ? Date.parse(demande.depart) : Date.now();
  let t = Math.max(Date.now(), Number.isFinite(depart) ? depart : Date.now());
  const legs = [];
  for (let i = 1; i < points.length; i++) {
    const de = lieuTrajet(points[i - 1]);
    const vers = lieuTrajet(points[i]);
    const leg = de && vers ? etape(de, vers, new Date(t)) : null;
    legs.push(leg);
    if (!leg) continue;
    t += leg.minutes * 60000;
    const debut = Date.parse(points[i].start || "");
    const fin = Date.parse(points[i].end || points[i].start || "");
    if (Number.isFinite(debut) && Number.isFinite(fin)) t = Math.max(t, debut) + Math.max(0, fin - debut);
    // Arrêt sans rendez-vous (une recharge) : sa durée en minutes.
    const arret = Number(points[i].stay);
    if (Number.isFinite(arret) && arret > 0 && arret <= 180) t += arret * 60000;
  }
  return { ok: true, legs };
}

// Les deux itinéraires d'un point à un autre : le plus rapide et celui qui
// évite les péages (Google Maps, avec le trafic prévu au départ).
function peage(texte) {
  let demande;
  try {
    demande = JSON.parse(texte);
  } catch (_erreur) {
    return { ok: false, erreur: "peage" };
  }
  const de = lieuTrajet(demande.from);
  const vers = lieuTrajet(demande.to);
  if (!de || !vers) return { ok: false, erreur: "peage" };
  const departDemande = Date.parse(demande.depart || "");
  const depart = new Date(Math.max(Date.now(), Number.isFinite(departDemande) ? departDemande : Date.now()));
  return { ok: true, fast: itineraire(de, vers, depart, false), free: itineraire(de, vers, depart, true) };
}

// Le tracé de la route (Google Maps) par les points dans l'ordre : départ,
// étapes (25 au plus), arrivée.
function chemin(texte) {
  let demande;
  try {
    demande = JSON.parse(texte);
  } catch (_erreur) {
    return { ok: false, erreur: "chemin" };
  }
  const points = (Array.isArray(demande.points) ? demande.points : []).map(lieuTrajet).filter(Boolean).slice(0, 25);
  if (points.length < 2) return { ok: false, erreur: "chemin" };
  try {
    const recherche = Maps.newDirectionFinder()
      .setOrigin(points[0])
      .setDestination(points[points.length - 1])
      .setMode(Maps.DirectionFinder.Mode.DRIVING)
      .setRegion("fr");
    for (const point of points.slice(1, -1)) recherche.addWaypoint(point);
    const route = recherche.getDirections().routes[0];
    if (!route) return { ok: false, erreur: "chemin" };
    return { ok: true, line: route.overview_polyline.points };
  } catch (_erreur) {
    return { ok: false, erreur: "chemin" };
  }
}

function itineraire(de, vers, depart, sansPeage) {
  try {
    let recherche = Maps.newDirectionFinder()
      .setOrigin(de)
      .setDestination(vers)
      .setMode(Maps.DirectionFinder.Mode.DRIVING)
      .setRegion("fr")
      .setLanguage("fr")
      .setDepart(depart);
    if (sansPeage) recherche = recherche.setAvoid(Maps.DirectionFinder.Avoid.TOLLS);
    const resultat = recherche.getDirections();
    const route = resultat.routes && resultat.routes[0];
    const leg = route && route.legs[0];
    if (!leg) return null;
    return {
      minutes: Math.round((leg.duration_in_traffic || leg.duration).value / 60),
      km: Math.round(leg.distance.value / 100) / 10,
      tolls: (route.warnings || []).some((alerte) => /péage|toll/i.test(alerte)),
      line: route.overview_polyline.points,
      steps: leg.steps.map((pas) => [
        pas.start_location.lat,
        pas.start_location.lng,
        pas.distance.value,
        pas.duration.value,
        /péage|toll/i.test(pas.html_instructions || ""),
      ]),
    };
  } catch (_erreur) {
    return null;
  }
}

function lieuTrajet(point) {
  if (!point) return "";
  if (typeof point.lat === "number" && typeof point.lng === "number") return `${point.lat},${point.lng}`;
  return typeof point.address === "string" ? point.address.slice(0, 300) : "";
}

// Une étape, gardée 15 minutes en cache pour la même heure de départ (au
// quart d'heure près). null si Google ne trouve pas le trajet.
function etape(de, vers, depart) {
  const cache = CacheService.getScriptCache();
  const quart = Math.round(depart.getTime() / 900000);
  const empreinte = Utilities.computeDigest(
    Utilities.DigestAlgorithm.MD5,
    `${de}|${vers}|${quart}`,
    Utilities.Charset.UTF_8,
  );
  const cleCache = `trajet:${Utilities.base64EncodeWebSafe(empreinte)}`;
  const enCache = cache.get(cleCache);
  if (enCache) return JSON.parse(enCache);
  try {
    const resultat = Maps.newDirectionFinder()
      .setOrigin(de)
      .setDestination(vers)
      .setMode(Maps.DirectionFinder.Mode.DRIVING)
      .setRegion("fr")
      .setLanguage("fr")
      .setDepart(depart)
      .getDirections();
    const leg = resultat.routes && resultat.routes[0] && resultat.routes[0].legs[0];
    if (!leg) return null;
    const avecTrafic = leg.duration_in_traffic;
    const etapeTrouvee = {
      minutes: Math.round((avecTrafic || leg.duration).value / 60),
      km: Math.round(leg.distance.value / 100) / 10,
      traffic: Boolean(avecTrafic),
    };
    cache.put(cleCache, JSON.stringify(etapeTrouvee), 900);
    return etapeTrouvee;
  } catch (_erreur) {
    return null;
  }
}

function reponse(objet) {
  return ContentService.createTextOutput(JSON.stringify(objet)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// Agendas ICS (Exchange, Outlook, iCloud…)
// ---------------------------------------------------------------------------

// Les rendez-vous d'un agenda ICS entre debut et fin, gardés 1 minute en
// cache ; frais : relus tout de suite.
function evenementsIcs(agenda, debut, fin, frais) {
  const cache = CacheService.getScriptCache();
  const cleCache = `ics:${agenda.nom}:${debut.getTime()}:${fin.getTime()}`;
  const enCache = frais ? null : cache.get(cleCache);
  if (enCache) return JSON.parse(enCache);
  let texte;
  try {
    // Un paramètre qui change à chaque fois : aucun relais ne sert une vieille copie.
    const adresse = agenda.url.replace(/^webcal:/i, "https:");
    const sansCache = `${adresse}${adresse.includes("?") ? "&" : "?"}_=${Date.now()}`;
    const reponseIcs = UrlFetchApp.fetch(sansCache, {
      muteHttpExceptions: true,
      headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
    });
    if (reponseIcs.getResponseCode() !== 200) return [];
    texte = reponseIcs.getContentText();
  } catch (_erreur) {
    return [];
  }
  const events = lireIcs(texte, debut, fin).map((ev) => {
    ev.calendar = agenda.nom;
    ev.personal = true;
    return ev;
  });
  const json = JSON.stringify(events);
  if (json.length < 90000) cache.put(cleCache, json, 60);
  return events;
}

function lireIcs(texte, debut, fin) {
  const lignes = texte.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const bruts = [];
  let ev = null;
  let dansAlarme = false;
  lignes.forEach((ligne) => {
    if (ligne === "BEGIN:VEVENT") {
      ev = { exdates: [] };
      return;
    }
    if (ligne === "END:VEVENT") {
      if (ev) bruts.push(ev);
      ev = null;
      return;
    }
    if (!ev) return;
    if (ligne.indexOf("BEGIN:VALARM") === 0) dansAlarme = true;
    if (ligne.indexOf("END:VALARM") === 0) {
      dansAlarme = false;
      return;
    }
    if (dansAlarme) return;
    const deuxPoints = ligne.indexOf(":");
    if (deuxPoints < 0) return;
    const tete = ligne.slice(0, deuxPoints).split(";");
    const nom = tete[0].toUpperCase();
    const params = tete.slice(1);
    const valeur = ligne.slice(deuxPoints + 1);
    if (nom === "SUMMARY") ev.titre = texteIcs(valeur);
    else if (nom === "LOCATION") ev.lieu = texteIcs(valeur);
    else if (nom === "DESCRIPTION") ev.description = texteIcs(valeur);
    else if (nom === "UID") ev.uid = valeur;
    else if (nom === "STATUS") ev.statut = valeur.toUpperCase();
    else if (nom === "RRULE") ev.regle = valeur;
    else if (nom === "DTSTART") {
      ev.debut = dateIcs(valeur, params);
      ev.journee = /^\d{8}$/.test(valeur);
    } else if (nom === "DTEND") ev.fin = dateIcs(valeur, params);
    else if (nom === "DURATION") ev.duree = dureeIcs(valeur);
    else if (nom === "RECURRENCE-ID") ev.recurrence = dateIcs(valeur, params);
    else if (nom === "EXDATE") {
      valeur.split(",").forEach((v) => {
        const d = dateIcs(v, params);
        if (d) ev.exdates.push(d.getTime());
      });
    }
  });

  // Une occurrence modifiée (RECURRENCE-ID) remplace celle de la série.
  const remplacees = {};
  bruts.forEach((b) => {
    if (b.recurrence && b.uid) {
      remplacees[b.uid] = remplacees[b.uid] || [];
      remplacees[b.uid].push(b.recurrence.getTime());
    }
  });

  const events = [];
  bruts.forEach((b) => {
    if (!b.debut || b.statut === "CANCELLED") return;
    const dureeMs = b.fin ? b.fin.getTime() - b.debut.getTime() : b.duree || (b.journee ? 24 * 3600 * 1000 : 0);
    const dates = b.regle && !b.recurrence ? occurrences(b, fin) : [b.debut];
    dates.forEach((d) => {
      const t = d.getTime();
      if (b.exdates.indexOf(t) >= 0) return;
      if (b.regle && !b.recurrence && (remplacees[b.uid] || []).indexOf(t) >= 0) return;
      const finEv = new Date(t + dureeMs);
      if (d >= fin || finEv < debut) return;
      events.push({
        title: b.titre || "(sans titre)",
        start: d.toISOString(),
        end: finEv.toISOString(),
        allDay: Boolean(b.journee),
        place: lieu(b.lieu, b.description),
      });
    });
  });
  return events;
}

const JOURS_ICS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// Les dates d'une série (RRULE) jusqu'à « fin » : DAILY, WEEKLY (BYDAY),
// MONTHLY (même jour, ou « 2TU » = 2e mardi, « -1FR » = dernier vendredi),
// YEARLY ; avec INTERVAL, COUNT et UNTIL.
function occurrences(ev, fin) {
  const r = {};
  ev.regle.split(";").forEach((morceau) => {
    const egal = morceau.indexOf("=");
    if (egal > 0) r[morceau.slice(0, egal).toUpperCase()] = morceau.slice(egal + 1);
  });
  const pas = Number(r.INTERVAL) || 1;
  const maximum = r.COUNT ? Number(r.COUNT) : Number.POSITIVE_INFINITY;
  const jusqua = r.UNTIL ? dateIcs(r.UNTIL, []) : null;
  const joursSemaine =
    r.FREQ === "WEEKLY" && r.BYDAY ? r.BYDAY.split(",").map((j) => JOURS_ICS.indexOf(j.slice(-2))) : null;
  const rangMois = r.FREQ === "MONTHLY" && r.BYDAY ? /^([+-]?\d)?([A-Z]{2})$/.exec(r.BYDAY.split(",")[0]) : null;
  const dates = [];
  let compte = 0;
  for (let i = 0; i < 5000; i++) {
    const base = new Date(ev.debut.getTime());
    if (r.FREQ === "DAILY") base.setDate(base.getDate() + i * pas);
    else if (r.FREQ === "WEEKLY") base.setDate(base.getDate() + i * 7 * pas);
    else if (r.FREQ === "MONTHLY") {
      base.setDate(1);
      base.setMonth(base.getMonth() + i * pas);
      const dernier = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
      if (rangMois) {
        const jour = JOURS_ICS.indexOf(rangMois[2]);
        const rang = Number(rangMois[1] || 1);
        if (rang > 0) {
          base.setDate(1 + ((jour - base.getDay() + 7) % 7) + (rang - 1) * 7);
        } else {
          base.setDate(dernier);
          base.setDate(dernier - ((base.getDay() - jour + 7) % 7) + (rang + 1) * 7);
        }
      } else {
        if (ev.debut.getDate() > dernier) continue;
        base.setDate(ev.debut.getDate());
      }
    } else if (r.FREQ === "YEARLY") base.setFullYear(base.getFullYear() + i * pas);
    else return [ev.debut];
    let candidates = [base];
    if (joursSemaine) {
      candidates = joursSemaine
        .filter((j) => j >= 0)
        .map((j) => {
          const c = new Date(base.getTime());
          c.setDate(base.getDate() - base.getDay() + j);
          return c;
        })
        .sort((a, b) => a - b);
    }
    for (let k = 0; k < candidates.length; k++) {
      const c = candidates[k];
      if (c < ev.debut) continue;
      if ((jusqua && c > jusqua) || c >= fin) return dates;
      compte++;
      if (compte > maximum) return dates;
      dates.push(c);
    }
  }
  return dates;
}

// Une date ICS : « 20261208 » (journée), « 20261208T093000Z » (UTC) ou
// « 20261208T093000 » avec ou sans TZID (heure locale ; un fuseau Windows
// comme « Romance Standard Time » est lu dans le fuseau du script).
function dateIcs(valeur, params) {
  const v = (valeur || "").trim();
  const tzid = (params || []).filter((p) => p.indexOf("TZID=") === 0).map((p) => p.slice(5).replace(/"/g, ""))[0];
  const fuseau = tzid && tzid.indexOf("/") > 0 ? tzid : Session.getScriptTimeZone();
  try {
    if (/^\d{8}$/.test(v)) return Utilities.parseDate(v, fuseau, "yyyyMMdd");
    if (/^\d{8}T\d{6}Z$/.test(v)) return Utilities.parseDate(v, "GMT", "yyyyMMdd'T'HHmmss'Z'");
    if (/^\d{8}T\d{6}$/.test(v)) return Utilities.parseDate(v, fuseau, "yyyyMMdd'T'HHmmss");
  } catch (_erreur) {
    return null;
  }
  return null;
}

function dureeIcs(valeur) {
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(valeur || "");
  if (!m) return 0;
  const n = (x) => Number(x || 0);
  return ((((n(m[1]) * 7 + n(m[2])) * 24 + n(m[3])) * 60 + n(m[4])) * 60 + n(m[5])) * 1000;
}

function texteIcs(valeur) {
  return valeur
    .replace(/\\n/gi, " ")
    .replace(/\\([,;\\])/g, "$1")
    .trim();
}

// À lancer une fois : crée la clé et l'affiche dans le journal d'exécution.
// Relance-la après avoir ajouté un lien ICS, pour autoriser la lecture du lien.
// biome-ignore lint/correctness/noUnusedVariables: run by hand from the Apps Script editor.
function installer() {
  const props = PropertiesService.getScriptProperties();
  let cle = props.getProperty("CLE");
  if (!cle) {
    cle = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
    props.setProperty("CLE", cle);
  }
  CalendarApp.getAllCalendars(); // demande l'autorisation de lire l'agenda
  console.log(`Clé à coller dans Cloudflare (secret AGENDA_KEY) : ${cle}`);
  AGENDAS_ICS.forEach((agenda) => {
    if (!agenda.url) return;
    const debut = new Date();
    debut.setHours(0, 0, 0, 0);
    const fin = new Date(debut.getTime() + 7 * 24 * 3600 * 1000);
    console.log(`Agenda ${agenda.nom} : ${evenementsIcs(agenda, debut, fin).length} rendez-vous sur 7 jours.`);
  });
}
