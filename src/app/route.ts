// /app/route: driving times between the stops of a planned trip, for the
// Trajet tab's timeline (when each appointment is reached from a chosen
// departure place and time). Free services, no key: addresses are turned
// into coordinates by OpenStreetMap's Nominatim (kept 90 days in OAUTH_KV,
// at most one new lookup a second, as its usage policy asks), and the times
// come from the OSRM demo router (no live traffic: the app says so). With
// {"traffic": true}, the owner's agenda script asks Google Maps instead, leg
// by leg, for the time with the traffic expected when each leg starts; when
// the script cannot (not updated yet, quota), OSRM answers and traffic is
// false. The caller has already checked the session cookie and the Face ID
// unlock token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { callScript } from "./agenda";
import { cleanAddress } from "./home";
import { decodePolyline, tollFreeVias } from "./peages";

export const APP_ROUTE_PATH = "/app/route";
const MAX_BODY_BYTES = 8_192;
export const MAX_POINTS = 12;
const GEO_TTL = 90 * 86_400;
const MISS_TTL = 86_400;
export const USER_AGENT = "voiture-mcp/1 (personal car app; https://github.com/sebastiendiagamter-ship-it/voiture-mcp)";

type Coords = { lat: number; lng: number };
export type Leg = { minutes: number; km: number; traffic?: boolean } | null;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A point as the app sends it: {lat, lng} or {address}; null when neither is valid. */
export function readPoint(value: unknown): Coords | { address: string } | null {
  if (!value || typeof value !== "object") return null;
  const p = value as Record<string, unknown>;
  if (finite(p.lat) && finite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180)
    return { lat: p.lat, lng: p.lng };
  if (typeof p.address === "string") {
    const address = cleanAddress(p.address);
    if (address) return { address };
  }
  return null;
}

async function cacheKey(address: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(address.toLowerCase())));
  return `geo:v1:${[...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The coordinates of an address, from the cache or Nominatim; null when not found. */
export async function locate(
  env: Env,
  address: string,
  fetcher: typeof fetch,
  pause: () => Promise<void>,
): Promise<Coords | null> {
  const key = await cacheKey(address);
  const kept = await env.OAUTH_KV.get(key);
  if (kept !== null) return kept === "" ? null : (JSON.parse(kept) as Coords);
  await pause();
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.search = new URLSearchParams({ format: "jsonv2", limit: "1", countrycodes: "fr", q: address }).toString();
  const response = await fetcher(url, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "fr" } });
  if (!response.ok) return null;
  const found = ((await response.json()) as { lat?: string; lon?: string }[])[0];
  const coords = found ? { lat: Number(found.lat), lng: Number(found.lon) } : null;
  if (coords && (!finite(coords.lat) || !finite(coords.lng))) return null;
  await env.OAUTH_KV.put(key, coords ? JSON.stringify(coords) : "", { expirationTtl: coords ? GEO_TTL : MISS_TTL });
  return coords;
}

const instant = (value: unknown) =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : undefined;

/** The legs with the expected traffic, from the owner's agenda script
 * (Google Maps); null when it cannot answer. */
export async function trafficLegs(
  env: Env,
  raw: unknown[],
  asked: ReturnType<typeof readPoint>[],
  depart: string | undefined,
  fetcher: typeof fetch,
): Promise<Leg[] | null> {
  const points = asked.map((point, i) => {
    if (!point) return null;
    const r = (raw[i] ?? {}) as Record<string, unknown>;
    // stay: minutes spent there (a charging stop), so the next leg leaves later.
    const stay = finite(r.stay) && r.stay > 0 && r.stay <= 180 ? Math.round(r.stay) : undefined;
    return { ...point, start: instant(r.start), end: instant(r.end), ...(stay && { stay }) };
  });
  const result = await callScript(env, { trajet: JSON.stringify({ depart, points }) }, fetcher).catch(() => null);
  if (!result || "error" in result || !Array.isArray(result.answer.legs)) return null;
  const legs = result.answer.legs as unknown[];
  if (legs.length !== asked.length - 1) return null;
  const read = legs.map((leg): Leg => {
    const l = (leg ?? {}) as Record<string, unknown>;
    return finite(l.minutes) && finite(l.km) && l.minutes >= 0 && l.km >= 0
      ? { minutes: Math.round(l.minutes), km: Math.round(l.km * 10) / 10, traffic: l.traffic === true }
      : null;
  });
  return read.some((leg) => leg?.traffic) ? read : null;
}

/** POST {points: [{lat, lng} | {address, start?, end?}, …], traffic?, depart?}
 * → {legs: [{minutes, km} | null, …], traffic}: one leg per point after the
 * first, from the previous point that was found. */
export async function handleAppRoute(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Response> {
  const body = await readBoundedBody(request, MAX_BODY_BYTES);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let raw: unknown;
  let wantTraffic = false;
  let wantShape = false;
  let wantTollFree = false;
  let depart: string | undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as {
      points?: unknown;
      traffic?: unknown;
      depart?: unknown;
      shape?: unknown;
      tollFree?: unknown;
    };
    raw = parsed.points;
    wantTraffic = parsed.traffic === true;
    wantShape = parsed.shape === true;
    wantTollFree = parsed.tollFree === true;
    depart = instant(parsed.depart);
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_POINTS)
    return Response.json({ error: "bad_points" }, { status: 400 });
  const asked = raw.map(readPoint);
  // {points: [from, to], tollFree: true} → the points to drive through to skip
  // the tolls worth skipping (see peages.ts).
  if (wantTollFree) {
    const [a, b] = await Promise.all(
      asked
        .slice(0, 2)
        .map((point) =>
          !point
            ? null
            : "address" in point
              ? locate(env, point.address, fetcher, () => wait(1100)).catch(() => null)
              : point,
        ),
    );
    if (!a || !b) return Response.json({ error: "not_found" }, { status: 404 });
    const answer = await tollFreeVias(env, a, b, fetcher, wait);
    return answer ? Response.json(answer) : Response.json({ error: "unavailable" }, { status: 502 });
  }
  if (wantShape) return Response.json(await routeShape(env, asked, fetcher, wait));
  if (wantTraffic) {
    const legs = await trafficLegs(env, raw, asked, depart, fetcher);
    if (legs) return Response.json({ legs, traffic: true });
  }
  const { legs, located } = await freeLegs(env, asked, fetcher, wait);
  return Response.json({ legs, located, traffic: false });
}

/** The legs without traffic: addresses located (cache or Nominatim, one new
 * lookup a second), then one OSRM route through the points found. */
export async function freeLegs(
  env: Env,
  asked: ReturnType<typeof readPoint>[],
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<{ legs: Leg[]; located: boolean[] }> {
  let first = true;
  const pause = async () => {
    if (!first) await wait(1100);
    first = false;
  };
  const coords: (Coords | null)[] = [];
  for (const point of asked) {
    if (!point) coords.push(null);
    else if ("address" in point) coords.push(await locate(env, point.address, fetcher, pause).catch(() => null));
    else coords.push(point);
  }
  const found = coords.flatMap((point, index) => (point ? [{ point, index }] : []));
  const legs: Leg[] = new Array(asked.length - 1).fill(null);
  if (found.length >= 2) {
    const path = found.map(({ point }) => `${point.lng.toFixed(6)},${point.lat.toFixed(6)}`).join(";");
    const response = await fetcher(`https://router.project-osrm.org/route/v1/driving/${path}?overview=false`, {
      headers: { "User-Agent": USER_AGENT },
    }).catch(() => null);
    const answer = response?.ok
      ? ((await response.json()) as { routes?: { legs?: { duration?: number; distance?: number }[] }[] })
      : null;
    const routeLegs = answer?.routes?.[0]?.legs ?? [];
    routeLegs.forEach((leg, i) => {
      const to = found[i + 1];
      if (!to || !finite(leg.duration) || !finite(leg.distance)) return;
      legs[to.index - 1] = { minutes: Math.round(leg.duration / 60), km: Math.round(leg.distance / 100) / 10 };
    });
  }
  return { legs, located: coords.map((point) => point !== null) };
}

/** The trip's line on the map: the points found, joined by the roads (OSRM),
 * or by straight lines when the router does not answer. */
export async function routeShape(
  env: Env,
  asked: ReturnType<typeof readPoint>[],
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<{ path: [number, number][]; points: (Coords | null)[]; road: boolean }> {
  let first = true;
  const pause = async () => {
    if (!first) await wait(1100);
    first = false;
  };
  const points: (Coords | null)[] = [];
  for (const point of asked) {
    if (!point) points.push(null);
    else if ("address" in point) points.push(await locate(env, point.address, fetcher, pause).catch(() => null));
    else points.push(point);
  }
  const found = points.filter((point): point is Coords => point !== null);
  const straight = found.map((p): [number, number] => [p.lat, p.lng]);
  if (found.length < 2) return { path: straight, points, road: false };
  // Google Maps through the owner's script (OSRM's public server often turns
  // the Worker away, and the map then showed straight lines).
  const google = await callScript(
    env,
    { chemin: JSON.stringify({ points: found.slice(0, 25).map((p) => ({ lat: p.lat, lng: p.lng })) }) },
    fetcher,
  ).catch(() => null);
  if (google && "answer" in google && google.answer.ok === true) {
    const drawn = decodePolyline(String((google.answer as { line?: unknown }).line ?? ""));
    if (drawn.length >= 2) return { path: drawn.map((p): [number, number] => [p.lat, p.lng]), points, road: true };
  }
  const path = found.map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(";");
  const response = await fetcher(
    `https://router.project-osrm.org/route/v1/driving/${path}?overview=simplified&geometries=geojson`,
    { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(12_000) },
  ).catch(() => null);
  const answer = response?.ok
    ? ((await response.json().catch(() => null)) as {
        routes?: { geometry?: { coordinates?: [number, number][] } }[];
      } | null)
    : null;
  const line = answer?.routes?.[0]?.geometry?.coordinates;
  if (!Array.isArray(line) || line.length < 2) return { path: straight, points, road: false };
  return {
    path: line.map(([lng, lat]): [number, number] => [Math.round(lat * 1e5) / 1e5, Math.round(lng * 1e5) / 1e5]),
    points,
    road: true,
  };
}
