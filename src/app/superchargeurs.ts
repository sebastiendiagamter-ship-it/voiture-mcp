// /app/superchargeurs: the Tesla Supercharger that adds the least detour
// between two points of a trip, for the route card when the battery would
// not last the day. The stations come from OpenStreetMap (Overpass API, kept
// 30 days for each 5 km square), the place id for the car's GPS from the
// owner's agenda script (Google Maps). Read only: nothing is sent to the car.
//
// POST {from: {lat, lng} | {address}, to: {address} | {lat, lng}}
// → {site: {name, lat, lng, detourKm, placeId}} or {site: null}.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { geocode } from "./agenda";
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
  let body: { from?: unknown; to?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  // One Nominatim lookup a second, as its usage policy asks.
  const from = await coords(env, body.from, fetcher, () => wait(1100));
  const to = await coords(env, body.to, fetcher, () => wait(1100));
  if (!from || !to) return Response.json({ error: "not_found" }, { status: 404 });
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
