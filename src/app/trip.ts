// What the watcher (kit-veille) needs to help with the day's trips, answered
// through /watcher; the watcher decides what to send and when:
// - the next appointment with an address in the next three hours, the drive
//   to it from where the car was last seen (with the traffic when the owner's
//   agenda script can tell, else without), and whether the car is already
//   there: for the « leave now » note and for sending the next address to the
//   car's GPS;
// - today's round: the appointments left, the kilometres (home, each one,
//   home) and when to leave for the first one: for the morning note.
// Work and personal appointments (from the published personal calendar) are
// kept apart: the owner turns each help on for one, the other or both.
// Read only: nothing here wakes or commands the car.

import type { Env } from "../env";
import { type AgendaEvent, fetchAgenda } from "./agenda";
import { readHome } from "./home";
import { freeLegs, locate, readPoint, trafficLegs } from "./route";
import { drivePlan, kmBetween, parisDay, readPosition } from "./widget";

const AHEAD_MS = 3 * 3_600_000;
const HERE_KM = 0.3;
const LEAVE_TTL = 10 * 60;

export type NextTrip = {
  title: string;
  place: string;
  start: string;
  /** Driving minutes from the car (or home); null when no route was found. */
  minutes: number | null;
  traffic: boolean;
  /** The car (last seen) is already at the appointment's address. */
  here: boolean;
  /** From the personal calendar. */
  personal: boolean;
};
export type Round = {
  count: number;
  km: number | null;
  first: { title: string; place: string; start: string };
  /** Driving minutes from home to the first appointment. */
  minutes: number | null;
};

/** The timed appointments with an address, in time order (the agenda the
 * caller already has, or the script's). */
async function events(env: Env, fetcher: typeof fetch, known?: AgendaEvent[]): Promise<AgendaEvent[]> {
  const list = known ?? ((await (await fetchAgenda(env, fetcher)).json()) as { events?: AgendaEvent[] }).events ?? [];
  return list
    .filter((event) => !event.allDay && event.place && Number.isFinite(Date.parse(event.start)))
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

async function hashKey(prefix: string, text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return `${prefix}${[...digest.slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function nextTrip(
  env: Env,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
  now = Date.now(),
  known?: AgendaEvent[],
  kinds: { pro: boolean; perso: boolean } = { pro: true, perso: true },
): Promise<NextTrip | null> {
  const next = (await events(env, fetcher, known)).find((event) => {
    const start = Date.parse(event.start);
    return start > now && start - now <= AHEAD_MS && (event.personal ? kinds.perso : kinds.pro);
  });
  if (!next) return null;
  const [kept, home] = await Promise.all([readPosition(env), readHome(env)]);
  const origin = kept ? { lat: Math.round(kept.lat * 1000) / 1000, lng: Math.round(kept.lng * 1000) / 1000 } : null;
  const from = origin ?? (home.address ? { address: home.address } : null);
  const personal = next.personal === true;
  if (!from)
    return {
      title: next.title,
      place: next.place,
      start: next.start,
      minutes: null,
      traffic: false,
      here: false,
      personal,
    };
  const key = await hashKey("trip:v1:", JSON.stringify([next.start, next.place, from]));
  const cached = (await env.OAUTH_KV.get(key, "json")) as NextTrip | null;
  if (cached) return cached;
  const target = readPoint({ address: next.place });
  const asked = [readPoint(from), target];
  const traffic = await trafficLegs(
    env,
    [from, { address: next.place, start: next.start, end: next.end }],
    asked,
    new Date(now).toISOString(),
    fetcher,
  ).catch(() => null);
  const leg = traffic?.[0] ?? (await freeLegs(env, asked, fetcher, wait).catch(() => null))?.legs[0] ?? null;
  let here = false;
  if (origin) {
    const point = await locate(env, next.place, fetcher, () => wait(1100)).catch(() => null);
    here = point !== null && kmBetween(origin, point) <= HERE_KM;
  }
  const trip: NextTrip = {
    title: next.title,
    place: next.place,
    start: next.start,
    minutes: leg ? leg.minutes : null,
    traffic: Boolean(traffic?.[0]?.traffic),
    here,
    personal,
  };
  await env.OAUTH_KV.put(key, JSON.stringify(trip), { expirationTtl: LEAVE_TTL });
  return trip;
}

export async function todayRound(
  env: Env,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
  now = Date.now(),
  known?: AgendaEvent[],
  personal = false,
): Promise<Round | null> {
  const today = parisDay(now);
  const left = (await events(env, fetcher, known)).filter(
    (event) =>
      Date.parse(event.start) > now &&
      parisDay(Date.parse(event.start)) === today &&
      (event.personal === true) === personal,
  );
  const [first] = left;
  if (!first) return null;
  const plan = await drivePlan(env, left.slice(0, 8), fetcher, wait);
  return {
    count: left.length,
    km: plan.km < 0 ? null : plan.km,
    first: { title: first.title, place: first.place, start: first.start },
    minutes: plan.minutes[0] ?? null,
  };
}
