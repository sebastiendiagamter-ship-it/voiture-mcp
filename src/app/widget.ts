// What the Scriptable widget shows besides the battery, worked out on the
// server from what it already keeps:
// - the day: the appointments still to come today (or tomorrow's, once
//   today's are over), the kilometres from home through them and back, and
//   the battery left on the way back, from the range per percent;
// - the month: what charging cost since the 1st (home at the owner's prices,
//   Superchargers at his average price), the kilometres driven, and what the
//   same kilometres would have cost in petrol;
// - the alerts: tyre pressure, a software update, an opening left open, a
//   low battery;
// - the climate: the temperatures, and when to start the climate before the
//   next appointment when it is cold or hot outside;
// - the parking: where the car stands (home, or the town, from
//   OpenStreetMap, kept 90 days), since when (from the watcher's readings),
//   and whether Sentry Mode is on. Asleep, the car gives no position: the
//   last one seen (by /widget or in the watcher's readings) stands in, with
//   when it was seen.
// Never wakes the car: it reads the data /widget already got.

import type { Env } from "../env";
import { type AgendaEvent, fetchAgenda } from "./agenda";
import { distance, readSamples, type Sample } from "./battery";
import { chargeTotals, readFastPrice, readFuel, readSessions, readTariff } from "./charges";
import { readHome } from "./home";
import { freeLegs, locate, readPoint, USER_AGENT } from "./route";

export type WidgetDay = {
  label: string;
  count: number;
  stops: { time: string; place: string }[];
  km: number | null;
  returnLevel: number | null;
  /** The next appointment's start and the drive to it, for the climate advice. */
  next: { at: string; minutes: number | null } | null;
};
export type WidgetClimate = { outsideC: number | null; insideC: number | null; on: boolean; advice: string | null };
export type WidgetParking = {
  moving: boolean;
  speedKmh: number | null;
  place: string | null;
  since: string | null;
  /** When the position shown was seen, if it is an older one. */
  seen: string | null;
  sentry: boolean;
};
export type WidgetMonth = {
  label: string;
  cost: number | null;
  kwh: number;
  offpeakPct: number | null;
  km: number | null;
  petrol: number | null;
};

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const PARIS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export const HOUR = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });
const MONTH = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", month: "long" });
const OFFSET = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", timeZoneName: "shortOffset" });
export const parisDay = (ms: number) => PARIS.format(new Date(ms));

/** Midnight in Paris on the 1st of the month holding `ms`. */
export function monthStart(ms: number): number {
  const [year, month] = parisDay(ms).split("-").map(Number);
  const utc = Date.UTC(year as number, (month as number) - 1, 1);
  const name = OFFSET.formatToParts(new Date(utc)).find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{1,2})/.exec(name);
  const offset = m ? (m[1] === "-" ? -1 : 1) * Number(m[2]) * 60 : 0;
  return utc - offset * 60_000;
}

/** The town of an address ("2 Rue du 4 Septembre, 33780, SOULAC SUR MER" → "Soulac sur Mer"). */
export function town(address: string): string {
  const parts = address
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const withPostcode = parts.find((part) => /\b\d{5}\b/.test(part));
  let name = withPostcode ? withPostcode.replace(/\b\d{5}\b/, "").trim() : "";
  if (!name && withPostcode) name = parts[parts.indexOf(withPostcode) + 1] ?? "";
  name ||= parts[parts.length - 1] ?? address;
  if (name === name.toUpperCase())
    name = name
      .toLowerCase()
      .replace(/(^|[\s-])(\p{L})/gu, (_, sep: string, letter: string) => sep + letter.toUpperCase());
  return name
    .replace(/\b(Sur|Sous|De|Du|Des|La|Le|Les|En)\b/g, (word, offset: number) => (offset ? word.toLowerCase() : word))
    .slice(0, 40);
}

/** The appointments the day plan covers: today's still to come, else tomorrow's. */
export function dayEvents(events: AgendaEvent[], now: number): { label: string; events: AgendaEvent[] } {
  const timed = events.filter((event) => !event.allDay && event.place);
  const today = parisDay(now);
  const left = timed.filter((event) => parisDay(Date.parse(event.start)) === today && Date.parse(event.end) > now);
  if (left.length) return { label: "Aujourd'hui", events: left };
  const tomorrow = parisDay(now + 86_400_000);
  return { label: "Demain", events: timed.filter((event) => parisDay(Date.parse(event.start)) === tomorrow) };
}

/** The drive for these appointments: home, each one, home again (worked out
 * once every six hours at most). */
export async function drivePlan(
  env: Env,
  chosen: AgendaEvent[],
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<{ km: number; minutes: (number | null)[] }> {
  const home = (await readHome(env)).address;
  const places = [...(home ? [home] : []), ...chosen.map((event) => event.place), ...(home ? [home] : [])];
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(places.join("|"))));
  const key = `widget:day2:${[...digest.slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  let plan = (await env.OAUTH_KV.get(key, "json")) as { km: number; minutes: (number | null)[] } | null;
  if (plan === null) {
    const { legs } = await freeLegs(
      env,
      places.map((address) => readPoint({ address })),
      fetcher,
      wait,
    );
    const found = legs.filter((leg) => leg !== null);
    plan = {
      km: found.length ? Math.round(found.reduce((total, leg) => total + (leg?.km ?? 0), 0)) : -1,
      // The drive to each appointment (from home, then from the one before).
      minutes: chosen.map((_, i) => legs[home ? i : i - 1]?.minutes ?? null),
    };
    await env.OAUTH_KV.put(key, JSON.stringify(plan), { expirationTtl: 6 * 3600 });
  }
  return plan;
}

/** Tomorrow's appointments and the kilometres they take, for the evening
 * reminder to plug the car in (null without appointments). */
export async function tomorrowPlan(
  env: Env,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
  now = Date.now(),
): Promise<{ count: number; km: number | null } | null> {
  const agenda = (await (await fetchAgenda(env, fetcher)).json()) as { events?: AgendaEvent[] };
  const tomorrow = parisDay(now + 86_400_000);
  const events = (agenda.events ?? []).filter(
    (event) => !event.allDay && event.place && parisDay(Date.parse(event.start)) === tomorrow,
  );
  if (!events.length) return null;
  const plan = await drivePlan(env, events.slice(0, 8), fetcher, wait);
  return { count: events.length, km: plan.km < 0 ? null : plan.km };
}

export async function widgetDay(
  env: Env,
  car: { level: number | null; rangeKm: number | null },
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
  now = Date.now(),
): Promise<WidgetDay | null> {
  const agenda = (await (await fetchAgenda(env, fetcher)).json()) as { events?: AgendaEvent[] };
  const { label, events } = dayEvents(agenda.events ?? [], now);
  if (!events.length) return { label, count: 0, stops: [], km: 0, returnLevel: car.level, next: null };
  const chosen = events.slice(0, 8);
  const plan = await drivePlan(env, chosen, fetcher, wait);
  const driven = plan.km < 0 ? null : plan.km;
  const nextIndex = chosen.findIndex((event) => Date.parse(event.start) > now);
  const next = chosen[nextIndex];
  const perPercent = finite(car.level) && finite(car.rangeKm) && car.level > 0 ? car.rangeKm / car.level : null;
  return {
    label,
    count: events.length,
    stops: chosen.slice(0, 4).map((event) => ({ time: HOUR.format(new Date(event.start)), place: town(event.place) })),
    km: driven,
    returnLevel:
      driven !== null && perPercent && finite(car.level) ? Math.round(car.level - driven / perPercent) : null,
    next: next ? { at: next.start, minutes: plan.minutes[nextIndex] ?? null } : null,
  };
}

const COLD_C = 7;
const HOT_C = 27;
const PREHEAT_MIN = 15;

/** The temperatures, and when to start the climate: 15 minutes before
 * leaving for the next appointment (today's, or tomorrow's first) when it is
 * 7° or less, or 27° or more, outside. */
export function widgetClimate(
  climate: Record<string, unknown>,
  next: WidgetDay["next"],
  now = Date.now(),
): WidgetClimate {
  const outsideC = finite(climate.outside_temp) ? Math.round(climate.outside_temp) : null;
  const insideC = finite(climate.inside_temp) ? Math.round(climate.inside_temp) : null;
  const on = climate.is_climate_on === true;
  let advice: string | null = null;
  const start = next ? Date.parse(next.at) : Number.NaN;
  if (!on && outsideC !== null && (outsideC <= COLD_C || outsideC >= HOT_C) && next && start > now) {
    const leave = start - (next.minutes ?? 20) * 60_000;
    const at = leave - PREHEAT_MIN * 60_000;
    const verb = outsideC <= COLD_C ? "Préchauffer" : "Rafraîchir";
    if (leave <= now) advice = null;
    else if (at <= now) advice = `${verb} maintenant`;
    else if (start - now <= 18 * 3_600_000)
      advice = `${verb} ${parisDay(at) === parisDay(now) ? "à" : "demain à"} ${HOUR.format(new Date(at))}`;
  }
  return { outsideC, insideC, on, advice };
}

const DATE = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "numeric", month: "short" });

/** When the car stopped where it is: the first of the watcher's readings
 * with today's odometer (null when the readings do not reach that far). */
export function parkedAt(samples: Sample[], odometerKm: number | null): number | null {
  const last = samples[samples.length - 1];
  if (odometerKm === null || !last || Math.abs(last[3] - odometerKm) > 1) return null;
  let first = samples.length - 1;
  while (first > 0 && Math.abs((samples[first - 1] as Sample)[3] - odometerKm) <= 0.5) first -= 1;
  return first === 0 ? null : (samples[first] as Sample)[0] * 60_000;
}

/** « 18:12 », « hier 18:12 » or « le 8 déc. ». */
function when(at: number, now: number): string {
  if (parisDay(at) === parisDay(now)) return HOUR.format(new Date(at));
  if (parisDay(at) === parisDay(now - 86_400_000)) return `hier ${HOUR.format(new Date(at))}`;
  return `le ${DATE.format(new Date(at))}`;
}

export function parkedSince(samples: Sample[], odometerKm: number | null, now = Date.now()): string | null {
  const at = parkedAt(samples, odometerKm);
  return at === null ? null : when(at, now);
}

const POSITION_KEY = "car:position";
type Position = { lat: number; lng: number; at: number };

/** A position as the watcher sends it ({lat, lng}), or null. */
export function validPosition(value: unknown): { lat: number; lng: number } | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  return finite(p.lat) && finite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180
    ? { lat: p.lat, lng: p.lng }
    : null;
}

export async function readPosition(env: Env): Promise<Position | null> {
  return (await env.OAUTH_KV.get(POSITION_KEY, "json")) as Position | null;
}

/** Keeps the last position seen (a newer one only; one write a few minutes at most when it has not moved). */
export async function savePosition(env: Env, point: { lat: number; lng: number }, at: number): Promise<void> {
  const kept = await readPosition(env);
  if (kept && kept.at >= at) return;
  if (kept && kmBetween(kept, point) < 0.05 && at - kept.at < 10 * 60_000) return;
  await env.OAUTH_KV.put(POSITION_KEY, JSON.stringify({ lat: point.lat, lng: point.lng, at }));
}

const HOME_KM = 0.25;
const REVERSE_TTL = 90 * 86_400;

/** Kilometres between two points (haversine). */
export function kmBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12_742 * Math.asin(Math.sqrt(h));
}

/** The town at a point, from OpenStreetMap (kept 90 days for each 100 m square). */
export async function townAt(
  env: Env,
  point: { lat: number; lng: number },
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<string | null> {
  const key = `rev:v1:${point.lat.toFixed(3)},${point.lng.toFixed(3)}`;
  const kept = await env.OAUTH_KV.get(key);
  if (kept !== null) return kept || null;
  // One Nominatim lookup a second, as its usage policy asks.
  await wait(1100);
  const url = new URL("https://nominatim.openstreetmap.org/reverse");
  url.search = new URLSearchParams({
    format: "jsonv2",
    zoom: "14",
    lat: point.lat.toFixed(5),
    lon: point.lng.toFixed(5),
  }).toString();
  const response = await fetcher(url, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "fr" } }).catch(
    () => null,
  );
  if (!response?.ok) return null;
  const address = ((await response.json()) as { address?: Record<string, unknown> }).address ?? {};
  const name = ["city", "town", "village", "municipality", "suburb"]
    .map((field) => address[field])
    .find((value): value is string => typeof value === "string" && value.length > 0);
  const found = name ? name.slice(0, 40) : "";
  await env.OAUTH_KV.put(key, found, { expirationTtl: REVERSE_TTL });
  return found || null;
}

/** Whether the car's last position seen is at home (null when either is unknown). */
export async function carAtHome(
  env: Env,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<boolean | null> {
  const [kept, home] = await Promise.all([readPosition(env), readHome(env)]);
  if (!kept || !home.address) return null;
  const homePoint = await locate(env, home.address, fetcher, () => wait(1100)).catch(() => null);
  return homePoint ? kmBetween(kept, homePoint) <= HOME_KM : null;
}

export async function widgetParking(
  env: Env,
  drive: Record<string, unknown>,
  vehicle: Record<string, unknown>,
  odometerKm: number | null,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
  now = Date.now(),
): Promise<WidgetParking> {
  const sentry = vehicle.sentry_mode === true;
  const shift = drive.shift_state;
  if (shift === "D" || shift === "R" || shift === "N") {
    const speedKmh = finite(drive.speed) ? Math.round(drive.speed * 1.609344) : null;
    if (finite(drive.latitude) && finite(drive.longitude))
      await savePosition(env, { lat: drive.latitude, lng: drive.longitude }, now);
    return { moving: true, speedKmh, place: null, since: null, seen: null, sentry };
  }
  const parked = parkedAt(await readSamples(env), odometerKm);
  let point: { lat: number; lng: number } | null = null;
  let seenAt: number | null = null;
  if (finite(drive.latitude) && finite(drive.longitude)) {
    point = { lat: drive.latitude, lng: drive.longitude };
    await savePosition(env, point, now);
  } else {
    const kept = await readPosition(env);
    if (kept) {
      point = { lat: kept.lat, lng: kept.lng };
      // Seen since the car stopped there: as good as a fresh one.
      if (parked === null || kept.at < parked) seenAt = kept.at;
    }
  }
  let place: string | null = null;
  if (point) {
    const home = (await readHome(env)).address;
    const homePoint = home ? await locate(env, home, fetcher, () => wait(1100)).catch(() => null) : null;
    place =
      homePoint && kmBetween(point, homePoint) <= HOME_KM
        ? "À la maison"
        : await townAt(env, point, fetcher, wait).catch(() => null);
  }
  return {
    moving: false,
    speedKmh: null,
    place,
    since: parked === null || seenAt !== null ? null : when(parked, now),
    seen: seenAt === null ? null : when(seenAt, now),
    sentry,
  };
}

export async function widgetMonth(env: Env, now = Date.now()): Promise<WidgetMonth> {
  const from = monthStart(now);
  const [sessions, tariff, fastPrice, samples, fuel] = await Promise.all([
    readSessions(env),
    readTariff(env),
    readFastPrice(env),
    readSamples(env),
    readFuel(env),
  ]);
  const totals = chargeTotals(sessions, tariff, fastPrice, from, now + 1);
  const cost = totals.homeCost === null ? null : totals.homeCost + (totals.fastCost ?? 0);
  const km = distance(samples, from, now);
  const name = MONTH.format(new Date(now));
  return {
    label: name.charAt(0).toUpperCase() + name.slice(1),
    cost: cost === null ? null : Math.round(cost * 100) / 100,
    kwh: Math.round((totals.home + totals.fast) * 10) / 10,
    offpeakPct:
      tariff && "offpeakHours" in tariff && totals.home > 0 ? Math.round((totals.offpeak / totals.home) * 100) : null,
    km,
    petrol: km === null ? null : Math.round(((km * fuel.per100) / 100) * fuel.price * 100) / 100,
  };
}

const BAR = (value: number) => value.toLocaleString("fr-FR", { maximumFractionDigits: 1 });
const TYRES: [string, string, string][] = [
  ["fl", "avant gauche", "front"],
  ["fr", "avant droit", "front"],
  ["rl", "arrière gauche", "rear"],
  ["rr", "arrière droit", "rear"],
];

/** What needs a look, from the car's last data. */
export function widgetAlerts(vehicle: Record<string, unknown>, charge: Record<string, unknown>): string[] {
  const alerts: string[] = [];
  const low: { name: string; pressure: number; advised: unknown }[] = [];
  for (const [wheel, name, axle] of TYRES) {
    const pressure = vehicle[`tpms_pressure_${wheel}`];
    const advised = vehicle[`tpms_rcp_${axle}_value`];
    const warned = vehicle[`tpms_soft_warning_${wheel}`] === true || vehicle[`tpms_hard_warning_${wheel}`] === true;
    if (finite(pressure) && pressure > 0 && (warned || (finite(advised) && pressure < advised * 0.9)))
      low.push({ name, pressure, advised });
  }
  // One line for the tyres, however many the car flags.
  const [one] = low;
  if (low.length === 1 && one)
    alerts.push(
      `Pneu ${one.name} bas : ${BAR(one.pressure)} bar${finite(one.advised) ? ` (conseillé ${BAR(one.advised)})` : ""}`,
    );
  else if (low.length > 1) {
    const pressures = low.map((tyre) => tyre.pressure);
    const [min, max] = [Math.min(...pressures), Math.max(...pressures)];
    const range = BAR(min) === BAR(max) ? `${BAR(min)} bar` : `${BAR(min)} à ${BAR(max)} bar`;
    alerts.push(`${low.length === 4 ? "Les 4 pneus" : `${low.length} pneus`} à regonfler : ${range}`);
  }
  const update = (vehicle.software_update ?? {}) as Record<string, unknown>;
  if (typeof update.status === "string" && update.status && update.status !== "none") {
    const version = typeof update.version === "string" && update.version.trim() ? ` ${update.version.trim()}` : "";
    alerts.push(update.status === "installing" ? `Mise à jour${version} en cours` : `Mise à jour${version} disponible`);
  }
  const open = (keys: string[]) => keys.some((key) => finite(vehicle[key]) && (vehicle[key] as number) !== 0);
  if (open(["df", "dr", "pf", "pr"])) alerts.push("Portière ouverte");
  if (open(["ft"])) alerts.push("Coffre avant ouvert");
  if (open(["rt"])) alerts.push("Coffre ouvert");
  if (open(["fd_window", "fp_window", "rd_window", "rp_window"])) alerts.push("Fenêtre ouverte");
  if (vehicle.locked === false) alerts.push("Voiture déverrouillée");
  const level = charge.battery_level;
  const plugged = typeof charge.charging_state === "string" && charge.charging_state !== "Disconnected";
  if (finite(level) && level < 20 && !plugged) alerts.push(`Batterie basse : ${Math.round(level)} %`);
  return alerts;
}
