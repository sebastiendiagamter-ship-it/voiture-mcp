// Sans péage: where the toll-free road costs little more time than the
// motorway, section by section. Two OSRM routes between the same points, the
// fastest and the one without tolls; where they part, the toll-free section
// is kept when it takes at most 10 % more time than the toll section it
// replaces (Bordeaux → Poitiers by the N10 and Angoulême, say), and the
// motorway elsewhere. Each section kept becomes a point to drive through, so
// that the car, Google Maps and the timeline follow it.

import type { Env } from "../env";
import { geocode } from "./agenda";
import { USER_AGENT } from "./route";
import { kmBetween, townAt } from "./widget";

type Coords = { lat: number; lng: number };
type Step = {
  distance?: number;
  duration?: number;
  maneuver?: { location?: [number, number] };
  intersections?: { classes?: string[] }[];
};
type OsrmRoute = { distance?: number; duration?: number; geometry?: string; legs?: { steps?: Step[] }[] };

/** How much more time a toll-free section may take. */
export const TOLL_FREE_SLACK = 1.1;
const MIN_SECTION_KM = 5;
const MAX_VIAS = 5;

/** Google's encoded polyline (precision 5) as points. */
export function decodePolyline(text: string): Coords[] {
  const points: Coords[] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  while (i < text.length) {
    for (const axis of [0, 1]) {
      let shift = 0;
      let result = 0;
      let byte = 0;
      do {
        byte = text.charCodeAt(i++) - 63;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20 && i < text.length);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += delta;
      else lng += delta;
    }
    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

/** A route as its line (km driven at each point, scaled to OSRM's length) and
 * its steps (start km, start minute, toll or not). */
type Shape = {
  line: Coords[];
  along: number[];
  km: number;
  minutes: number;
  steps: { at: Coords; km: number; min: number; toll: boolean }[];
};

export function shapeOf(route: OsrmRoute | undefined): Shape | null {
  if (!route || typeof route.geometry !== "string" || typeof route.distance !== "number") return null;
  const line = decodePolyline(route.geometry);
  if (line.length < 2) return null;
  const along = [0];
  let driven = 0;
  for (let i = 1; i < line.length; i++) {
    driven += kmBetween(line[i - 1] as Coords, line[i] as Coords);
    along.push(driven);
  }
  const km = route.distance / 1000;
  const scale = driven > 0 ? km / driven : 1;
  const steps: Shape["steps"] = [];
  let kmAt = 0;
  let minAt = 0;
  for (const step of route.legs?.[0]?.steps ?? []) {
    const loc = step.maneuver?.location;
    if (!loc) continue;
    steps.push({
      at: { lat: loc[1], lng: loc[0] },
      km: kmAt,
      min: minAt,
      toll: (step.intersections ?? []).some((x) => (x.classes ?? []).includes("toll")),
    });
    kmAt += (step.distance ?? 0) / 1000;
    minAt += (step.duration ?? 0) / 60;
  }
  return { line, along: along.map((v) => v * scale), km, minutes: (route.duration ?? 0) / 60, steps };
}

/** Km driven to the point of the line nearest to `p`, and how far off it is. */
function project(shape: Shape, p: Coords): { km: number; off: number } {
  let best = { km: 0, off: Number.POSITIVE_INFINITY };
  const rad = Math.PI / 180;
  for (let i = 1; i < shape.line.length; i++) {
    const a = shape.line[i - 1] as Coords;
    const b = shape.line[i] as Coords;
    const kx = 111.32 * Math.cos(a.lat * rad);
    const bx = (b.lng - a.lng) * kx;
    const by = (b.lat - a.lat) * 110.57;
    const px = (p.lng - a.lng) * kx;
    const py = (p.lat - a.lat) * 110.57;
    const len2 = bx * bx + by * by;
    const t = len2 > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
    const off = Math.hypot(px - t * bx, py - t * by);
    if (off < best.off) {
      const s = shape.along[i - 1] ?? 0;
      const e = shape.along[i] ?? s;
      best = { km: s + t * (e - s), off };
    }
  }
  return best;
}

/** Minute reached after `km` on a route, from its steps. */
function minuteAt(shape: Shape, km: number): number {
  const steps = shape.steps;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i] as Shape["steps"][number];
    if (step.km <= km) {
      const next = steps[i + 1];
      const endKm = next ? next.km : shape.km;
      const endMin = next ? next.min : shape.minutes;
      const t = endKm > step.km ? (km - step.km) / (endKm - step.km) : 0;
      return step.min + t * (endMin - step.min);
    }
  }
  return 0;
}

function pointAt(shape: Shape, km: number): Coords {
  for (let i = 1; i < shape.line.length; i++) {
    const end = shape.along[i] ?? 0;
    if (end >= km || i === shape.line.length - 1) {
      const start = shape.along[i - 1] ?? 0;
      const t = end > start ? Math.max(0, Math.min(1, (km - start) / (end - start))) : 0;
      const a = shape.line[i - 1] as Coords;
      const b = shape.line[i] as Coords;
      return { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t };
    }
  }
  return shape.line[0] as Coords;
}

export type Section = { via: Coords; fastMinutes: number; freeMinutes: number; km: number };

/** The sections where the toll-free road is worth it (at most 10 % slower
 * than the toll road it replaces). */
export function tollFreeSections(fast: Shape, free: Shape): Section[] {
  // Where the toll-free line leaves the fastest one (more than 1 km away) and
  // joins it again.
  const offRoad = free.line.map((point) => project(fast, point).off > 1);
  const sections: Section[] = [];
  let k = 0;
  while (k < free.line.length && sections.length < MAX_VIAS) {
    if (!offRoad[k]) {
      k++;
      continue;
    }
    const first = Math.max(0, k - 1);
    let last = k;
    while (last + 1 < free.line.length && offRoad[last + 1]) last++;
    const end = Math.min(free.line.length - 1, last + 1);
    const startKm = free.along[first] ?? 0;
    const endKm = free.along[end] ?? free.km;
    const fastStart = project(fast, free.line[first] as Coords).km;
    const fastEnd = project(fast, free.line[end] as Coords).km;
    const freeMinutes = minuteAt(free, endKm) - minuteAt(free, startKm);
    const fastMinutes = minuteAt(fast, fastEnd) - minuteAt(fast, fastStart);
    const tolled = fast.steps.some((step, i) => {
      const next = fast.steps[i + 1];
      const stepEnd = next ? next.km : fast.km;
      return step.toll && stepEnd >= fastStart && step.km <= fastEnd;
    });
    const km = endKm - startKm;
    if (
      tolled &&
      km >= MIN_SECTION_KM &&
      fastEnd - fastStart >= MIN_SECTION_KM &&
      freeMinutes <= fastMinutes * TOLL_FREE_SLACK
    ) {
      // A point in the middle of the toll-free section: the road is then
      // followed, not the motorway next to it.
      sections.push({
        via: pointAt(free, startKm + km / 2),
        fastMinutes: Math.round(fastMinutes),
        freeMinutes: Math.round(freeMinutes),
        km: Math.round(km),
      });
    }
    k = end + 1;
  }
  return sections;
}

async function osrm(from: Coords, to: Coords, fetcher: typeof fetch, exclude: string): Promise<OsrmRoute | null> {
  const path = `${from.lng.toFixed(5)},${from.lat.toFixed(5)};${to.lng.toFixed(5)},${to.lat.toFixed(5)}`;
  const params = `overview=simplified&geometries=polyline&steps=true${exclude ? `&exclude=${exclude}` : ""}`;
  const response = await fetcher(`https://router.project-osrm.org/route/v1/driving/${path}?${params}`, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  if (!response?.ok) return null;
  const answer = (await response.json().catch(() => null)) as { routes?: OsrmRoute[] } | null;
  return answer?.routes?.[0] ?? null;
}

/** The points to drive through to skip the tolls worth skipping between two
 * points, with a town name and a Google place id for the car's GPS. */
export async function tollFreeVias(
  env: Env,
  from: Coords,
  to: Coords,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<{ vias: (Section & { name: string; placeId: string })[] } | null> {
  const [fastRoute, freeRoute] = await Promise.all([osrm(from, to, fetcher, ""), osrm(from, to, fetcher, "toll")]);
  const fast = shapeOf(fastRoute ?? undefined);
  const free = shapeOf(freeRoute ?? undefined);
  if (!fast || !free) return null;
  const sections = tollFreeSections(fast, free);
  const vias: (Section & { name: string; placeId: string })[] = [];
  for (const section of sections) {
    const [name, placeId] = await Promise.all([
      townAt(env, section.via, fetcher, wait).catch(() => null),
      geocode(env, `${section.via.lat.toFixed(6)},${section.via.lng.toFixed(6)}`, fetcher).catch(() => ""),
    ]);
    vias.push({ ...section, name: name || "route sans péage", placeId });
  }
  return { vias };
}
