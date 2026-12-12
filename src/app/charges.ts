// The car's charging sessions, for the app's "Coût des recharges" card. Tesla
// keeps no history of home charging, so the owner's own watcher reports each
// session when it ends (through /watcher, with the MCP bearer token); the app
// reads them through /app/charges (session cookie + Face ID unlock), where
// the owner also sets the electricity prices: one price, or peak and
// off-peak prices with the off-peak hours. A session keeps its start and end,
// the energy added, whether it was a fast (Supercharger) session, and the
// energy added between the watcher's readings, so each part is priced at the
// rate of its hour. Supercharger sessions are priced at one price per kWh
// that the owner enters (what Tesla bills on average), when set.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { USER_AGENT } from "./route";
import { readPosition } from "./widget";

export const APP_CHARGES_PATH = "/app/charges";
const LOG_KEY = "charges:log";
const TARIFF_KEY = "charges:tariff";
const FAST_PRICE_KEY = "charges:fast-price";
const FUEL_KEY = "charges:fuel";
/** The petrol car the electricity is compared with, until the owner sets his. */
export const DEFAULT_FUEL = { price: 1.8, per100: 6.5 } as const;
/** auto (the default): the price is the average of the stations around the
 * car, from the government's open fuel prices, instead of the one typed. */
export type Fuel = { price: number; per100: number; auto?: boolean; average?: FuelAverage | null };
/** The average SP95-E10 price (€/L) of the stations within 30 km of the car's
 * last position (all of France without one), refreshed twice a day. */
export type FuelAverage = { price: number; fuel: string; stations: number; at: string; km: number | null };
const FUEL_AVG_KEY = "charges:fuel-average";
const FUEL_AVG_MS = 12 * 3_600_000;
const FUEL_KM = 30;
const PRICES =
  "https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/prix-des-carburants-en-france-flux-instantane-v2/records";
export const MAX_SESSIONS = 600;
const MAX_KWH = 150;

/** [minutes since 1970, kWh added since the previous reading] */
export type ChargePart = [number, number];
export type ChargeSession = { end: string; kwh: number; fast: boolean; start?: string; parts?: ChargePart[] };
export const MAX_PARTS = 96;

/** One price, or peak and off-peak prices with the off-peak hours
 * ("HH:MM" local time; a slot may run past midnight). */
export type Tariff = { price: number } | { peak: number; offpeak: number; offpeakHours: [string, string][] };

const price = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 && value < 2;
const clock = (value: unknown) => typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const round4 = (value: number) => Math.round(value * 10_000) / 10_000;

export function validTariff(value: unknown): Tariff | null {
  if (typeof value === "number") return price(value) ? { price: round4(value) } : null;
  if (!value || typeof value !== "object") return null;
  const t = value as { price?: unknown; peak?: unknown; offpeak?: unknown; offpeakHours?: unknown };
  if (t.price !== undefined) return price(t.price) ? { price: round4(t.price as number) } : null;
  if (!price(t.peak) || !price(t.offpeak) || !Array.isArray(t.offpeakHours)) return null;
  const hours = t.offpeakHours as unknown[];
  if (!hours.length || hours.length > 6) return null;
  if (
    !hours.every(
      (slot) => Array.isArray(slot) && slot.length === 2 && clock(slot[0]) && clock(slot[1]) && slot[0] !== slot[1],
    )
  )
    return null;
  return {
    peak: round4(t.peak as number),
    offpeak: round4(t.offpeak as number),
    offpeakHours: hours as [string, string][],
  };
}

/** A session as the watcher reports it, or null. */
export function validSession(value: unknown, now = Date.now()): ChargeSession | null {
  if (!value || typeof value !== "object") return null;
  const { end, kwh, fast } = value as { end?: unknown; kwh?: unknown; fast?: unknown };
  if (typeof end !== "string" || end.length > 40) return null;
  const when = Date.parse(end);
  if (!Number.isFinite(when) || when > now + 3_600_000 || when < now - 2 * 365 * 86_400_000) return null;
  if (typeof kwh !== "number" || !Number.isFinite(kwh) || kwh <= 0 || kwh > MAX_KWH) return null;
  const session: ChargeSession = {
    end: new Date(when).toISOString(),
    kwh: Math.round(kwh * 100) / 100,
    fast: fast === true,
  };
  const { start, parts } = value as { start?: unknown; parts?: unknown };
  if (start !== undefined) {
    const began = typeof start === "string" ? Date.parse(start) : Number.NaN;
    if (!Number.isFinite(began) || began > when || when - began > 3 * 86_400_000) return null;
    session.start = new Date(began).toISOString();
  }
  if (parts !== undefined) {
    if (!Array.isArray(parts) || parts.length > MAX_PARTS) return null;
    const minutes = when / 60_000;
    const ok = parts.every(
      (part) =>
        Array.isArray(part) &&
        part.length === 2 &&
        Number.isInteger(part[0]) &&
        part[0] <= minutes + 60 &&
        part[0] >= minutes - 3 * 1440 &&
        typeof part[1] === "number" &&
        part[1] >= 0 &&
        part[1] <= MAX_KWH,
    );
    if (!ok) return null;
    session.parts = (parts as ChargePart[]).map(([at, added]) => [at, Math.round(added * 1000) / 1000]);
  }
  return session;
}

export async function readSessions(env: Env): Promise<ChargeSession[]> {
  return ((await env.OAUTH_KV.get(LOG_KEY, "json")) as ChargeSession[] | null) ?? [];
}

/** Adds a session once (a session is known by its end time). */
export async function logCharge(env: Env, session: ChargeSession): Promise<void> {
  const sessions = (await readSessions(env)).filter((old) => old.end !== session.end);
  sessions.push(session);
  sessions.sort((a, b) => a.end.localeCompare(b.end));
  await env.OAUTH_KV.put(LOG_KEY, JSON.stringify(sessions.slice(-MAX_SESSIONS)));
}

/** POST /app/charges: {} → { sessions, tariff, fastPrice }; {"tariff": …}
 * sets the prices in euros per kWh (a number, {price}, or {peak, offpeak,
 * offpeakHours}), {"tariff": null} clears them; {"fastPrice": 0.45} sets the
 * Supercharger price per kWh, {"fastPrice": null} clears it. */
export async function handleAppCharges(request: Request, env: Env, fetcher?: typeof fetch): Promise<Response> {
  const raw = await readBoundedBody(request, 1_024);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { tariff?: unknown; fastPrice?: unknown; fuel?: unknown } = {};
  try {
    if (raw.byteLength) body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  if ("tariff" in body) {
    if (body.tariff === null) await env.OAUTH_KV.delete(TARIFF_KEY);
    else {
      const tariff = validTariff(body.tariff);
      if (!tariff) return Response.json({ error: "bad_tariff" }, { status: 400 });
      await env.OAUTH_KV.put(TARIFF_KEY, JSON.stringify(tariff));
    }
  }
  if ("fastPrice" in body) {
    if (body.fastPrice === null) await env.OAUTH_KV.delete(FAST_PRICE_KEY);
    else {
      if (!price(body.fastPrice)) return Response.json({ error: "bad_fast_price" }, { status: 400 });
      await env.OAUTH_KV.put(FAST_PRICE_KEY, String(round4(body.fastPrice as number)));
    }
  }
  if ("fuel" in body) {
    if (body.fuel === null) await env.OAUTH_KV.delete(FUEL_KEY);
    else {
      const fuel = body.fuel as Partial<Fuel> | undefined;
      const ok =
        fuel &&
        typeof fuel.price === "number" &&
        fuel.price > 0 &&
        fuel.price < 5 &&
        typeof fuel.per100 === "number" &&
        fuel.per100 > 0 &&
        fuel.per100 < 30 &&
        (fuel.auto === undefined || typeof fuel.auto === "boolean");
      if (!ok) return Response.json({ error: "bad_fuel" }, { status: 400 });
      await env.OAUTH_KV.put(
        FUEL_KEY,
        JSON.stringify({
          price: round4(fuel.price as number),
          per100: round4(fuel.per100 as number),
          auto: fuel.auto !== false,
        }),
      );
    }
  }
  // The app opening Recharge › Suivi keeps the average price fresh.
  if (fetcher) await refreshFuelAverage(env, fetcher).catch(() => null);
  return Response.json({
    sessions: await readSessions(env),
    tariff: await readTariff(env),
    fastPrice: await readFastPrice(env),
    fuel: await readFuel(env),
  });
}

/** The petrol price (€/L) and consumption (L/100 km) to compare with: the
 * average around the car when the owner leaves it automatic and one is known,
 * otherwise the price typed (or the default). */
export async function readFuel(env: Env): Promise<Fuel> {
  const stored = (await env.OAUTH_KV.get(FUEL_KEY, "json")) as Partial<Fuel> | null;
  const base =
    stored && typeof stored.price === "number" && typeof stored.per100 === "number"
      ? { price: stored.price, per100: stored.per100 }
      : { ...DEFAULT_FUEL };
  const auto = stored?.auto !== false;
  const average = (await env.OAUTH_KV.get(FUEL_AVG_KEY, "json")) as FuelAverage | null;
  return { ...base, price: auto && average ? average.price : base.price, auto, average };
}

/** Asks the open fuel prices for today's average, at most twice a day. */
export async function refreshFuelAverage(
  env: Env,
  fetcher: typeof fetch,
  now = Date.now(),
): Promise<FuelAverage | null> {
  const kept = (await env.OAUTH_KV.get(FUEL_AVG_KEY, "json")) as FuelAverage | null;
  if (kept && now - Date.parse(kept.at) < FUEL_AVG_MS) return kept;
  const position = await readPosition(env);
  for (const [field, fuel] of [
    ["e10_prix", "SP95-E10"],
    ["sp95_prix", "SP95"],
  ] as const) {
    const url = new URL(PRICES);
    const near = position
      ? `within_distance(geom, geom'POINT(${position.lng} ${position.lat})', ${FUEL_KM}km) and `
      : "";
    url.search = new URLSearchParams({
      select: `avg(${field}) as price, count(${field}) as stations`,
      where: `${near}${field} is not null`,
      limit: "1",
    }).toString();
    const response = await fetcher(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) continue;
    const row = ((await response.json()) as { results?: { price?: number | null; stations?: number }[] }).results?.[0];
    let price = typeof row?.price === "number" ? row.price : null;
    // Some exports give the price in thousandths of a euro.
    if (price !== null && price > 50) price /= 1000;
    if (price === null || !(price > 0.5 && price < 5) || !row?.stations) continue;
    const average = {
      price: Math.round(price * 1000) / 1000,
      fuel,
      stations: row.stations,
      at: new Date(now).toISOString(),
      km: position ? FUEL_KM : null,
    };
    await env.OAUTH_KV.put(FUEL_AVG_KEY, JSON.stringify(average));
    return average;
  }
  return kept;
}

export async function readFastPrice(env: Env): Promise<number | null> {
  const stored = Number(await env.OAUTH_KV.get(FAST_PRICE_KEY));
  return price(stored) ? stored : null;
}

// ---------------------------------------------------------------------------
// Pricing, as the app does it: each part of a session at the price of its
// hour in Paris.

const PARIS_CLOCK = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

export function offpeakAt(tariff: Tariff | null, ms: number): boolean {
  if (!tariff || !("offpeakHours" in tariff)) return false;
  const m = toMinutes(PARIS_CLOCK.format(new Date(ms)));
  return tariff.offpeakHours.some(([from, to]) => {
    const f = toMinutes(from);
    const t = toMinutes(to);
    return f < t ? m >= f && m < t : m >= f || m < t;
  });
}

export function priceAt(tariff: Tariff, ms: number): number {
  if ("price" in tariff) return tariff.price;
  return offpeakAt(tariff, ms) ? tariff.offpeak : tariff.peak;
}

/** When the energy of a session went in: the watcher's readings, else spread
 * evenly from start to end, else all at the end. [ms, kWh][] */
export function sessionParts(session: ChargeSession): [number, number][] {
  const end = Date.parse(session.end);
  if (session.parts?.length) {
    const parts: [number, number][] = session.parts.map(([minutes, kwh]) => [minutes * 60_000, kwh]);
    const counted = parts.reduce((total, part) => total + part[1], 0);
    if (session.kwh - counted > 0.05) parts.push([end, session.kwh - counted]);
    return parts;
  }
  if (session.start) {
    const start = Date.parse(session.start);
    const steps = Math.max(1, Math.round((end - start) / 900_000));
    return Array.from({ length: steps }, (_, i) => [start + ((i + 0.5) * (end - start)) / steps, session.kwh / steps]);
  }
  return [[end, session.kwh]];
}

export type ChargeTotals = {
  home: number;
  offpeak: number;
  homeCost: number | null;
  fast: number;
  fastCost: number | null;
};

/** Energy and cost of the sessions' parts between `from` and `to` (ms). */
export function chargeTotals(
  sessions: ChargeSession[],
  tariff: Tariff | null,
  fastPrice: number | null,
  from: number,
  to: number,
): ChargeTotals {
  const total = { home: 0, offpeak: 0, homeCost: 0, fast: 0 };
  for (const session of sessions) {
    for (const [at, kwh] of sessionParts(session)) {
      if (at < from || at >= to) continue;
      if (session.fast) total.fast += kwh;
      else {
        total.home += kwh;
        if (offpeakAt(tariff, at)) total.offpeak += kwh;
        if (tariff) total.homeCost += kwh * priceAt(tariff, at);
      }
    }
  }
  return {
    home: total.home,
    offpeak: total.offpeak,
    homeCost: tariff ? total.homeCost : null,
    fast: total.fast,
    fastCost: fastPrice === null ? null : total.fast * fastPrice,
  };
}

export async function readTariff(env: Env): Promise<Tariff | null> {
  const stored = await env.OAUTH_KV.get(TARIFF_KEY);
  if (stored === null) return null;
  try {
    return validTariff(JSON.parse(stored));
  } catch {
    return null;
  }
}
