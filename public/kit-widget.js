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
  request.timeoutInterval = 25;
  const data = await request.loadJSON();
  return { status: request.response.statusCode, data };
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
  const line = widget.addText(chargingText(s) || (s.stale ? `Endormie · ${ago(s.at)}` : "À jour"));
  line.font = Font.systemFont(11);
}

/** Grand format : l'état de la voiture, une ligne par élément. */
function statusRows(widget, s, pad, gap) {
  const rows = [
    [
      "lock.fill",
      "Verrou",
      s.locked === false ? "Ouverte" : s.locked === true ? "Verrouillée" : "—",
      s.locked === false,
    ],
    ["eye.fill", "Sentinelle", s.sentry ? "Activée" : "Désactivée", s.sentry],
    ["fanblades.fill", "Climatisation", s.climateOn ? "Allumée" : "Éteinte", s.climateOn],
    ["bolt.car.fill", "Recharge", chargingText(s) || "Débranchée", s.charging === "Charging"],
    [
      "gauge.with.dots.needle.33percent",
      "Compteur",
      typeof s.odometerKm === "number" ? `${s.odometerKm.toLocaleString("fr-FR")} km` : "—",
      false,
    ],
  ];
  widget.addSpacer(gap);
  for (const [icon, label, value, lit] of rows) {
    const row = widget.addStack();
    row.centerAlignContent();
    row.setPadding(pad, 0, pad, 0);
    const box = row.addStack();
    box.size = new Size(22, 18);
    box.centerAlignContent();
    addSymbol(box, symbol(icon, 15, lit ? RED : MUTE));
    row.addSpacer(10);
    const name = row.addText(label);
    name.font = Font.systemFont(14);
    name.textColor = MUTE;
    row.addSpacer();
    const text = row.addText(value);
    text.font = Font.semiboldSystemFont(14);
    text.textColor = lit ? RED : WHITE;
    text.lineLimit = 1;
  }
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
}

/** Le pourcentage, la barre, l'autonomie et la recharge. */
function batteryBlock(stack, s, barWidth, size) {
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
      typeof s.limit === "number" ? `limite ${s.limit} %` : null,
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

function temperatures(stack, s) {
  const temps = [
    typeof s.insideC === "number" ? `${Math.round(s.insideC)}° dedans` : null,
    typeof s.outsideC === "number" ? `${Math.round(s.outsideC)}° dehors` : null,
    s.climateOn ? "clim allumée" : null,
  ].filter(Boolean);
  if (!temps.length) return;
  const t = stack.addText(temps.join(" · "));
  t.font = Font.systemFont(12);
  t.textColor = MUTE;
  t.lineLimit = 1;
  t.minimumScaleFactor = 0.8;
}

function footer(widget, s) {
  const foot = widget.addText(s.stale ? `Endormie · ${ago(s.at)}` : `À jour · ${ago(s.at) || "à l'instant"}`);
  foot.font = Font.systemFont(10);
  foot.textColor = MUTE;
}

async function homeScreen(widget, s, family) {
  widget.backgroundColor = BG;
  widget.setPadding(12, 14, 12, 14);
  header(widget, s);
  const art = family === "small" ? null : await carArt(s);
  if (art && family === "medium") {
    // La batterie à gauche, la voiture à droite.
    widget.addSpacer(2);
    const row = widget.addStack();
    row.centerAlignContent();
    const left = row.addStack();
    left.layoutVertically();
    batteryBlock(left, s, 120, 34);
    row.addSpacer();
    const car = row.addImage(art);
    car.imageSize = new Size(170, 88);
    widget.addSpacer();
    footer(widget, s);
    return;
  }
  if (art && family === "large") {
    // La voiture en grand, la batterie à côté, puis l'état ligne par ligne.
    widget.addSpacer(4);
    const row = widget.addStack();
    row.centerAlignContent();
    const car = row.addImage(art);
    car.imageSize = new Size(196, 102);
    row.addSpacer(8);
    const right = row.addStack();
    right.layoutVertically();
    batteryBlock(right, s, 96, 34);
    widget.addSpacer(2);
    temperatures(widget, s);
    statusRows(widget, s, 4, 6);
    widget.addSpacer();
    footer(widget, s);
    return;
  }
  widget.addSpacer(6);
  batteryBlock(widget, s, family === "small" ? 120 : family === "large" ? 300 : 290, family === "small" ? 34 : 38);
  if (family !== "small") temperatures(widget, s);
  if (family === "large") statusRows(widget, s, 7, 14);
  widget.addSpacer();
  footer(widget, s);
}

const family = config.widgetFamily || "medium";
const widget = new ListWidget();
widget.url = `${CONF.server}/app`;
widget.refreshAfterDate = new Date(Date.now() + 15 * 60000);
try {
  const answer = await carState();
  if (answer.status === 401) {
    message(widget, "KIT", "Code refusé : recopiez le script depuis KIT › Réglages › Widget.");
  } else if (answer.status === 429) {
    message(widget, "KIT", "Trop d'essais : réessai dans 15 minutes.");
  } else if (!answer.data || !answer.data.ok) {
    message(widget, "KIT", "Pas encore de données de la voiture.");
  } else if (family.startsWith("accessory")) {
    lockScreen(widget, answer.data, family);
  } else {
    await homeScreen(widget, answer.data, family);
  }
} catch (error) {
  message(widget, "KIT", "Serveur injoignable pour l'instant.");
}
if (config.runsInWidget) Script.setWidget(widget);
else await widget.presentMedium();
Script.complete();
