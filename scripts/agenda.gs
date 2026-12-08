// Script « Ma voiture – agenda »
// Donne à l'appli « Ma voiture » tes rendez-vous des prochains jours : titre,
// heure, adresse et nom de l'agenda. Rien d'autre n'est lu ni envoyé.
//
// Installation (une seule fois) :
//  1. Colle ce code dans un nouveau projet sur script.google.com, puis enregistre.
//  2. Choisis la fonction « installer » en haut, clique sur Exécuter et autorise
//     l'accès à ton agenda. Le journal affiche la clé (AGENDA_KEY).
//  3. Déployer > Nouveau déploiement > Application Web :
//     « Exécuter en tant que : Moi », « Qui a accès : Tout le monde ».
//     Copie l'URL de l'application Web (AGENDA_URL).
//  4. Colle ces deux valeurs dans Cloudflare, comme secrets du Worker voiture-mcp.

// Noms des agendas à lire, par exemple ['Diagnostics']. Vide : tous les agendas
// cochés dans Google Agenda.
const AGENDAS = [];

// biome-ignore lint/correctness/noUnusedVariables: Apps Script calls doGet for each web request.
function doGet(e) {
  const p = e?.parameter || {};
  const cle = PropertiesService.getScriptProperties().getProperty("CLE");
  if (!cle || p.k !== cle) return reponse({ ok: false, erreur: "cle" });
  const jours = Math.min(14, Math.max(1, Number(p.jours) || 7));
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
        place: lieu(ev),
        calendar: cal.getName(),
      });
    });
  });
  events.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  return reponse({ ok: true, events: events.slice(0, 80) });
}

function calendriers() {
  if (AGENDAS.length) {
    return AGENDAS.map((nom) => CalendarApp.getCalendarsByName(nom)[0]).filter(Boolean);
  }
  return CalendarApp.getAllCalendars().filter((cal) => cal.isSelected() && !cal.isHidden());
}

// Le lieu du rendez-vous ; à défaut, la première ligne de la description qui
// contient un code postal.
function lieu(ev) {
  const l = (ev.getLocation() || "").trim();
  if (l) return l;
  const lignes = (ev.getDescription() || "").replace(/<[^>]+>/g, "\n").split("\n");
  for (let i = 0; i < lignes.length; i++) {
    const ligne = lignes[i].trim();
    if (/\b\d{5}\b/.test(ligne)) return ligne;
  }
  return "";
}

function reponse(objet) {
  return ContentService.createTextOutput(JSON.stringify(objet)).setMimeType(ContentService.MimeType.JSON);
}

// À lancer une fois : crée la clé et l'affiche dans le journal d'exécution.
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
}
