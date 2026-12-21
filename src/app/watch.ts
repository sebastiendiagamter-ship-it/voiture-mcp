// Voice commands from Siri (iPhone, CarPlay, Apple Watch). A Shortcuts shortcut dictates a
// sentence and POSTs it to /voix, as plain text or {"texte": "…"}, with the
// watch code either in "Authorization: Bearer <code>" or in the address
// (/voix?cle=<code>, which the app hands over ready to paste);
// the sentence goes through the same parser as the app's voice panel
// (voice-parser.ts), the command runs through the same MCP tools as /app/mcp,
// and the answer comes back as plain French text for the watch to read aloud.
//
// The watch code is made in the app (Plus tab, behind the session cookie and
// Face ID) through /app/watch and shown once; only its SHA-256 is kept, in
// OAUTH_KV, so revoking it is deleting that hash.

import { OWNER_ID } from "../auth";
import { readBoundedBody } from "../body";
import { secretsEqual } from "../bytes";
import type { Env } from "../env";
import { allowedDangerousActions, gateTools } from "../mcp/dangerous";
import { toolDefinitions } from "../mcp/server";
import { failureWindow, PASSPHRASE_FAILURE_LIMIT, recordFailure } from "../oauth/authorize";
import { fetchAgenda } from "./agenda";
import { addTrackPoint } from "./carnet";
import { readHome } from "./home";
import { imageType, photoVersion, WIDGET_ART, widgetArtKey } from "./photo";
import { type VoiceIntent, voiceParser } from "./voice-parser";
import { base64url } from "./webauthn";
import { widgetAlerts, widgetClimate, widgetDay, widgetMonth, widgetParking } from "./widget";

export const WATCH_PATH = "/voix";
export const WIDGET_PATH = "/widget";
export const APP_WATCH_PATH = "/app/watch";
const TOKEN_KEY = "watch:token-hash";
// The Scriptable widget's own code (/widget only), so copying the widget's
// script never replaces the code of the Siri shortcut.
const WIDGET_TOKEN_KEY = "widget:token-hash";
const MAX_BODY_BYTES = 4_096;
const WAKE_POLLS = 10;
const WAKE_POLL_MS = 3_000;

const LEVELS = ["off", "low", "medium", "high"];

async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// The watch code, managed from the app
// ---------------------------------------------------------------------------

/** POST {} → { exists }; {"action":"create"} → { exists, token } (shown once); {"action":"revoke"} → { exists };
 * {"action":"widget"} → { exists, widgetToken }: a new code for /widget only, put in the copied widget script. */
export async function handleWatchCode(request: Request, env: Env): Promise<Response> {
  const body = await readBoundedBody(request, 1_024);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let action: unknown;
  try {
    action = body.byteLength ? (JSON.parse(new TextDecoder().decode(body)) as { action?: unknown })?.action : undefined;
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  if (action === "create") {
    const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
    await env.OAUTH_KV.put(TOKEN_KEY, await sha256Hex(token));
    return Response.json({ exists: true, token });
  }
  if (action === "widget") {
    const widgetToken = base64url(crypto.getRandomValues(new Uint8Array(32)));
    await env.OAUTH_KV.put(WIDGET_TOKEN_KEY, await sha256Hex(widgetToken));
    return Response.json({ exists: (await env.OAUTH_KV.get(TOKEN_KEY)) !== null, widgetToken });
  }
  if (action === "revoke") {
    await env.OAUTH_KV.delete(TOKEN_KEY);
    return Response.json({ exists: false });
  }
  if (action !== undefined) return Response.json({ error: "bad_action" }, { status: 400 });
  return Response.json({ exists: (await env.OAUTH_KV.get(TOKEN_KEY)) !== null });
}

// ---------------------------------------------------------------------------
// /voix
// ---------------------------------------------------------------------------

function say(text: string, status = 200): Response {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/** The sentence from a JSON body ({"texte": "…"}) or a plain-text one. */
function sentence(body: Uint8Array): string {
  const raw = new TextDecoder().decode(body).trim();
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as { texte?: unknown; text?: unknown };
      const value = parsed.texte ?? parsed.text;
      return typeof value === "string" ? value.trim().slice(0, 300) : "";
    } catch {
      return "";
    }
  }
  return raw.slice(0, 300);
}

type ToolAnswer = { ok: boolean; data: Record<string, unknown> };

/** A failure whose message is meant for the owner's ears. */
class SpokenError extends Error {}

/** The MCP tools, called directly, as the owner. */
function toolRunner(env: Env) {
  const owner = env.OWNER.get(env.OWNER.idFromName(OWNER_ID));
  const tools = gateTools(toolDefinitions(owner), allowedDangerousActions(env));
  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return { ok: false, data: { summary: "Cette commande n'est pas disponible." } };
    const result = await tool.handler(args);
    return { ok: !result.isError, data: (result.structuredContent ?? {}) as Record<string, unknown> };
  }
  async function wake(): Promise<void> {
    const woke = await call("tesla_wake", { confirm: true });
    if (!woke.ok) throw new SpokenError("La voiture dort et ne répond pas.");
    for (let i = 0; i < WAKE_POLLS; i++) {
      await new Promise((resolve) => setTimeout(resolve, WAKE_POLL_MS));
      const status = await call("tesla_vehicle_status");
      if (status.ok && status.data.state === "online") return;
    }
    throw new SpokenError("La voiture ne s'est pas réveillée. Réessaie dans un instant.");
  }
  /** A command, waking the car once if it is asleep. */
  async function command(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    let answer = await call(name, { ...args, confirm: true });
    if (!answer.ok && answer.data.error === "vehicle_asleep") {
      await wake();
      answer = await call(name, { ...args, confirm: true });
    }
    if (!answer.ok) throw new SpokenError("La voiture a refusé la commande.");
    return answer.data;
  }
  return { call, command, wake };
}

const km = (miles: unknown) =>
  typeof miles === "number" ? `${Math.round(miles * 1.609344).toLocaleString("fr-FR")} kilomètres` : "";
const deg = (celsius: unknown) =>
  typeof celsius === "number" ? `${celsius.toFixed(1).replace(".", ",").replace(",0", "")} degrés` : "";

async function nextAppointment(env: Env): Promise<{ title: string; start: string; place: string } | null> {
  const answer = (await (await fetchAgenda(env)).json()) as {
    events?: { title: string; start: string; end: string; allDay: boolean; place: string }[];
  };
  const now = Date.now();
  const coming = (answer.events ?? []).filter((ev) => !ev.allDay && Date.parse(ev.end) > now);
  return coming.find((ev) => ev.place) ?? coming[0] ?? null;
}

const PARIS_TIME = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });
const PARIS_DAY = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  weekday: "long",
  day: "numeric",
  month: "long",
});

async function answerQuestion(kind: string, tools: ReturnType<typeof toolRunner>, env: Env): Promise<string> {
  if (kind === "next") {
    const next = await nextAppointment(env);
    if (!next) return "Aucun rendez-vous à venir cette semaine.";
    const start = new Date(next.start);
    return `Prochain rendez-vous : ${next.title}, ${PARIS_DAY.format(start)} à ${PARIS_TIME.format(start)}${next.place ? `, ${next.place}` : ""}.`;
  }
  const endpoints = ["charge_state", "climate_state", "vehicle_state"];
  let answer = await tools.call("tesla_vehicle_data", { endpoints });
  let stale = false;
  if (!answer.ok) {
    answer = await tools.call("tesla_vehicle_data_cached", {});
    stale = true;
  }
  if (!answer.ok) return "La voiture dort et je n'ai pas encore de données. Ouvre l'appli pour la réveiller.";
  const data = (answer.data.data ?? answer.data) as Record<string, Record<string, unknown> | undefined>;
  const c = data.charge_state ?? {};
  const k = data.climate_state ?? {};
  const v = data.vehicle_state ?? {};
  const prefix = stale ? "D'après les dernières données, " : "";
  const battery =
    typeof c.battery_level === "number" ? `batterie à ${c.battery_level} %, ${km(c.battery_range)} d'autonomie` : "";
  if (kind === "battery") {
    if (!battery) return "Je n'ai pas les données de la batterie.";
    return `${prefix}${battery}${c.charging_state === "Charging" ? ", en charge" : ""}.`;
  }
  if (kind === "locked") {
    if (v.locked === true) return `${prefix}la voiture est verrouillée.`;
    if (v.locked === false) return `${prefix}la voiture n'est pas verrouillée.`;
    return "Je ne sais pas si la voiture est verrouillée.";
  }
  if (kind === "temperature") {
    return `${prefix}il fait ${deg(k.inside_temp) || "une température inconnue"} dans la voiture et ${deg(k.outside_temp) || "une température inconnue"} dehors.`;
  }
  if (kind === "sentry") return `${prefix}le mode Sentinelle est ${v.sentry_mode ? "activé" : "désactivé"}.`;
  if (kind === "position") return "Pour la position, ouvre l'onglet Trajets de l'appli sur ton iPhone.";
  const locked = v.locked === true ? "voiture verrouillée" : v.locked === false ? "voiture déverrouillée" : "";
  const parts = [battery, locked, deg(k.inside_temp) ? `${deg(k.inside_temp)} à l'intérieur` : ""].filter(Boolean);
  return parts.length ? `${prefix}${parts.join(", ")}.` : "Je n'ai pas l'état de la voiture.";
}

async function runIntent(intent: VoiceIntent, tools: ReturnType<typeof toolRunner>, env: Env): Promise<string> {
  const args = intent.args ?? {};
  switch (intent.action) {
    case "goHome": {
      const home = await readHome(env);
      if (!home.address) return "Enregistre d'abord l'adresse de la maison dans l'onglet Trajets de l'appli.";
      await tools.command("tesla_navigation_send_destination", { destination: home.address });
      return "Itinéraire vers la maison envoyé à la voiture.";
    }
    case "goNext": {
      const next = await nextAppointment(env);
      if (!next?.place) return "Je ne trouve pas de prochain rendez-vous avec une adresse.";
      await tools.command("tesla_navigation_send_destination", { destination: next.place });
      return `Itinéraire vers ${next.title} envoyé à la voiture.`;
    }
    case "goTo":
      await tools.command("tesla_navigation_send_destination", { destination: String(args.place) });
      return `Itinéraire vers ${String(args.place)} envoyé à la voiture.`;
    case "climate":
      if (!args.on) {
        await tools.command("tesla_climate_stop");
        return "Climatisation coupée.";
      }
      if (typeof args.temp === "number") {
        await tools.command("tesla_climate_set_temperatures", {
          driver_temp_celsius: args.temp,
          passenger_temp_celsius: args.temp,
        });
      }
      await tools.command("tesla_climate_start");
      return typeof args.temp === "number" ? `Climatisation lancée à ${deg(args.temp)}.` : "Climatisation lancée.";
    case "defrost":
      await tools.command("tesla_climate_set_preconditioning_max", { on: Boolean(args.on) });
      return args.on ? "Dégivrage maximal lancé." : "Dégivrage arrêté.";
    case "wheel":
      await tools.command("tesla_climate_start");
      await tools.command("tesla_steering_wheel_heater_set", { on: Boolean(args.on) });
      return args.on ? "Volant chauffant allumé." : "Volant chauffant éteint.";
    case "seat": {
      const level = Number(args.level ?? 3);
      await tools.command("tesla_climate_start");
      await tools.command("tesla_seat_heater_set", { seats: [{ seat: String(args.seat), level: LEVELS[level] }] });
      return level ? `Siège chauffant réglé au niveau ${level}.` : "Siège chauffant éteint.";
    }
    case "sentry":
      await tools.command(args.on ? "tesla_sentry_mode_on" : "tesla_sentry_mode_off");
      return args.on ? "Mode Sentinelle activé." : "Mode Sentinelle désactivé.";
    case "limit":
      await tools.command("tesla_charge_set_limit", { percent: Number(args.percent) });
      return `Limite de charge réglée à ${Number(args.percent)} pour cent.`;
    case "charge":
      await tools.command(args.on ? "tesla_charge_start" : "tesla_charge_stop");
      return args.on ? "Recharge lancée." : "Recharge arrêtée.";
    case "wake":
      await tools.wake();
      return "La voiture est réveillée.";
    case "partyOn":
      await tools.command("tesla_climate_set_keeper_mode", { mode: "camp" });
      if ((await playback(tools)) !== "Playing") await tools.command("tesla_media_toggle_playback");
      return "Mode fête lancé : mode Camping activé et musique en lecture. Pour l'entendre dehors, choisis Boombox puis Lire le média en cours sur l'écran.";
    case "partyOff":
      if ((await playback(tools)) === "Playing") await tools.command("tesla_media_toggle_playback");
      await tools.command("tesla_climate_set_keeper_mode", { mode: "off" });
      await tools.command("tesla_climate_stop");
      return "Fin de la fête : musique en pause, mode Camping et clim coupés.";
    default: {
      const simple: Record<string, [string, Record<string, unknown>, string]> = {
        lock: ["tesla_lock", {}, "Voiture verrouillée."],
        unlock: ["tesla_unlock", {}, "Voiture déverrouillée."],
        trunkOpen: ["tesla_trunk_open", {}, "Coffre ouvert."],
        trunkClose: ["tesla_trunk_close", {}, "Coffre fermé."],
        frunkOpen: ["tesla_frunk_open", {}, "Coffre avant ouvert."],
        windowsVent: ["tesla_windows_vent", {}, "Vitres entrouvertes."],
        windowsClose: ["tesla_windows_close", {}, "Vitres fermées."],
        portOpen: ["tesla_charge_port_open", {}, "Trappe de recharge ouverte."],
        portClose: ["tesla_charge_port_close", {}, "Trappe de recharge fermée."],
        honk: ["tesla_honk_horn", {}, "Coup de klaxon envoyé."],
        flash: ["tesla_flash_lights", {}, "Appel de phares envoyé."],
        volUp: ["tesla_media_volume_up", {}, "Volume monté."],
        volDown: ["tesla_media_volume_down", {}, "Volume baissé."],
        nextTrack: ["tesla_media_next_track", {}, "Morceau suivant."],
        prevTrack: ["tesla_media_previous_track", {}, "Morceau précédent."],
        playPause: ["tesla_media_toggle_playback", {}, "Lecture ou pause."],
      };
      const known = intent.action ? simple[intent.action] : undefined;
      if (!known) return "Je n'ai pas compris.";
      await tools.command(known[0], known[1]);
      return known[2];
    }
  }
}

/** The car's player: "Playing", "Paused", "Stopped", or "" when unknown. */
async function playback(tools: ReturnType<typeof toolRunner>): Promise<string> {
  const read = await tools.call("tesla_vehicle_data", { endpoints: ["vehicle_state"] });
  const data = (read.data.data ?? {}) as { vehicle_state?: { media_info?: { media_playback_status?: unknown } } };
  const status = data.vehicle_state?.media_info?.media_playback_status;
  return typeof status === "string" ? status : "";
}

/** The watch code check shared by /voix and /widget (which also takes the
 * widget's own code): null when it is right, else the refusal (failed
 * attempts are counted per address). */
async function refuseWatchCode(request: Request, env: Env, widget = false): Promise<Response | null> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const now = Math.floor(Date.now() / 1000);
  const window = await failureWindow(env, ip, now);
  if (window && window.count >= PASSPHRASE_FAILURE_LIMIT) return say("Trop d'essais. Réessaie dans 15 minutes.", 429);
  const stored = await env.OAUTH_KV.get(TOKEN_KEY);
  const widgetStored = widget ? await env.OAUTH_KV.get(WIDGET_TOKEN_KEY) : null;
  const fromHeader = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  const fromAddress = new URL(request.url).searchParams.get("cle") ?? "";
  const presented = fromHeader ?? (/^[A-Za-z0-9_-]{20,100}$/.test(fromAddress) ? fromAddress : undefined);
  const hash = presented ? await sha256Hex(presented) : "";
  const matches =
    (stored !== null && (await secretsEqual(hash, stored))) ||
    (widgetStored !== null && (await secretsEqual(hash, widgetStored)));
  if (!presented || !matches) {
    await recordFailure(env, ip, now);
    return say("Code Apple Watch refusé. Crée un nouveau code dans l'appli, onglet Plus.", 401);
  }
  return null;
}

/** /widget (Scriptable widget on the Home or Lock Screen, same code as
 * /voix): the car's state as JSON. Never wakes the car: asleep, it answers
 * the last data the car reported, with stale: true. art is the version of
 * the widget's car pictures (null when the app has not drawn them);
 * ?image=libre|branchee|charge answers one of those pictures. */
/** The value of `work`, or `fallback` if it takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([work, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

/** A widget block computed within `ms`, else the last one computed (null at first). */
async function lastGood<T>(env: Env, name: string, work: Promise<T>, ms: number): Promise<T | null> {
  const key = `widget:last-${name}`;
  const LATE = Symbol("late");
  const value = await within<T | null | typeof LATE>(
    work.catch(() => null),
    ms,
    LATE,
  );
  const kept = await env.OAUTH_KV.get(key).catch(() => null);
  let last: { at: number; v: T } | null = null;
  try {
    const parsed = kept ? JSON.parse(kept) : null;
    last =
      parsed && typeof parsed === "object" && "at" in parsed && "v" in parsed
        ? parsed
        : parsed
          ? { at: 0, v: parsed as T }
          : null;
  } catch {
    last = null;
  }
  if (value !== LATE && value !== null) {
    // Free KV plan: 1,000 writes a day. The widget refreshes often, so the fallback copy is only
    // rewritten when it changed and is more than 30 minutes old (a stale copy is only shown when late).
    const text = JSON.stringify(value);
    if (!last || (Date.now() - last.at > 30 * 60_000 && JSON.stringify(last.v) !== text)) {
      await env.OAUTH_KV.put(key, JSON.stringify({ at: Date.now(), v: value }), { expirationTtl: 2 * 86400 }).catch(
        () => {},
      );
    }
    return value;
  }
  if (value === null) return null;
  return last ? last.v : null;
}

export async function handleWatchWidget(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Response> {
  const refused = await refuseWatchCode(request, env, true);
  if (refused) return refused;
  const image = new URL(request.url).searchParams.get("image");
  if (image !== null) {
    const state = WIDGET_ART.find((name) => name === image);
    const stored = state ? await env.OAUTH_KV.get(widgetArtKey(state), "arrayBuffer") : null;
    const type = stored ? imageType(new Uint8Array(stored)) : null;
    if (!stored || !type) return new Response(null, { status: 404 });
    return new Response(stored, { headers: { "Content-Type": type, "Cache-Control": "no-store" } });
  }
  const art = await env.OAUTH_KV.get(widgetArtKey("charge"), "arrayBuffer");
  const tools = toolRunner(env);
  // The widget gives up after about 20 s: every slow step has its own time limit
  // and falls back to the last good value, so the answer always comes in time.
  let answer = await within(
    tools.call("tesla_vehicle_data", {
      endpoints: ["charge_state", "climate_state", "vehicle_state", "location_data"],
    }),
    8000,
    { ok: false } as Awaited<ReturnType<typeof tools.call>>,
  );
  const stale = !answer.ok;
  if (stale) answer = await tools.call("tesla_vehicle_data_cached", {});
  const headers = { "Cache-Control": "no-store" };
  if (!answer.ok) return Response.json({ ok: false, stale: true }, { headers });
  const data = (answer.data.data ?? answer.data) as Record<string, Record<string, unknown> | undefined> & {
    state?: unknown;
  };
  const c = data.charge_state ?? {};
  const k = data.climate_state ?? {};
  const v = data.vehicle_state ?? {};
  const g = data.drive_state ?? {};
  const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const miles = n(c.battery_range);
  const odometer = n(v.odometer);
  const stamp = n(c.timestamp) ?? n(v.timestamp);
  const level = n(c.battery_level);
  const rangeKm = miles === null ? null : Math.round(miles * 1.609344);
  const exactKm = odometer === null ? null : odometer * 1.609344;
  const odometerKm = exactKm === null ? null : Math.round(exactKm);
  const [day, month] = await Promise.all([
    lastGood(env, "day", widgetDay(env, { level, rangeKm }, fetcher, wait), 7000),
    widgetMonth(env).catch(() => null),
  ]);
  // After the day plan: both may ask OpenStreetMap, one lookup at a time.
  const parking = await lastGood(env, "parking", widgetParking(env, g, v, exactKm, fetcher, wait), 4000);
  // A fresh position with the odometer: one more reading for the driving log.
  if (!stale && n(g.latitude) !== null && n(g.longitude) !== null && exactKm !== null && level !== null)
    await addTrackPoint(env, [
      Math.floor(Date.now() / 60_000),
      n(g.latitude) as number,
      n(g.longitude) as number,
      Math.round(exactKm * 10) / 10,
      level,
    ]).catch(() => {});
  return Response.json(
    {
      ok: true,
      stale,
      name: typeof v.vehicle_name === "string" ? v.vehicle_name : null,
      at: stamp === null ? null : new Date(stamp).toISOString(),
      level,
      rangeKm,
      limit: n(c.charge_limit_soc),
      charging: typeof c.charging_state === "string" ? c.charging_state : null,
      minutesToFull: n(c.minutes_to_full_charge),
      locked: typeof v.locked === "boolean" ? v.locked : null,
      sentry: v.sentry_mode === true,
      climateOn: k.is_climate_on === true,
      insideC: n(k.inside_temp),
      outsideC: n(k.outside_temp),
      odometerKm,
      art: art ? await photoVersion(art) : null,
      day,
      month,
      alerts: widgetAlerts(v, c),
      climate: widgetClimate(k, day?.next ?? null),
      parking,
    },
    { headers },
  );
}

export async function handleWatchVoice(request: Request, env: Env): Promise<Response> {
  const refused = await refuseWatchCode(request, env);
  if (refused) return refused;
  const body = await readBoundedBody(request, MAX_BODY_BYTES);
  if (body === null) return say("Phrase trop longue.", 413);
  // Siri runs the shortcut named « KIT », so the wake word is usually not in
  // the sentence; when it is (« KIT, ouvre le coffre »), it is dropped.
  const said = sentence(body);
  const text = voiceParser.wake(said) ?? said;
  if (!text) return say("Je n'ai rien entendu.");
  const intent = voiceParser.parse(text);
  if (!intent) return say(`Je n'ai pas compris « ${text} ».`);
  const tools = toolRunner(env);
  try {
    return say(intent.ask ? await answerQuestion(intent.ask, tools, env) : await runIntent(intent, tools, env));
  } catch (error) {
    return say(error instanceof SpokenError ? error.message : "La commande n'a pas abouti.");
  }
}
