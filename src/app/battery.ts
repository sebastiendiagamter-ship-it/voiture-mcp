// Battery readings for the app's « Batterie » card and the Monday recap.
// Tesla keeps no history of the battery, so the owner's own watcher reports
// a reading at most about once an hour while the car is awake (through
// /watcher, with the MCP bearer token). From them this module works out:
// - the battery's health: the range the car would show at 100 %, day by day;
// - the energy lost while parked: the percent that goes between two readings
//   where the car neither moved nor charged, per 24 hours, with and without
//   Sentry Mode;
// - the distance driven over a period, from the odometer.
// The app reads the result through /app/battery (session cookie + Face ID).

import type { Env } from "../env";

export const APP_BATTERY_PATH = "/app/battery";
const SAMPLES_KEY = "battery:samples";
export const MAX_SAMPLES = 4000;

/** [minutes since 1970, battery %, range km, odometer km, flags: 1 charging, 2 Sentry] */
export type Sample = [number, number, number, number, number];
export const CHARGING = 1;
export const SENTRY = 2;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const round1 = (value: number) => Math.round(value * 10) / 10;

/** A reading as the watcher reports it ({at, level, rangeKm, odometerKm, charging, sentry}), or null. */
export function validSample(value: unknown, now = Date.now()): Sample | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  const at = typeof r.at === "string" && r.at.length <= 40 ? Date.parse(r.at) : Number.NaN;
  if (!Number.isFinite(at) || at > now + 3_600_000 || at < now - 7 * 86_400_000) return null;
  if (!finite(r.level) || r.level < 0 || r.level > 100) return null;
  if (!finite(r.rangeKm) || r.rangeKm < 0 || r.rangeKm > 1500) return null;
  if (!finite(r.odometerKm) || r.odometerKm < 0 || r.odometerKm > 2_000_000) return null;
  const flags = (r.charging === true ? CHARGING : 0) | (r.sentry === true ? SENTRY : 0);
  return [Math.round(at / 60_000), Math.round(r.level), round1(r.rangeKm), round1(r.odometerKm), flags];
}

export async function readSamples(env: Env): Promise<Sample[]> {
  return ((await env.OAUTH_KV.get(SAMPLES_KEY, "json")) as Sample[] | null) ?? [];
}

/** Adds a reading once (a reading is known by its minute), oldest first. */
export async function logSample(env: Env, sample: Sample): Promise<void> {
  const samples = (await readSamples(env)).filter((old) => old[0] !== sample[0]);
  samples.push(sample);
  samples.sort((a, b) => a[0] - b[0]);
  await env.OAUTH_KV.put(SAMPLES_KEY, JSON.stringify(samples.slice(-MAX_SAMPLES)));
}

const PARIS_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
export const parisDay = (ms: number) => PARIS_DAY.format(new Date(ms));

/** The range at 100 %, one value a day (the median of the day's readings at
 * 40 % or more, where the estimate is steadiest): [["2026-12-09", 452.3], …]. */
export function healthByDay(samples: Sample[]): [string, number][] {
  const days = new Map<string, number[]>();
  for (const [at, level, range] of samples) {
    if (level < 40 || range <= 0) continue;
    const day = parisDay(at * 60_000);
    const list = days.get(day) ?? [];
    list.push((range / level) * 100);
    days.set(day, list);
  }
  return [...days.entries()].map(([day, values]) => {
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    const median =
      values.length % 2 ? (values[mid] as number) : ((values[mid - 1] as number) + (values[mid] as number)) / 2;
    return [day, round1(median)];
  });
}

export type Idle = { hours: number; lost: number; perDay: number | null; sentryHours: number; sentryLost: number };

/** The percent lost while parked between `from` and `to` (ms): every pair of
 * readings at least two hours apart where the car neither moved nor charged.
 * perDay is null under 12 hours of such time (too little to say). */
export function idleLoss(samples: Sample[], from: number, to: number): Idle {
  const idle: Idle = { hours: 0, lost: 0, perDay: null, sentryHours: 0, sentryLost: 0 };
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1] as Sample;
    const b = samples[i] as Sample;
    if (a[0] * 60_000 < from || b[0] * 60_000 > to) continue;
    const hours = (b[0] - a[0]) / 60;
    if (hours < 2 || hours > 96) continue;
    if (Math.abs(b[3] - a[3]) >= 0.5 || a[4] & CHARGING || b[4] & CHARGING) continue;
    const lost = a[1] - b[1];
    if (lost < 0) continue;
    idle.hours += hours;
    idle.lost += lost;
    if (a[4] & SENTRY) {
      idle.sentryHours += hours;
      idle.sentryLost += lost;
    }
  }
  idle.hours = round1(idle.hours);
  idle.sentryHours = round1(idle.sentryHours);
  if (idle.hours >= 12) idle.perDay = round1((idle.lost / idle.hours) * 24);
  return idle;
}

/** Kilometres driven between `from` and `to` (ms), from the odometer
 * readings; null without a reading on both sides. */
export function distance(samples: Sample[], from: number, to: number): number | null {
  let before: Sample | undefined;
  let last: Sample | undefined;
  for (const sample of samples) {
    const at = sample[0] * 60_000;
    if (at <= from) before = sample;
    if (at <= to) last = sample;
  }
  const first = before ?? samples.find((sample) => sample[0] * 60_000 > from);
  if (!first || !last || last[0] < first[0]) return null;
  return Math.max(0, Math.round(last[3] - first[3]));
}

/** POST /app/battery: {} → the card's figures. */
export async function handleAppBattery(env: Env, now = Date.now()): Promise<Response> {
  const samples = await readSamples(env);
  const day = 86_400_000;
  return Response.json({
    since: samples.length ? new Date((samples[0] as Sample)[0] * 60_000).toISOString() : null,
    readings: samples.length,
    health: healthByDay(samples),
    idle: { week: idleLoss(samples, now - 7 * day, now), month: idleLoss(samples, now - 30 * day, now) },
  });
}
