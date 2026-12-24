// Sans péage: where the toll-free road costs little more time than the
// motorway, section by section. Two Google Maps routes between the same points
// (through the owner's script: OSRM's public server no longer avoids tolls),
// the fastest and the one without tolls; where they part, the toll-free section
// is kept when it takes at most 15 % more time than the toll section it
// replaces (Bordeaux → Poitiers by the N10 and Angoulême, say), and the
// motorway elsewhere. Each section kept becomes a point to drive through, so
// that the car, Google Maps and the timeline follow it.

import type { Env } from "../env";
import { callScript, geocode } from "./agenda";
import { kmBetween, townAt } from "./widget";

type Coords = { lat: number; lng: number };
/** A route as the script gives it: steps are [lat, lng, metres, seconds, toll]. */
export type GoogleRoute = {
  minutes?: number;
  km?: number;
  tolls?: boolean;
  line?: string;
  steps?: [number, number, number, number, boolean?][];
};

/** How much more time a toll-free section may take. */
export const TOLL_FREE_SLACK = 1.15;
const MIN_SECTION_KM = 5;
const MAX_VIAS = 5;
/** The toll-free road rejoins the motorway where it passes within 3 km of it
 * (through the town the motorway skirts: Poitiers for the A10 and the N10),
 * so that each part of a long trip is judged on its own. */
const TOUCH_KM = 3;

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

export function shapeOf(route: GoogleRoute | null | undefined): Shape | null {
  if (!route || typeof route.line !== "string" || typeof route.km !== "number") return null;
  const line = decodePolyline(route.line);
  if (line.length < 2) return null;
  const along = [0];
  let driven = 0;
  for (let i = 1; i < line.length; i++) {
    driven += kmBetween(line[i - 1] as Coords, line[i] as Coords);
    along.push(driven);
  }
  const scale = driven > 0 ? route.km / driven : 1;
  const raw = Array.isArray(route.steps) ? route.steps : [];
  // Google marks a toll step in its directions; if none is marked but the
  // route has tolls, every step may be one.
  const marked = raw.some((step) => step[4] === true);
  const steps: Shape["steps"] = [];
  let kmAt = 0;
  let minAt = 0;
  for (const step of raw) {
    const [lat, lng, metres, seconds, toll] = step;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    steps.push({ at: { lat, lng }, km: kmAt, min: minAt, toll: marked ? toll === true : route.tolls === true });
    kmAt += (Number(metres) || 0) / 1000;
    minAt += (Number(seconds) || 0) / 60;
  }
  // The time with traffic, spread over the steps in proportion.
  const minutes = typeof route.minutes === "number" ? route.minutes : minAt;
  const factor = minAt > 0 ? minutes / minAt : 1;
  for (const step of steps) step.min *= factor;
  return { line, along: along.map((v) => v * scale), km: route.km, minutes, steps };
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

/** The sections where the toll-free road is worth it (at most 15 % slower
 * than the toll road it replaces). */
export function tollFreeSections(fast: Shape, free: Shape): Section[] {
  // Where the toll-free line leaves the fastest one (more than 3 km away) and
  // joins it again.
  const offRoad = free.line.map((point) => project(fast, point).off > TOUCH_KM);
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

/** The points to drive through to skip the tolls worth skipping between two
 * points, with a town name and a Google place id for the car's GPS. */
export async function tollFreeVias(
  env: Env,
  from: Coords,
  to: Coords,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<{ vias: (Section & { name: string; placeId: string })[] } | null> {
  const asked = await callScript(env, { peage: JSON.stringify({ from, to }) }, fetcher).catch(() => null);
  if (!asked || !("answer" in asked) || asked.answer.ok !== true) return null;
  const answer = asked.answer as { fast?: GoogleRoute | null; free?: GoogleRoute | null };
  const fast = shapeOf(answer.fast);
  const free = shapeOf(answer.free);
  if (!fast || !free) return null;
  // Google's warning about tolls is not always there: a toll step tells too.
  const tolled = answer.fast?.tolls === true || (answer.fast?.steps ?? []).some((step) => step[4] === true);
  if (!tolled) return { vias: [] };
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
