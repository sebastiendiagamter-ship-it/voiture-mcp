// /app/superchargeurs: the Tesla Supercharger that adds the least detour
// between two points of a trip, for the route card when the battery would
// not last the day. The stations come from OpenStreetMap (Overpass API, kept
// 30 days for each 5 km square), the place id for the car's GPS from the
// owner's agenda script (Google Maps). Read only: nothing is sent to the car.
//
// POST {from: {lat, lng} | {address}, to: {address} | {lat, lng}}
// → {site: {name, lat, lng, detourKm, placeId}} or {site: null}.
//
// With {level, kmPerPercent} (battery when leaving `from`, km per percent):
// every Supercharger needed along the road from `from` to `to`, in order,
// each as far as the battery allows (arriving with 10 % or more), charging to
// 80 % at most → {sites: [{…, alongKm}], complete}. complete is false when no
// station is in reach somewhere on the way.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { geocode } from "./agenda";
import { OVERPASS as OVERPASS_SERVERS } from "./borne";
import { locate, readPoint, USER_AGENT } from "./route";
import { kmBetween } from "./widget";

export const APP_SUPERCHARGERS_PATH = "/app/superchargeurs";
const OVERPASS = "https://overpass-api.de/api/interpreter";
const SITES_TTL = 30 * 86_400;
const MAX_RADIUS_M = 40_000;

type Coords = { lat: number; lng: number };
export type Site = { name: string; lat: number; lng: number };

/** The Superchargers around a point, from OpenStreetMap. */
export async function sitesAround(env: Env, center: Coords, radiusM: number, fetcher: typeof fetch): Promise<Site[]> {
  const lat = Math.round(center.lat * 20) / 20;
  const lng = Math.round(center.lng * 20) / 20;
  const radius = Math.min(MAX_RADIUS_M, Math.ceil(radiusM / 5_000) * 5_000);
  const key = `sc:v1:${lat},${lng},${radius}`;
  const kept = (await env.OAUTH_KV.get(key, "json")) as Site[] | null;
  if (kept) return kept;
  const around = `(around:${radius},${lat},${lng})`;
  const query = `[out:json][timeout:20];(nwr["amenity"="charging_station"]["name"~"Supercharger",i]${around};nwr["amenity"="charging_station"]["brand"~"Tesla Supercharger",i]${around};);out center 40;`;
  const response = await fetcher(OVERPASS, {
    method: "POST",
    headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ data: query }).toString(),
  });
  if (!response.ok) throw new Error(`overpass ${response.status}`);
  const answer = (await response.json()) as {
    elements?: { lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }[];
  };
  const sites: Site[] = [];
  for (const element of answer.elements ?? []) {
    const at = element.center ?? (element.lat !== undefined ? { lat: element.lat, lon: element.lon ?? 0 } : null);
    if (!at || !Number.isFinite(at.lat) || !Number.isFinite(at.lon)) continue;
    const tags = element.tags ?? {};
    const name = (tags.name || tags["name:fr"] || "Superchargeur Tesla").slice(0, 80);
    if (sites.some((site) => kmBetween(site, { lat: at.lat, lng: at.lon }) < 0.2)) continue;
    sites.push({ name, lat: at.lat, lng: at.lon });
  }
  await env.OAUTH_KV.put(key, JSON.stringify(sites), { expirationTtl: SITES_TTL });
  return sites;
}

async function coords(
  env: Env,
  value: unknown,
  fetcher: typeof fetch,
  wait: () => Promise<void>,
): Promise<Coords | null> {
  const point = readPoint(value);
  if (!point) return null;
  return "address" in point ? locate(env, point.address, fetcher, wait).catch(() => null) : point;
}

export async function handleAppSuperchargers(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Response> {
  const raw = await readBoundedBody(request, 2_048);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { from?: unknown; to?: unknown; level?: unknown; kmPerPercent?: unknown; endLevel?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  // One Nominatim lookup a second, as its usage policy asks.
  const from = await coords(env, body.from, fetcher, () => wait(1100));
  const to = await coords(env, body.to, fetcher, () => wait(1100));
  if (!from || !to) return Response.json({ error: "not_found" }, { status: 404 });
  if (typeof body.level === "number" && typeof body.kmPerPercent === "number")
    return planSites(env, from, to, body as PlanAsk, fetcher);
  const span = kmBetween(from, to);
  const middle = { lat: (from.lat + to.lat) / 2, lng: (from.lng + to.lng) / 2 };
  let sites: Site[];
  try {
    sites = await sitesAround(env, middle, (span / 2 + 15) * 1000, fetcher);
  } catch {
    return Response.json({ error: "unavailable" }, { status: 502 });
  }
  // As the crow flies: the extra distance through the station.
  const best = sites
    .map((site) => ({ ...site, detourKm: kmBetween(from, site) + kmBetween(site, to) - span }))
    .sort((a, b) => a.detourKm - b.detourKm)[0];
  if (!best) return Response.json({ site: null });
  const placeId = await geocode(env, `${best.lat.toFixed(6)},${best.lng.toFixed(6)}`, fetcher).catch(() => "");
  return Response.json({
    site: {
      name: best.name,
      lat: best.lat,
      lng: best.lng,
      detourKm: Math.max(0, Math.round(best.detourKm * 1.3)),
      placeId,
    },
  });
}

// ---------------------------------------------------------------------------
// Charging plan along a leg

type PlanAsk = { level: number; kmPerPercent: number; endLevel?: unknown };
/** Arriving at a Supercharger with at least this much battery (%). */
const ARRIVE_MIN = 10;
/** Charging past this is slow: the plan stops at 80 % and charges again later. */
const CHARGE_MAX = 80;
const CORRIDOR_M = 5_000;
const MAX_SITES = 6;

type Road = { points: Coords[]; along: number[]; km: number };

/** The road between two points (OSRM, simplified), with the distance driven
 * at each of its points, scaled to the road length. */
async function roadBetween(from: Coords, to: Coords, fetcher: typeof fetch): Promise<Road | null> {
  const path = `${from.lng.toFixed(5)},${from.lat.toFixed(5)};${to.lng.toFixed(5)},${to.lat.toFixed(5)}`;
  const response = await fetcher(
    `https://router.project-osrm.org/route/v1/driving/${path}?overview=simplified&geometries=geojson`,
    { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(12_000) },
  ).catch(() => null);
  if (!response?.ok) return null;
  const answer = (await response.json().catch(() => null)) as {
    routes?: { distance?: number; geometry?: { coordinates?: [number, number][] } }[];
  } | null;
  const road = answer?.routes?.[0];
  const coords = road?.geometry?.coordinates;
  if (!road || !Array.isArray(coords) || coords.length < 2 || typeof road.distance !== "number") return null;
  const points = coords.map(([lng, lat]) => ({ lat, lng }));
  const along = [0];
  let driven = 0;
  points.forEach((point, i) => {
    const prev = points[i - 1];
    if (!prev) return;
    driven += kmBetween(prev, point);
    along.push(driven);
  });
  const scale = driven > 0 ? road.distance / 1000 / driven : 1;
  return { points, along: along.map((km) => km * scale), km: road.distance / 1000 };
}

/** Where a station is along the road: km driven to its nearest point, and how
 * far off the road it is (km, as the crow flies). */
export function placeOnRoad(road: Road, site: Coords): { alongKm: number; offKm: number } {
  let best = { alongKm: 0, offKm: Number.POSITIVE_INFINITY };
  const rad = Math.PI / 180;
  for (let i = 1; i < road.points.length; i++) {
    const a = road.points[i - 1] as Coords;
    const b = road.points[i] as Coords;
    const startKm = road.along[i - 1] ?? 0;
    const endKm = road.along[i] ?? startKm;
    // A flat local projection is close enough over one segment.
    const kx = 111.32 * Math.cos(a.lat * rad);
    const bx = (b.lng - a.lng) * kx;
    const by = (b.lat - a.lat) * 110.57;
    const px = (site.lng - a.lng) * kx;
    const py = (site.lat - a.lat) * 110.57;
    const len2 = bx * bx + by * by;
    const t = len2 > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
    const off = Math.hypot(px - t * bx, py - t * by);
    if (off < best.offKm) best = { alongKm: startKm + t * (endKm - startKm), offKm: off };
  }
  return best;
}

/** The Superchargers within 5 km of the road (OpenStreetMap, one query for the
 * whole road, kept 30 days). */
async function sitesAlong(env: Env, road: Road, fetcher: typeof fetch): Promise<Site[]> {
  // A point every 8 km or so is enough for a 5 km wide corridor.
  const line: Coords[] = [];
  for (const point of road.points) {
    const last = line[line.length - 1];
    if (!last || kmBetween(last, point) >= 8) line.push(point);
  }
  const end = road.points[road.points.length - 1];
  if (end && line[line.length - 1] !== end) line.push(end);
  const flat = line.map((p) => `${p.lat.toFixed(3)},${p.lng.toFixed(3)}`).join(",");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(flat)));
  const key = `sc:road:v1:${[...digest.slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const kept = (await env.OAUTH_KV.get(key, "json")) as Site[] | null;
  if (kept) return kept;
  const around = `(around:${CORRIDOR_M},${flat})`;
  const query = `[out:json][timeout:25];(nwr["amenity"="charging_station"]["name"~"Supercharger",i]${around};nwr["amenity"="charging_station"]["brand"~"Tesla",i]${around};);out center 200;`;
  const ask = async (server: string) => {
    const response = await fetcher(server, {
      method: "POST",
      headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ data: query }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(String(response.status));
    const answer = (await response.json()) as {
      elements?: { lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }[];
    };
    if (!answer.elements) throw new Error("no elements");
    return answer.elements;
  };
  const elements = await Promise.any(OVERPASS_SERVERS.map(ask));
  const sites: Site[] = [];
  for (const element of elements) {
    const at = element.center ?? (element.lat !== undefined ? { lat: element.lat, lon: element.lon ?? 0 } : null);
    if (!at || !Number.isFinite(at.lat) || !Number.isFinite(at.lon)) continue;
    const tags = element.tags ?? {};
    if (/destination/i.test(tags.name ?? "")) continue;
    const name = (tags.name || tags["name:fr"] || "Superchargeur Tesla").slice(0, 80);
    if (sites.some((site) => kmBetween(site, { lat: at.lat, lng: at.lon }) < 0.3)) continue;
    sites.push({ name, lat: at.lat, lng: at.lon });
  }
  await env.OAUTH_KV.put(key, JSON.stringify(sites), { expirationTtl: SITES_TTL });
  return sites;
}

/** The stations to stop at, in order: each time the farthest one reached with
 * 10 % left, until the rest of the leg fits in one charge to 80 %. */
export function chooseStops(
  road: { km: number },
  sites: (Site & { alongKm: number; offKm: number })[],
  level: number,
  kmPerPercent: number,
  endLevel: number,
): { stops: (Site & { alongKm: number; offKm: number })[]; complete: boolean } {
  const stops: (Site & { alongKm: number; offKm: number })[] = [];
  let at = 0;
  let battery = level;
  while (stops.length < MAX_SITES) {
    if ((road.km - at) / kmPerPercent <= battery - endLevel) return { stops, complete: true };
    const reach = (battery - ARRIVE_MIN) * kmPerPercent;
    const choice = sites
      .filter((site) => site.alongKm > at + 20 && site.alongKm - at + site.offKm * 1.3 <= reach)
      // The farthest, a station right on the road first (3 km of road for each km off it).
      .sort((a, b) => b.alongKm - b.offKm * 3 - (a.alongKm - a.offKm * 3))[0];
    if (!choice) return { stops, complete: false };
    stops.push(choice);
    at = choice.alongKm;
    battery = CHARGE_MAX;
  }
  return { stops, complete: false };
}

async function planSites(env: Env, from: Coords, to: Coords, ask: PlanAsk, fetcher: typeof fetch): Promise<Response> {
  const level = Math.max(0, Math.min(100, ask.level));
  const kmPerPercent = Math.max(0.5, Math.min(10, ask.kmPerPercent));
  const endLevel =
    typeof ask.endLevel === "number" && Number.isFinite(ask.endLevel) ? Math.max(0, Math.min(50, ask.endLevel)) : 15;
  const road = await roadBetween(from, to, fetcher);
  if (!road) return Response.json({ error: "unavailable" }, { status: 502 });
  let sites: Site[];
  try {
    sites = await sitesAlong(env, road, fetcher);
  } catch {
    return Response.json({ error: "unavailable" }, { status: 502 });
  }
  const placed = sites.map((site) => ({ ...site, ...placeOnRoad(road, site) })).filter((site) => site.offKm <= 6);
  const { stops, complete } = chooseStops(road, placed, level, kmPerPercent, endLevel);
  const ids = await Promise.all(
    stops.map((site) => geocode(env, `${site.lat.toFixed(6)},${site.lng.toFixed(6)}`, fetcher).catch(() => "")),
  );
  return Response.json({
    sites: stops.map((site, i) => ({
      name: site.name,
      lat: site.lat,
      lng: site.lng,
      alongKm: Math.round(site.alongKm),
      detourKm: Math.round(site.offKm * 2 * 1.3),
      placeId: ids[i],
    })),
    complete,
    km: Math.round(road.km),
  });
}
