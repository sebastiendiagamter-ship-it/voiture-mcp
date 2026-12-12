// The driving log (Localisation › Carnet): the trips the car really drove,
// rebuilt from the positions seen with the odometer: the watcher's readings
// (every quarter of an hour while the car is awake) and /widget's. A trip is
// a run of readings where the odometer goes up; its start is the last place
// the car stood still, its end the first reading after which it stops. Times
// are those of the readings, so a quarter of an hour out at most; the road
// drawn on the map is OSRM's route through the positions seen.
//
// Kept in OAUTH_KV: the readings for 90 days ("carnet:track"), each trip's
// road for 90 days. The owner's own server; nothing else sees them.
//
// POST /app/carnet {} → {trips: [...]} (30 days, newest first);
// {"id": "<start minute>"} → {trip, path: [[lat, lng], ...]}.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { readHome } from "./home";
import { locate, USER_AGENT } from "./route";
import { kmBetween, townAt } from "./widget";

export const APP_CARNET_PATH = "/app/carnet";
const TRACK_KEY = "carnet:track";
const KEEP_MS = 90 * 86_400_000;
const MAX_POINTS = 8000;
const LIST_MS = 30 * 86_400_000;
/** Below this, the odometer did not move (rounding, a few metres). */
const MOVED_KM = 0.3;
/** Two readings further apart than this are not one drive. */
const GAP_MIN = 40;
const AVERAGE_KMH = 45;
const HOME_KM = 0.25;

/** [minute, lat, lng, odometer km, battery %] */
export type TrackPoint = [number, number, number, number, number];

export type Trip = {
  id: string;
  /** Departure and arrival, as epoch ms (estimates). */
  start: number;
  end: number;
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  km: number;
  /** Battery used, in points of %. */
  used: number;
  points: number;
};

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function validPoint(value: unknown): TrackPoint | null {
  if (!Array.isArray(value) || value.length !== 5 || !value.every(finite)) return null;
  const [min, lat, lng, odo, level] = value as number[];
  if (Math.abs(lat as number) > 90 || Math.abs(lng as number) > 180 || (odo as number) < 0) return null;
  return [Math.round(min as number), lat as number, lng as number, odo as number, level as number];
}

export async function readTrack(env: Env): Promise<TrackPoint[]> {
  return ((await env.OAUTH_KV.get(TRACK_KEY, "json")) as TrackPoint[] | null) ?? [];
}

/** Adds a reading (in time order; a second one the same minute is dropped). */
export async function addTrackPoint(env: Env, point: TrackPoint, now = Date.now()): Promise<void> {
  const track = await readTrack(env);
  if (track.some((kept) => kept[0] === point[0])) return;
  const since = Math.floor((now - KEEP_MS) / 60_000);
  const kept = [...track, point].filter((p) => p[0] >= since).sort((a, b) => a[0] - b[0]);
  await env.OAUTH_KV.put(TRACK_KEY, JSON.stringify(kept.slice(-MAX_POINTS)));
}

/** The trips in the readings, oldest first. */
export function tripsFrom(track: TrackPoint[]): Trip[] {
  const trips: Trip[] = [];
  let i = 0;
  while (i < track.length - 1) {
    const start = track[i] as TrackPoint;
    const next = track[i + 1] as TrackPoint;
    if (next[3] - start[3] < MOVED_KM) {
      i += 1;
      continue;
    }
    // Driving from start: follow while the odometer keeps going up and the
    // readings stay close together.
    let j = i + 1;
    while (j < track.length - 1) {
      const a = track[j] as TrackPoint;
      const b = track[j + 1] as TrackPoint;
      if (b[3] - a[3] < MOVED_KM || b[0] - a[0] > GAP_MIN) break;
      j += 1;
    }
    const end = track[j] as TrackPoint;
    const km = end[3] - start[3];
    // The car may have stood a long time before leaving: the departure is
    // the first moving reading less the time to drive that far.
    const first = track[i + 1] as TrackPoint;
    const toFirst = ((first[3] - start[3]) / AVERAGE_KMH) * 60;
    const leave = Math.max(start[0], Math.round(first[0] - toFirst));
    trips.push({
      id: String(start[0]),
      start: leave * 60_000,
      end: end[0] * 60_000,
      from: { lat: start[1], lng: start[2] },
      to: { lat: end[1], lng: end[2] },
      km: Math.round(km * 10) / 10,
      used: Math.round(start[4] - end[4]),
      points: j - i + 1,
    });
    i = j;
  }
  return trips;
}

async function placeName(
  env: Env,
  point: { lat: number; lng: number },
  homePoint: { lat: number; lng: number } | null,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<string | null> {
  if (homePoint && kmBetween(point, homePoint) <= HOME_KM) return "Maison";
  return townAt(env, point, fetcher, wait).catch(() => null);
}

/** The road through a trip's readings (OSRM), else straight lines between them. */
async function roadOf(env: Env, trip: Trip, track: TrackPoint[], fetcher: typeof fetch): Promise<[number, number][]> {
  const key = `carnet:path:${trip.id}:${trip.points}`;
  const kept = (await env.OAUTH_KV.get(key, "json")) as [number, number][] | null;
  if (kept) return kept;
  const from = Number(trip.id);
  const first = track.findIndex((p) => p[0] === from);
  const seen = track.slice(first, first + trip.points);
  // OSRM's demo server takes a limited number of waypoints: keep 25 at most.
  const step = Math.max(1, Math.ceil(seen.length / 25));
  const via = seen.filter((_, k) => k % step === 0 || k === seen.length - 1);
  const straight = via.map((p) => [p[1], p[2]] as [number, number]);
  let path = straight;
  try {
    const coords = via.map((p) => `${p[2].toFixed(5)},${p[1].toFixed(5)}`).join(";");
    const response = await fetcher(
      `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson`,
      { headers: { "User-Agent": USER_AGENT } },
    );
    if (response.ok) {
      const answer = (await response.json()) as { routes?: { geometry?: { coordinates?: [number, number][] } }[] };
      const line = answer.routes?.[0]?.geometry?.coordinates;
      if (line && line.length > 1)
        path = line.map(([lng, lat]) => [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5]);
    }
  } catch {
    // The straight lines will do.
  }
  if (path !== straight) await env.OAUTH_KV.put(key, JSON.stringify(path), { expirationTtl: KEEP_MS / 1000 });
  return path;
}

export async function handleAppCarnet(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now(),
): Promise<Response> {
  const raw = await readBoundedBody(request, 512);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { id?: unknown } = {};
  try {
    if (raw.byteLength) body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  const track = await readTrack(env);
  const trips = tripsFrom(track).filter((trip) => trip.end >= now - LIST_MS);
  const home = (await readHome(env)).address;
  const homePoint = home ? await locate(env, home, fetcher, () => wait(1100)).catch(() => null) : null;
  if (typeof body.id === "string") {
    const trip = trips.find((t) => t.id === body.id);
    if (!trip) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ trip, path: await roadOf(env, trip, track, fetcher) });
  }
  const newest = trips.reverse().slice(0, 60);
  // Place names (kept 90 days each): the twenty newest trips, one lookup a second.
  const named = [];
  for (const [k, trip] of newest.entries()) {
    const names =
      k < 20
        ? {
            fromName: await placeName(env, trip.from, homePoint, fetcher, wait),
            toName: await placeName(env, trip.to, homePoint, fetcher, wait),
          }
        : { fromName: null, toName: null };
    named.push({ ...trip, ...names });
  }
  return Response.json({ trips: named });
}
