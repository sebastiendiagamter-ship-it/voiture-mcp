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
import { KNOWN_SUPERCHARGERS } from "./superchargeurs-liste";
import { kmBetween } from "./widget";

export const APP_SUPERCHARGERS_PATH = "/app/superchargeurs";
const OVERPASS = "https://overpass-api.de/api/interpreter";
const SITES_TTL = 30 * 86_400;
const MAX_RADIUS_M = 40_000;

type Coords = { lat: number; lng: number };
export type Site = { name: string; lat: number; lng: number; address?: string };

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
  // Work that may go on after the answer (the Worker's ctx.waitUntil).
  later: (work: Promise<unknown>) => void = (work) => void work.catch(() => {}),
  // The stations always known (the list shipped with the app).
  known: Site[] = KNOWN_SUPERCHARGERS,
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
    return planSites(env, from, to, body as PlanAsk, fetcher, () => wait(1100), later, known);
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
/** Arriving at a Supercharger with at least this much battery (%), plus a
 * small margin for the estimate. */
const ARRIVE_MIN = 10;
const MARGIN = 2;
/** Minutes lost at each stop besides charging: leaving the road, parking, plugging in. */
const STOP_MINUTES = 5;
/** Minutes per percent at a Supercharger, by band of 10 % (Model Y, estimate):
 * fast at low charge, slow past 80 %. */
// About 27 min from 10 to 80 % on a V3 Supercharger, as Tesla announces for a Model Y.
export const CHARGE_CURVE = [0.25, 0.25, 0.28, 0.28, 0.36, 0.36, 0.5, 0.65, 1.0, 1.8];
export function chargeMinutes(from: number, to: number): number {
  let minutes = 0;
  for (let p = Math.max(0, Math.floor(from)); p < Math.min(100, Math.ceil(to)); p++)
    minutes += CHARGE_CURVE[Math.min(9, Math.floor(p / 10))] ?? 1;
  return minutes;
}

type Road = { points: Coords[]; along: number[]; km: number; minutes?: number; approx?: boolean };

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
    routes?: { distance?: number; duration?: number; geometry?: { coordinates?: [number, number][] } }[];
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
  return {
    points,
    along: along.map((km) => km * scale),
    km: road.distance / 1000,
    ...(typeof road.duration === "number" && { minutes: road.duration / 60 }),
  };
}

/** The point of the road after `km` driven. */
function pointAt(road: Road, km: number): Coords {
  const last = road.points.length - 1;
  for (let i = 1; i <= last; i++) {
    const end = road.along[i] ?? 0;
    if (end >= km || i === last) {
      const start = road.along[i - 1] ?? 0;
      const t = end > start ? Math.max(0, Math.min(1, (km - start) / (end - start))) : 0;
      const a = road.points[i - 1] as Coords;
      const b = road.points[i] as Coords;
      return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
    }
  }
  return road.points[0] as Coords;
}

/** The extra km to go through a station instead of staying on the road: from
 * 40 km before to 40 km after it, through the station (a station on a
 * parallel motorway costs little). */
export function detourKm(road: Road, site: Coords, alongKm: number): number {
  const a = pointAt(road, Math.max(0, alongKm - 40));
  const b = pointAt(road, Math.min(road.km, alongKm + 40));
  const extra = kmBetween(a, site) + kmBetween(site, b) - kmBetween(a, b);
  return Math.max(0, extra * 1.25);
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

/** A straight road when the router does not answer: a point every 5 km,
 * 25 % longer than as the crow flies. */
export function straightRoad(from: Coords, to: Coords): Road {
  const crow = kmBetween(from, to);
  const steps = Math.max(1, Math.ceil(crow / 5));
  const points: Coords[] = [];
  for (let k = 0; k <= steps; k++)
    points.push({
      lat: from.lat + ((to.lat - from.lat) * k) / steps,
      lng: from.lng + ((to.lng - from.lng) * k) / steps,
    });
  return { points, along: points.map((_p, k) => (crow * 1.25 * k) / steps), km: crow * 1.25, approx: true };
}

/** A Supercharger, not a Tesla charger at a hotel or a car park. */
export function isSupercharger(tags: Record<string, string>): boolean {
  const said = `${tags.name ?? ""} ${tags.brand ?? ""} ${tags.network ?? ""} ${tags.operator ?? ""}`;
  if (/destination/i.test(said)) return false;
  if (/supercharg/i.test(said)) return true;
  if (Object.keys(tags).some((key) => key.startsWith("socket:tesla_supercharger"))) return true;
  // Wikidata's « Tesla Supercharger » brand, often the only sure tag.
  if (tags["brand:wikidata"] === "Q17089620") return true;
  // Tesla's own station with several stalls.
  return /tesla/i.test(said) && Number(tags.capacity) >= 4;
}

const ALL_SITES_KEY = "sc:fr:v5";
const ALL_SITES_FRESH_MS = 30 * 86_400_000;

/** The address of a station from its OpenStreetMap tags; "" when none. */
export function addressOf(tags: Record<string, string>): string {
  if (tags["addr:full"]) return tags["addr:full"].slice(0, 140);
  const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
  const town = [tags["addr:postcode"], tags["addr:city"]].filter(Boolean).join(" ");
  return [street, town].filter(Boolean).join(", ").slice(0, 140);
}

type KeptSites = { at: number; sites: Site[] };
const DOWN_KEY = "sc:fr:down:v5";

/** The list of stations kept, and whether it is less than a month old. */
async function keptSuperchargers(env: Env, now: number): Promise<{ sites: Site[]; fresh: boolean } | null> {
  const kept = (await env.OAUTH_KV.get(ALL_SITES_KEY, "json").catch(() => null)) as KeptSites | null;
  if (!kept?.sites?.length) return null;
  return { sites: kept.sites, fresh: now - kept.at < ALL_SITES_FRESH_MS };
}

type Element = { lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> };
const CSV_TAGS = [
  "name",
  "name:fr",
  "brand",
  "operator",
  "network",
  "brand:wikidata",
  "capacity",
  "addr:full",
  "addr:housenumber",
  "addr:street",
  "addr:postcode",
  "addr:city",
];

/** Overpass's JSON answer; a cut answer (timeout, memory) throws, so that a
 * partial list is never kept for a month. */
function elementsOfJson(text: string): Element[] {
  const answer = JSON.parse(text) as { remark?: string; elements?: Element[] };
  if (answer.remark && /error|timed out|out of memory/i.test(answer.remark)) throw new Error(answer.remark);
  return answer.elements ?? [];
}

/** Overpass's table: a header line, then one station a line, tab-separated. */
export function elementsOfCsv(text: string): Element[] {
  if (/runtime error|timed out|out of memory/i.test(text.slice(-2000))) throw new Error("overpass cut");
  const lines = text.split("\n").filter((line) => line.trim());
  const header = (lines.shift() ?? "").split("\t");
  const elements: Element[] = [];
  for (const line of lines) {
    const cells = line.split("\t");
    const tags: Record<string, string> = {};
    let lat = Number.NaN;
    let lon = Number.NaN;
    header.forEach((name, index) => {
      const value = (cells[index] ?? "").trim();
      if (name === "@lat") lat = Number(value);
      else if (name === "@lon") lon = Number(value);
      else if (value) tags[name] = value;
    });
    if (Number.isFinite(lat) && Number.isFinite(lon)) elements.push({ lat, lon, tags });
  }
  return elements;
}

/** Every Tesla Supercharger in France and around, asked again to OpenStreetMap
 * (Overpass) and kept; null when Overpass turns the Worker away (then not
 * asked again for an hour). */
async function refreshSuperchargers(env: Env, fetcher: typeof fetch, now: number): Promise<Site[] | null> {
  if (await env.OAUTH_KV.get(DOWN_KEY).catch(() => null)) return null;
  // Tagged in many ways in France: brand « Tesla Supercharger », name
  // « Superchargeur Tesla … », operator Tesla. Asked as a small table (CSV):
  // a few hundred kB, quick to read, where JSON with every tag weighs MB.
  const query = `[out:csv(::lat,::lon,${CSV_TAGS.map((tag) => `"${tag}"`).join(",")};true;"\t")][timeout:90][bbox:41.2,-5.6,51.3,9.9];(nwr["amenity"="charging_station"]["brand"~"Tesla|Supercharg",i];nwr["amenity"="charging_station"]["operator"~"Tesla",i];nwr["amenity"="charging_station"]["network"~"Tesla|Supercharg",i];nwr["amenity"="charging_station"]["name"~"Supercharg",i];nwr["amenity"="charging_station"]["brand:wikidata"="Q17089620"];);out center;`;
  const ask = async (server: string) => {
    const response = await fetcher(server, {
      method: "POST",
      headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ data: query }).toString(),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(String(response.status));
    const text = await response.text();
    const elements = text.trimStart().startsWith("{") ? elementsOfJson(text) : elementsOfCsv(text);
    if (!elements.length) throw new Error("no elements");
    return elements;
  };
  let elements: Awaited<ReturnType<typeof ask>>;
  try {
    elements = await Promise.any(OVERPASS_SERVERS.map(ask));
  } catch {
    await env.OAUTH_KV.put(DOWN_KEY, "1", { expirationTtl: 3600 }).catch(() => {});
    return null;
  }
  const sites: Site[] = [];
  for (const element of elements) {
    const at = element.center ?? (element.lat !== undefined ? { lat: element.lat, lon: element.lon ?? 0 } : null);
    if (!at || !Number.isFinite(at.lat) || !Number.isFinite(at.lon)) continue;
    const tags = element.tags ?? {};
    if (!isSupercharger(tags)) continue;
    const name = (tags.name || tags["name:fr"] || "Superchargeur Tesla").slice(0, 80);
    if (sites.some((site) => kmBetween(site, { lat: at.lat, lng: at.lon }) < 0.3)) continue;
    const address = addressOf(tags);
    sites.push({ name, lat: at.lat, lng: at.lon, ...(address && { address }) });
  }
  // Far fewer than the few hundred stations around France: a broken answer.
  if (sites.length < 150) return null;
  await env.OAUTH_KV.put(ALL_SITES_KEY, JSON.stringify({ at: now, sites }), { expirationTtl: 180 * 86_400 }).catch(
    () => {},
  );
  return sites;
}

/** Every Tesla Supercharger in France and around (OpenStreetMap), asked at
 * most once a month: a fresh list is kept, the old one used if Overpass fails. */
export async function allSuperchargers(env: Env, fetcher: typeof fetch, now = Date.now()): Promise<Site[]> {
  const kept = await keptSuperchargers(env, now);
  if (kept?.fresh) return kept.sites;
  const sites = await refreshSuperchargers(env, fetcher, now);
  if (sites) return sites;
  if (kept) return kept.sites;
  throw new Error("overpass unavailable");
}

type Placed = Site & { alongKm: number; offKm: number; detourKm: number };

/** The fastest way to the end of the leg: which stations to stop at and how
 * much to charge at each, so that driving, detours, stops and charging take
 * the least time in all (like Tesla's trip planner: short stops at a low
 * charge, where charging is fastest). Every arrival keeps 10 % (+2), the end
 * the level asked. A shortest path over (station, battery on arriving). */
export function optimizeStops(
  road: { km: number; minutes?: number; points?: Coords[] },
  sites: Placed[],
  level: number,
  kmPerPercent: number,
  endLevel: number,
): { stops: (Placed & { arrive: number; chargeTo: number; minutes: number })[]; complete: boolean; minutes: number } {
  const perKm = road.minutes && road.km > 0 ? road.minutes / road.km : 0.6;
  // Start, the stations in road order, the end.
  const startAt = road.points?.[0];
  const endAt = road.points?.[road.points.length - 1];
  const nodes: { along: number; detour: number; site: Placed | null; at: Coords | null }[] = [
    { along: 0, detour: 0, site: null, at: startAt ?? null },
    ...[...sites]
      .filter((site) => site.alongKm > 5 && site.alongKm < road.km - 5)
      .sort((a, b) => a.alongKm - b.alongKm)
      .map((site) => ({ along: site.alongKm, detour: site.detourKm, site, at: road.points ? site : null })),
    { along: road.km, detour: 0, site: null, at: endAt ?? null },
  ];
  const end = nodes.length - 1;
  const best: number[][] = nodes.map(() => new Array(101).fill(Number.POSITIVE_INFINITY));
  const from: ({ node: number; soc: number; chargeTo: number; minutes: number } | null)[][] = nodes.map(() =>
    new Array(101).fill(null),
  );
  const start = Math.max(0, Math.min(100, Math.round(level)));
  (best[0] as number[])[start] = 0;
  for (let i = 0; i < end; i++) {
    const row = best[i] as number[];
    const here = nodes[i] as (typeof nodes)[number];
    for (let soc = 0; soc <= 100; soc++) {
      const time = row[soc] as number;
      if (!Number.isFinite(time)) continue;
      for (let j = i + 1; j <= end; j++) {
        const there = nodes[j] as (typeof nodes)[number];
        // Half of each station's detour on either side of it.
        // Along the road with half of each detour, or straight across when a
        // station sits on a shorter road (Bourg-Achard to Étoutteville by the
        // Brotonne bridge rather than back by Rouen): 30 % over the crow's line.
        const byRoad = there.along - here.along + here.detour / 2 + there.detour / 2;
        const across = here.at && there.at ? kmBetween(here.at, there.at) * 1.3 : Number.POSITIVE_INFINITY;
        const km = Math.min(byRoad, Math.max(across, there.along - here.along - 40));
        const need = km / kmPerPercent;
        const keep = j === end ? endLevel : ARRIVE_MIN + MARGIN;
        if ((there.along - here.along) / kmPerPercent > 100) break; // the rest is out of reach
        if (need + keep > 100) continue;
        const wanted = Math.ceil(need + keep);
        let chargeTo = soc;
        let minutes = 0;
        if (soc < wanted) {
          if (i === 0) continue; // no charging before leaving
          chargeTo = wanted;
          minutes = STOP_MINUTES + chargeMinutes(soc, wanted);
        }
        // Side roads to the stations are slower than the motorway.
        const drive = km * perKm + ((here.detour + there.detour) / 2) * 0.4;
        const arrive = Math.max(0, Math.floor(chargeTo - need));
        const total = time + minutes + drive;
        const target = best[j] as number[];
        if (total < (target[arrive] as number)) {
          target[arrive] = total;
          (from[j] as (typeof from)[number])[arrive] = { node: i, soc, chargeTo, minutes };
        }
      }
    }
  }
  // The quickest arrival at the end.
  const last = best[end] as number[];
  let soc = -1;
  for (let k = 0; k <= 100; k++)
    if (Number.isFinite(last[k]) && (soc < 0 || (last[k] as number) < (last[soc] as number))) soc = k;
  if (soc < 0) return { stops: [], complete: false, minutes: 0 };
  const stops: (Placed & { arrive: number; chargeTo: number; minutes: number })[] = [];
  let node = end;
  let at = soc;
  while (node > 0) {
    const step = (from[node] as (typeof from)[number])[at];
    if (!step) break;
    const site = (nodes[step.node] as (typeof nodes)[number]).site;
    if (site) stops.unshift({ ...site, arrive: step.soc, chargeTo: step.chargeTo, minutes: Math.round(step.minutes) });
    node = step.node;
    at = step.soc;
  }
  return { stops, complete: true, minutes: Math.round(last[soc] as number) };
}

/** Superchargers found by Nominatim in boxes along the road (one request a
 * second, as its usage policy asks). */
async function sitesBySearch(env: Env, road: Road, fetcher: typeof fetch, wait: () => Promise<void>): Promise<Site[]> {
  const sites: Site[] = [];
  let asked = 0;
  const step = Math.max(1, Math.floor(road.points.length / Math.ceil(road.km / 120)));
  for (let i = 0; i < road.points.length - 1; i += step) {
    const a = road.points[i] as Coords;
    const b = road.points[Math.min(road.points.length - 1, i + step)] as Coords;
    const pad = 0.25;
    const box = [
      Math.min(a.lng, b.lng) - pad,
      Math.max(a.lat, b.lat) + pad,
      Math.max(a.lng, b.lng) + pad,
      Math.min(a.lat, b.lat) - pad,
    ].join(",");
    const boxKey = `sc:box:v1:${box
      .split(",")
      .map((v) => Number(v).toFixed(2))
      .join(",")}`;
    const kept = (await env.OAUTH_KV.get(boxKey, "json").catch(() => null)) as Site[] | null;
    if (kept) {
      for (const site of kept) if (!sites.some((other) => kmBetween(other, site) < 0.3)) sites.push(site);
      continue;
    }
    if (asked > 0) await wait();
    asked += 1;
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.search = new URLSearchParams({
      format: "jsonv2",
      q: "Tesla Supercharger",
      viewbox: box,
      bounded: "1",
      limit: "40",
    }).toString();
    const response = await fetcher(url, {
      headers: { "User-Agent": USER_AGENT, "Accept-Language": "fr" },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!response?.ok) continue;
    const found = (await response.json().catch(() => [])) as {
      lat?: string;
      lon?: string;
      name?: string;
      display_name?: string;
    }[];
    const inBox: Site[] = [];
    for (const place of Array.isArray(found) ? found : []) {
      const at = { lat: Number(place.lat), lng: Number(place.lon) };
      if (!Number.isFinite(at.lat) || !Number.isFinite(at.lng)) continue;
      if (/destination/i.test(place.name ?? "")) continue;
      // « Tesla Supercharger, 12, Rue…, Ville, Département, Région, 27310, France »:
      // the street and the town.
      const parts = (place.display_name ?? "").split(", ").slice(1, 4);
      const address = parts.join(", ").slice(0, 140);
      inBox.push({ name: (place.name || "Superchargeur Tesla").slice(0, 80), ...at, ...(address && { address }) });
    }
    await env.OAUTH_KV.put(boxKey, JSON.stringify(inBox), { expirationTtl: SITES_TTL }).catch(() => {});
    for (const site of inBox) if (!sites.some((other) => kmBetween(other, site) < 0.3)) sites.push(site);
  }
  return sites;
}

async function planSites(
  env: Env,
  from: Coords,
  to: Coords,
  ask: PlanAsk,
  fetcher: typeof fetch,
  wait: () => Promise<void>,
  later: (work: Promise<unknown>) => void,
  known: Site[],
): Promise<Response> {
  const level = Math.max(0, Math.min(100, ask.level));
  const kmPerPercent = Math.max(0.5, Math.min(10, ask.kmPerPercent));
  const endLevel =
    typeof ask.endLevel === "number" && Number.isFinite(ask.endLevel) ? Math.max(0, Math.min(100, ask.endLevel)) : 15;
  // The road and the stations at the same time; a straight line if the router
  // fails. The list kept answers at once; a list too old is asked again after
  // the answer. With no list yet, Overpass has 8 s, then OpenStreetMap's search
  // along the road answers while the list keeps loading.
  const now = Date.now();
  const stationsNow = async (): Promise<Site[] | null> => {
    const kept = await keptSuperchargers(env, now);
    if (kept) {
      if (!kept.fresh) later(refreshSuperchargers(env, fetcher, now));
      return kept.sites;
    }
    // OpenStreetMap's list adds the stations opened since the list shipped
    // with the app; 4 s at most the first time, then it keeps loading.
    const loading = refreshSuperchargers(env, fetcher, now).catch(() => null);
    later(loading);
    return within(loading, 4_000, null);
  };
  const [found, sites] = await Promise.all([roadBetween(from, to, fetcher).catch(() => null), stationsNow()]);
  const road = found ?? straightRoad(from, to);
  const stations: Site[] = [...known];
  for (const site of sites ?? []) if (!stations.some((other) => kmBetween(other, site) < 0.5)) stations.push(site);
  // Stations up to 35 km off the road; the detour each costs is counted.
  const placed = stations
    .map((site) => {
      const on = placeOnRoad(road, site);
      return { ...site, ...on, detourKm: detourKm(road, site, on.alongKm) };
    })
    .filter((site) => site.offKm <= 35 && site.detourKm <= 60);
  // The level asked at the end, or the best one reachable (5 % less each try).
  let reached = endLevel;
  let plan = optimizeStops(road, placed, level, kmPerPercent, reached);
  if (!plan.complete) {
    // Out of reach with the list: OpenStreetMap's search along the road may
    // know stations the list missed (tagged another way).
    const more = await sitesBySearch(env, road, fetcher, wait).catch(() => []);
    for (const site of more) {
      if (placed.some((other) => kmBetween(other, site) < 0.5)) continue;
      const on = placeOnRoad(road, site);
      const extra = { ...site, ...on, detourKm: detourKm(road, site, on.alongKm) };
      if (extra.offKm <= 35 && extra.detourKm <= 60) placed.push(extra);
    }
    plan = optimizeStops(road, placed, level, kmPerPercent, reached);
  }
  while (!plan.complete && reached > ARRIVE_MIN) {
    reached = Math.max(ARRIVE_MIN, reached - 5);
    plan = optimizeStops(road, placed, level, kmPerPercent, reached);
  }
  const { stops, complete } = plan;
  // The car's GPS needs a Google place id (5 s at most), the card an address.
  const [ids, addresses] = await Promise.all([
    Promise.all(
      stops.map((site) =>
        within(
          geocode(env, `${site.lat.toFixed(6)},${site.lng.toFixed(6)}`, fetcher).catch(() => ""),
          5_000,
          "",
        ),
      ),
    ),
    addressesOf(env, stops, fetcher, wait),
  ]);
  return Response.json({
    sites: stops.map((site, i) => ({
      name: site.name,
      lat: site.lat,
      lng: site.lng,
      alongKm: Math.round(site.alongKm),
      detourKm: Math.round(site.detourKm),
      arrive: site.arrive,
      chargeTo: site.chargeTo,
      chargeMinutes: site.minutes,
      placeId: ids[i],
      address: addresses[i] || "",
    })),
    complete,
    // The level the plan reaches at the end, when less than asked.
    endLevel: reached,
    km: Math.round(road.km),
  });
}

/** The value of `work`, or `fallback` if it takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([work, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
}

/** The stations' addresses: from OpenStreetMap's tags, else asked to
 * Nominatim (kept 180 days, one new request a second, 6 s in all at most). */
async function addressesOf(
  env: Env,
  sites: Site[],
  fetcher: typeof fetch,
  wait: () => Promise<void>,
): Promise<string[]> {
  const found: string[] = sites.map((site) => site.address ?? "");
  const work = (async () => {
    let asked = 0;
    for (const [i, site] of sites.entries()) {
      if (found[i]) continue;
      const key = `sc:addr:v1:${site.lat.toFixed(4)},${site.lng.toFixed(4)}`;
      const kept = await env.OAUTH_KV.get(key).catch(() => null);
      if (kept !== null) {
        found[i] = kept;
        continue;
      }
      if (asked > 0) await wait();
      asked += 1;
      const url = new URL("https://nominatim.openstreetmap.org/reverse");
      url.search = new URLSearchParams({
        format: "jsonv2",
        lat: String(site.lat),
        lon: String(site.lng),
        zoom: "18",
        addressdetails: "1",
      }).toString();
      const response = await fetcher(url, {
        headers: { "User-Agent": USER_AGENT, "Accept-Language": "fr" },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null);
      if (!response?.ok) continue;
      const answer = (await response.json().catch(() => null)) as { address?: Record<string, string> } | null;
      const a = answer?.address ?? {};
      const street = [a.house_number, a.road].filter(Boolean).join(" ");
      const town = [a.postcode, a.city || a.town || a.village || a.municipality].filter(Boolean).join(" ");
      const address = [street, town].filter(Boolean).join(", ").slice(0, 140);
      found[i] = address;
      await env.OAUTH_KV.put(key, address, { expirationTtl: 180 * 86_400 }).catch(() => {});
    }
  })();
  await within(
    work.catch(() => {}),
    6_000,
    undefined,
  );
  return found;
}
