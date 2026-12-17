// KIT_WIDGET — mise en page du widget KIT pour Scriptable.
// Ce fichier est chargé par le script copié depuis l'appli KIT (Réglages ›
// Widget) à chaque mise à jour du widget, avec CONF = { server, code }.
// Il ne contient aucun secret : le code d'accès reste dans le script copié.
// Le widget ne réveille jamais la voiture : endormie, il montre ses dernières valeurs.

const RED = new Color("#e3262e");
const BG = new Color("#0d0d10");
const MUTE = new Color("#9a9497");
const WHITE = Color.white();

async function carState() {
  const request = new Request(`${CONF.server}/widget`);
  request.method = "POST";
  request.headers = { Authorization: `Bearer ${CONF.code}` };
  request.timeoutInterval = 20;
  const data = await request.loadJSON();
  return { status: request.response.statusCode, data };
}

// La dernière réponse reçue, gardée sur l'iPhone : sans réseau (tunnel, parking
// souterrain, 5G faible), le widget la remontre au lieu d'un message d'erreur.
const LAST_FILE = FileManager.local().joinPath(FileManager.local().documentsDirectory(), "kit-widget-last.json");

function keepLast(data) {
  try {
    FileManager.local().writeString(LAST_FILE, JSON.stringify({ savedAt: new Date().toISOString(), data }));
  } catch {}
}

function readLast() {
  try {
    const fm = FileManager.local();
    if (!fm.fileExists(LAST_FILE)) return null;
    const kept = JSON.parse(fm.readString(LAST_FILE));
    return kept && kept.data && kept.data.ok ? { ...kept.data, offline: kept.savedAt } : null;
  } catch {
    return null;
  }
}

/** L'état de la voiture ; un deuxième essai rapide si le premier échoue vite. */
async function carStateRetry() {
  const started = Date.now();
  try {
    return await carState();
  } catch (error) {
    if (Date.now() - started > 8000) throw error;
    await new Promise((resolve) => Timer.schedule(1500, false, resolve));
    return await carState();
  }
}

function ago(iso) {
  if (!iso) return "";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 2) return "à l'instant";
  if (minutes < 60) return `il y a ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `il y a ${hours} h` : `il y a ${Math.round(hours / 24)} j`;
}

function chargingText(s) {
  if (s.charging === "Charging") {
    if (typeof s.minutesToFull === "number" && s.minutesToFull > 0) {
      const h = Math.floor(s.minutesToFull / 60);
      const m = s.minutesToFull % 60;
      return `En charge · ${h ? `${h} h ${String(m).padStart(2, "0")}` : `${m} min`}`;
    }
    return "En charge";
  }
  if (s.charging === "Complete") return "Charge terminée";
  if (s.charging === "Stopped" || s.charging === "NoPower") return "Branchée";
  return "";
}

function symbol(name, size, color) {
  // An icon this iOS does not know falls back to a plain dot.
  const image = SFSymbol.named(name) || SFSymbol.named("circle.fill");
  image.applyFont(Font.systemFont(size));
  return { image: image.image, size, color };
}

function addSymbol(stack, s) {
  const img = stack.addImage(s.image);
  img.imageSize = new Size(s.size, s.size);
  img.tintColor = s.color;
}

/** Barre de batterie : partie pleine rouge sur fond gris. */
function batteryBar(level, width, height) {
  const ctx = new DrawContext();
  ctx.size = new Size(width, height);
  ctx.opaque = false;
  ctx.respectScreenScale = true;
  const back = new Path();
  back.addRoundedRect(new Rect(0, 0, width, height), height / 2, height / 2);
  ctx.addPath(back);
  ctx.setFillColor(new Color("#2a2a30"));
  ctx.fillPath();
  const filled = Math.max(height, (width * Math.max(0, Math.min(100, level))) / 100);
  const front = new Path();
  front.addRoundedRect(new Rect(0, 0, filled, height), height / 2, height / 2);
  ctx.addPath(front);
  ctx.setFillColor(level <= 20 ? new Color("#ff9f0a") : RED);
  ctx.fillPath();
  return ctx.getImage();
}

function message(widget, title, text) {
  widget.backgroundColor = BG;
  const t = widget.addText(title);
  t.font = Font.semiboldSystemFont(14);
  t.textColor = RED;
  widget.addSpacer(4);
  const m = widget.addText(text);
  m.font = Font.systemFont(12);
  m.textColor = WHITE;
}

function lockScreen(widget, s, family) {
  const level = typeof s.level === "number" ? `${s.level} %` : "—";
  const range = typeof s.rangeKm === "number" ? `${s.rangeKm} km` : "";
  if (family === "accessoryInline") {
    widget.addText(
      `${s.charging === "Charging" ? "⚡︎ " : ""}${level}${range ? ` · ${range}` : ""}${s.locked === false ? " · ouverte" : ""}`,
    );
    return;
  }
  if (family === "accessoryCircular") {
    widget.addAccessoryWidgetBackground = true;
    const stack = widget.addStack();
    stack.layoutVertically();
    stack.centerAlignContent();
    const icon = symbol(s.charging === "Charging" ? "bolt.car.fill" : "car.fill", 14, WHITE);
    addSymbol(stack, icon);
    const t = stack.addText(typeof s.level === "number" ? `${s.level}%` : "—");
    t.font = Font.semiboldSystemFont(14);
    t.minimumScaleFactor = 0.6;
    return;
  }
  // accessoryRectangular
  const top = widget.addStack();
  top.centerAlignContent();
  addSymbol(top, symbol(s.locked === false ? "lock.open.fill" : "lock.fill", 12, WHITE));
  top.addSpacer(4);
  const name = top.addText(s.name || "Ma voiture");
  name.font = Font.semiboldSystemFont(13);
  const big = widget.addText(`${level}${range ? ` · ${range}` : ""}`);
  big.font = Font.boldSystemFont(16);
  big.minimumScaleFactor = 0.7;
  const alerts = Array.isArray(s.alerts) ? s.alerts : [];
  const day =
    s.day && s.day.count ? `${s.day.count} RDV${typeof s.day.km === "number" ? ` · ${s.day.km} km` : ""}` : "";
  const second = widget.addText(
    alerts[0] || chargingText(s) || day || (s.stale ? `Endormie · ${ago(s.at)}` : "À jour"),
  );
  second.font = Font.systemFont(11);
  second.lineLimit = 1;
}

/** La photo de la voiture telle que l'appli la dessine : débranchée,
 * branchée ou en charge. Gardée sur l'iPhone, rechargée quand la photo
 * change (art = sa version). null sans photo dans l'appli. */
async function carArt(s) {
  if (!s.art) return null;
  const state =
    s.charging === "Charging" || s.charging === "Starting"
      ? "charge"
      : s.charging && s.charging !== "Disconnected"
        ? "branchee"
        : "libre";
  const fm = FileManager.local();
  const name = `kit-car-${state}-${s.art}.png`;
  const file = fm.joinPath(fm.documentsDirectory(), name);
  if (fm.fileExists(file)) return fm.readImage(file);
  if (s.offline) return null;
  try {
    const request = new Request(`${CONF.server}/widget?image=${state}`);
    request.method = "POST";
    request.headers = { Authorization: `Bearer ${CONF.code}` };
    request.timeoutInterval = 20;
    const image = await request.loadImage();
    if (request.response.statusCode !== 200 || !image) return null;
    for (const old of fm.listContents(fm.documentsDirectory())) {
      if (old.startsWith("kit-car-") && !old.endsWith(`-${s.art}.png`))
        fm.remove(fm.joinPath(fm.documentsDirectory(), old));
    }
    fm.writeImage(file, image);
    return image;
  } catch {
    return null;
  }
}

function header(widget, s) {
  const head = widget.addStack();
  head.centerAlignContent();
  const name = head.addText((s.name || "Ma voiture").toUpperCase());
  name.font = Font.semiboldSystemFont(11);
  name.textColor = MUTE;
  name.lineLimit = 1;
  head.addSpacer();
  addSymbol(head, symbol(s.locked === false ? "lock.open.fill" : "lock.fill", 13, s.locked === false ? RED : WHITE));
  if (s.sentry) {
    head.addSpacer(6);
    addSymbol(head, symbol("eye.fill", 13, RED));
  }
  if (Array.isArray(s.alerts) && s.alerts.length) {
    head.addSpacer(6);
    addSymbol(head, symbol("exclamationmark.triangle.fill", 13, RED));
  }
}

/** Le pourcentage, la barre, l'autonomie et la recharge. */
function batteryBlock(stack, s, barWidth, size, compact) {
  const row = stack.addStack();
  row.bottomAlignContent();
  const level = row.addText(typeof s.level === "number" ? `${s.level}` : "—");
  level.font = Font.boldSystemFont(size);
  level.textColor = WHITE;
  const pct = row.addText(" %");
  pct.font = Font.semiboldSystemFont(16);
  pct.textColor = WHITE;
  if (s.charging === "Charging") {
    row.addSpacer(6);
    addSymbol(row, symbol("bolt.fill", 18, RED));
  }
  stack.addSpacer(4);
  if (typeof s.level === "number") {
    const bar = stack.addImage(batteryBar(s.level, barWidth, 6));
    bar.imageSize = new Size(barWidth, 6);
  }
  stack.addSpacer(6);
  const range = stack.addText(
    [
      typeof s.rangeKm === "number" ? `${s.rangeKm} km` : null,
      typeof s.limit === "number" && !compact ? `limite ${s.limit} %` : null,
    ]
      .filter(Boolean)
      .join(" · "),
  );
  range.font = Font.semiboldSystemFont(13);
  range.textColor = WHITE;
  range.lineLimit = 1;
  range.minimumScaleFactor = 0.8;
  const charge = chargingText(s);
  if (charge) {
    const c = stack.addText(charge);
    c.font = Font.systemFont(12);
    c.textColor = RED;
    c.lineLimit = 1;
  }
}

function footer(widget, s) {
  const text = s.offline
    ? `Hors réseau · reçu ${ago(s.offline) || "à l'instant"}`
    : s.stale
      ? `Endormie · ${ago(s.at)}`
      : `À jour · ${ago(s.at) || "à l'instant"}`;
  const foot = widget.addText(text);
  foot.font = Font.systemFont(10);
  foot.textColor = MUTE;
}

const GREEN = new Color("#3fbf73");
const euros = (value) => value.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
const alertsOf = (s) => (Array.isArray(s.alerts) ? s.alerts : []);

function line(stack, text, size, color, bold) {
  const t = stack.addText(text);
  t.font = bold ? Font.semiboldSystemFont(size) : Font.systemFont(size);
  t.textColor = color;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.75;
  return t;
}

/** Petite étiquette de section, en capitales grises. */
function label(stack, text) {
  const t = line(stack, text.toUpperCase(), 10, MUTE, true);
  return t;
}

/** « 2 RDV · 232 km » pour la journée. */
function dayHead(day) {
  if (!day) return "Agenda indisponible";
  if (!day.count) return `${day.label} : aucun rendez-vous`;
  return `${day.count} RDV${typeof day.km === "number" ? ` · ${day.km} km` : ""}`;
}

/** La batterie au retour, en vert si elle suffit, en rouge sinon. */
function returnLine(stack, day, size) {
  if (!day || !day.count || typeof day.returnLevel !== "number") return;
  const enough = day.returnLevel >= 15;
  line(
    stack,
    enough ? `${day.returnLevel} % au retour` : `Recharger : ${Math.max(0, day.returnLevel)} % au retour`,
    size,
    enough ? GREEN : RED,
    false,
  );
}

function monthLines(stack, month, size) {
  if (!month) return;
  const first = [
    month.cost !== null && month.cost !== undefined ? euros(month.cost) : null,
    `${month.kwh.toLocaleString("fr-FR")} kWh`,
    typeof month.offpeakPct === "number" ? `${month.offpeakPct} % creuses` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  line(stack, first, size, WHITE, true);
  if (typeof month.km === "number" && typeof month.petrol === "number") {
    const saved = month.cost !== null && month.cost !== undefined ? month.petrol - month.cost : null;
    line(
      stack,
      saved !== null && saved > 0
        ? `${month.km.toLocaleString("fr-FR")} km · ${euros(saved)} économisés vs essence`
        : `${month.km.toLocaleString("fr-FR")} km · ${euros(month.petrol)} en essence`,
      size - 1,
      saved !== null && saved > 0 ? GREEN : MUTE,
      false,
    );
  }
}

function alertLines(stack, s, max, size) {
  const alerts = alertsOf(s);
  if (!alerts.length) {
    line(stack, "Rien à signaler", size, GREEN, false);
    return;
  }
  for (const alert of alerts.slice(0, max)) line(stack, alert, size, RED, false);
  if (alerts.length > max)
    line(stack, `+ ${alerts.length - max} autre${alerts.length - max > 1 ? "s" : ""}`, size - 1, MUTE, false);
}

const BLUE = new Color("#6fb1ff");
const degrees = (value) => (typeof value === "number" ? `${value}°` : "–");

/** Climat : les températures, puis quand préchauffer avant le prochain RDV. */
function climateBlock(stack, c, size) {
  label(stack, "Climat");
  stack.addSpacer(2);
  line(stack, `${degrees(c.outsideC)} dehors · ${degrees(c.insideC)} dedans`, size, WHITE, false);
  if (c.on) line(stack, "Clim en marche", size - 1, GREEN, false);
  else if (c.advice) line(stack, c.advice, size - 1, BLUE, false);
  else line(stack, "Pas besoin de préchauffer", size - 1, MUTE, false);
}

/** Stationnement : où et depuis quand (ou la dernière position vue, et quand), et la Sentinelle. */
function parkingBlock(stack, p, size) {
  label(stack, p.moving ? "En route" : "Stationnement");
  stack.addSpacer(2);
  if (p.moving)
    line(stack, typeof p.speedKmh === "number" ? `${p.speedKmh} km/h` : "En train de rouler", size, WHITE, false);
  else if (p.place && p.seen)
    line(stack, `${p.place} · vue ${/^\d/.test(p.seen) ? "à " : ""}${p.seen}`, size, WHITE, false);
  else line(stack, `${p.place || "Position inconnue"}${p.since ? ` depuis ${p.since}` : ""}`, size, WHITE, false);
  line(stack, p.sentry ? "Sentinelle activée" : "Sentinelle désactivée", size - 1, p.sentry ? GREEN : MUTE, false);
}

async function homeScreen(widget, s, family) {
  widget.backgroundColor = BG;
  widget.setPadding(12, 14, 12, 14);
  header(widget, s);
  const day = s.day;
  const alerts = alertsOf(s);

  if (family === "small") {
    widget.addSpacer(4);
    batteryBlock(widget, s, 120, 32, true);
    widget.addSpacer(4);
    line(widget, dayHead(day), 12, WHITE, true);
    if (alerts.length) line(widget, alerts[0], 11, RED, false);
    else returnLine(widget, day, 11);
    widget.addSpacer();
    return;
  }

  if (family === "medium") {
    widget.addSpacer(4);
    const row = widget.addStack();
    row.topAlignContent();
    const left = row.addStack();
    left.layoutVertically();
    batteryBlock(left, s, 112, 32, true);
    row.addSpacer(14);
    const right = row.addStack();
    right.layoutVertically();
    label(right, day ? day.label : "Journée");
    line(right, dayHead(day), 15, WHITE, true);
    returnLine(right, day, 12);
    if (day && day.stops && day.stops.length)
      line(right, day.stops.map((stop) => `${stop.time} ${stop.place}`).join(" · "), 11, MUTE, false);
    widget.addSpacer();
    if (alerts.length)
      line(widget, `${alerts[0]}${alerts.length > 1 ? ` (+${alerts.length - 1})` : ""}`, 12, RED, false);
    else if (s.month) {
      const m = s.month;
      line(
        widget,
        `${m.label} : ${m.cost !== null && m.cost !== undefined ? euros(m.cost) : `${m.kwh.toLocaleString("fr-FR")} kWh`}${typeof m.km === "number" ? ` · ${m.km.toLocaleString("fr-FR")} km` : ""}`,
        12,
        MUTE,
        false,
      );
    }
    return;
  }

  // Grand : la voiture et la batterie, puis la journée, le mois et les alertes.
  const art = await carArt(s);
  widget.addSpacer(2);
  const row = widget.addStack();
  row.centerAlignContent();
  if (art) {
    const car = row.addImage(art);
    car.imageSize = new Size(176, 91);
    row.addSpacer(8);
  }
  const right = row.addStack();
  right.layoutVertically();
  batteryBlock(right, s, art ? 100 : 280, 32, false);
  widget.addSpacer(8);

  label(widget, `${day ? day.label : "Journée"} · ${dayHead(day)}`);
  widget.addSpacer(2);
  if (day && day.stops) {
    // Avec deux alertes, deux rendez-vous seulement, pour garder la place du bas.
    for (const stop of day.stops.slice(0, alerts.length > 1 ? 2 : 3)) {
      const r = widget.addStack();
      line(r, stop.time, 13, MUTE, false);
      r.addSpacer(8);
      line(r, stop.place, 13, WHITE, false);
    }
  }
  returnLine(widget, day, 12);
  widget.addSpacer(8);

  if (s.month) {
    label(widget, s.month.label);
    widget.addSpacer(2);
    monthLines(widget, s.month, 13);
    widget.addSpacer(8);
  }

  label(widget, "À vérifier");
  widget.addSpacer(2);
  alertLines(widget, s, 2, 12);

  if (s.climate || s.parking) {
    widget.addSpacer(8);
    const cols = widget.addStack();
    cols.topAlignContent();
    if (s.climate) {
      const left = cols.addStack();
      left.layoutVertically();
      left.size = new Size(s.parking ? 148 : 0, 0);
      climateBlock(left, s.climate, 12);
    }
    if (s.climate && s.parking) cols.addSpacer(10);
    if (s.parking) {
      const right = cols.addStack();
      right.layoutVertically();
      parkingBlock(right, s.parking, 12);
    }
    cols.addSpacer();
  }
  widget.addSpacer();
  footer(widget, s);
}

const family = config.widgetFamily || "medium";
const widget = new ListWidget();
widget.url = `${CONF.server}/app`;
widget.refreshAfterDate = new Date(Date.now() + 15 * 60000);
async function render(s) {
  if (family.startsWith("accessory")) lockScreen(widget, s, family);
  else await homeScreen(widget, s, family);
}

let answer = null;
try {
  answer = await carStateRetry();
} catch {
  answer = null;
}
try {
  if (answer && answer.status === 401) {
    message(widget, "KIT", "Code refusé : recopiez le script depuis KIT › Réglages › Widget.");
  } else if (answer && answer.data && answer.data.ok) {
    keepLast(answer.data);
    await render(answer.data);
  } else {
    // Réseau absent, serveur lent ou trop d'essais : la dernière réponse reçue,
    // et un nouvel essai dans 5 minutes.
    widget.refreshAfterDate = new Date(Date.now() + 5 * 60000);
    const last = readLast();
    if (last) await render(last);
    else if (answer && answer.status === 429) message(widget, "KIT", "Trop d'essais : réessai dans 15 minutes.");
    else if (answer) message(widget, "KIT", "Pas encore de données de la voiture.");
    else message(widget, "KIT", "Pas de réseau pour l'instant : nouvel essai dans 5 minutes.");
  }
} catch (error) {
  message(widget, "KIT", `Affichage impossible : ${error && error.message ? error.message : error}`);
}
if (config.runsInWidget) Script.setWidget(widget);
else await widget.presentMedium();
Script.complete();
