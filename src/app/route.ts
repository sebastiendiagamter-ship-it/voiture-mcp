// /app/route: driving times between the stops of a planned trip, for the
// Trajet tab's timeline (when each appointment is reached from a chosen
// departure place and time). Free services, no key: addresses are turned
// into coordinates by OpenStreetMap's Nominatim (kept 90 days in OAUTH_KV,
// at most one new lookup a second, as its usage policy asks), and the times
// come from the OSRM demo router (no live traffic: the app says so). The
// caller has already checked the session cookie and the Face ID unlock token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { cleanAddress } from "./home";

export const APP_ROUTE_PATH = "/app/route";
const MAX_BODY_BYTES = 8_192;
export const MAX_POINTS = 12;
const GEO_TTL = 90 * 86_400;
const MISS_TTL = 86_400;
const USER_AGENT = "voiture-mcp/1 (personal car app; https://github.com/sebastiendiagamter-ship-it/voiture-mcp)";

type Coords = { lat: number; lng: number };
export type Leg = { minutes: number; km: number } | null;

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

/** POST {points: [{lat, lng} | {address}, …]} → {legs: [{minutes, km} | null, …]}:
 * one leg per point after the first, from the previous point that was found. */
export async function handleAppRoute(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Response> {
  const body = await readBoundedBody(request, MAX_BODY_BYTES);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let raw: unknown;
  try {
    raw = (JSON.parse(new TextDecoder().decode(body)) as { points?: unknown }).points;
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_POINTS)
    return Response.json({ error: "bad_points" }, { status: 400 });
  const asked = raw.map(readPoint);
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
  return Response.json({ legs, located: coords.map((point) => point !== null) });
}
