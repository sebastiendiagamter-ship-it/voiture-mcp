// What the Scriptable widget shows besides the battery, worked out on the
// server from what it already keeps:
// - the day: the appointments still to come today (or tomorrow's, once
//   today's are over), the kilometres from home through them and back, and
//   the battery left on the way back, from the range per percent;
// - the month: what charging cost since the 1st (home at the owner's prices,
//   Superchargers at his average price), the kilometres driven, and what the
//   same kilometres would have cost in petrol;
// - the alerts: tyre pressure, a software update, an opening left open, a
//   low battery.
// Never wakes the car: it reads the data /widget already got.

import type { Env } from "../env";
import { type AgendaEvent, fetchAgenda } from "./agenda";
import { distance, readSamples } from "./battery";
import { chargeTotals, readFastPrice, readFuel, readSessions, readTariff } from "./charges";
import { readHome } from "./home";
import { freeLegs, readPoint } from "./route";

export type WidgetDay = {
  label: string;
  count: number;
  stops: { time: string; place: string }[];
  km: number | null;
  returnLevel: number | null;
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
const HOUR = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });
const MONTH = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", month: "long" });
const OFFSET = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", timeZoneName: "shortOffset" });
const parisDay = (ms: number) => PARIS.format(new Date(ms));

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

export async function widgetDay(
  env: Env,
  car: { level: number | null; rangeKm: number | null },
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
  now = Date.now(),
): Promise<WidgetDay | null> {
  const agenda = (await (await fetchAgenda(env, fetcher)).json()) as { events?: AgendaEvent[] };
  const { label, events } = dayEvents(agenda.events ?? [], now);
  if (!events.length) return { label, count: 0, stops: [], km: 0, returnLevel: car.level };
  const chosen = events.slice(0, 8);
  const home = (await readHome(env)).address;
  const places = [...(home ? [home] : []), ...chosen.map((event) => event.place), ...(home ? [home] : [])];
  // The same plan is worked out once every six hours at most.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(places.join("|"))));
  const key = `widget:day:${[...digest.slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  let km = (await env.OAUTH_KV.get(key, "json")) as number | null;
  if (km === null) {
    const { legs } = await freeLegs(
      env,
      places.map((address) => readPoint({ address })),
      fetcher,
      wait,
    );
    const found = legs.filter((leg) => leg !== null);
    km = found.length ? Math.round(found.reduce((total, leg) => total + (leg?.km ?? 0), 0)) : -1;
    await env.OAUTH_KV.put(key, JSON.stringify(km), { expirationTtl: 6 * 3600 });
  }
  const driven = km < 0 ? null : km;
  const perPercent = finite(car.level) && finite(car.rangeKm) && car.level > 0 ? car.rangeKm / car.level : null;
  return {
    label,
    count: events.length,
    stops: chosen.slice(0, 4).map((event) => ({ time: HOUR.format(new Date(event.start)), place: town(event.place) })),
    km: driven,
    returnLevel:
      driven !== null && perPercent && finite(car.level) ? Math.round(car.level - driven / perPercent) : null,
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
