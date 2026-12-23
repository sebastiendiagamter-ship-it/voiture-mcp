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
    return planSites(env, from, to, body as PlanAsk, fetcher, () => wait(1100), later);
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
const MAX_SITES = 6;

type Road = { points: Coords[]; along: number[]; km: number; approx?: boolean };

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
  // Tesla's own station with several stalls.
  return /tesla/i.test(said) && Number(tags.capacity) >= 4;
}

const ALL_SITES_KEY = "sc:fr:v3";
const ALL_SITES_FRESH_MS = 30 * 86_400_000;

/** The address of a station from its OpenStreetMap tags; "" when none. */
export function addressOf(tags: Record<string, string>): string {
  if (tags["addr:full"]) return tags["addr:full"].slice(0, 140);
  const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
  const town = [tags["addr:postcode"], tags["addr:city"]].filter(Boolean).join(" ");
  return [street, town].filter(Boolean).join(", ").slice(0, 140);
}

type KeptSites = { at: number; sites: Site[] };
const DOWN_KEY = "sc:fr:down";

/** The list of stations kept, and whether it is less than a month old. */
async function keptSuperchargers(env: Env, now: number): Promise<{ sites: Site[]; fresh: boolean } | null> {
  const kept = (await env.OAUTH_KV.get(ALL_SITES_KEY, "json").catch(() => null)) as KeptSites | null;
  if (!kept?.sites?.length) return null;
  return { sites: kept.sites, fresh: now - kept.at < ALL_SITES_FRESH_MS };
}

/** Every Tesla Supercharger in France and around, asked again to OpenStreetMap
 * (Overpass) and kept; null when Overpass turns the Worker away (then not
 * asked again for an hour). */
async function refreshSuperchargers(env: Env, fetcher: typeof fetch, now: number): Promise<Site[] | null> {
  if (await env.OAUTH_KV.get(DOWN_KEY).catch(() => null)) return null;
  const query =
    // Tagged in many ways in France: brand « Tesla Supercharger », name
    // « Superchargeur Tesla … », operator Tesla.
    '[out:json][timeout:90][bbox:41.2,-5.6,51.3,9.9];(nwr["amenity"="charging_station"]["brand"~"Tesla",i];nwr["amenity"="charging_station"]["operator"~"Tesla",i];nwr["amenity"="charging_station"]["name"~"Supercharg",i];);out center 3000;';
  const ask = async (server: string) => {
    const response = await fetcher(server, {
      method: "POST",
      headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ data: query }).toString(),
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(String(response.status));
    const answer = (await response.json()) as {
      elements?: { lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }[];
    };
    if (!answer.elements?.length) throw new Error("no elements");
    return answer.elements;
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
    // A high arrival wanted: the last charge may go up to 100 %.
    const lastCap = endLevel > 50 ? 100 : CHARGE_MAX;
    // Back from the station to the road, then the rest of the way.
    const back = (choice.offKm * 1.3) / kmPerPercent;
    battery = ((road.km - at) / kmPerPercent <= lastCap - endLevel - back ? lastCap : CHARGE_MAX) - back;
  }
  return { stops, complete: false };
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
    const loading = refreshSuperchargers(env, fetcher, now).catch(() => null);
    later(loading);
    return within(loading, 8_000, null);
  };
  const [found, sites] = await Promise.all([roadBetween(from, to, fetcher).catch(() => null), stationsNow()]);
  const road = found ?? straightRoad(from, to);
  const stations = sites ?? (await sitesBySearch(env, road, fetcher, wait).catch(() => null));
  if (!stations?.length) return Response.json({ error: "unavailable" }, { status: 502 });
  // Along a straight line the motorway can be some way off.
  // Tesla's planner goes up to some 20 km off the fastest road for a station.
  const corridor = road.approx ? 35 : 25;
  const placed = stations
    .map((site) => ({ ...site, ...placeOnRoad(road, site) }))
    .filter((site) => site.offKm <= corridor);
  const { stops, complete } = chooseStops(road, placed, level, kmPerPercent, endLevel);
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
      detourKm: Math.round(site.offKm * 2 * 1.3),
      placeId: ids[i],
      address: addresses[i] || "",
    })),
    complete,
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
