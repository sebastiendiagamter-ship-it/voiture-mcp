// /app/bilan: the month's summary for the shareable picture the app draws
// (kilometres, electricity and its cost, the petrol it replaced, CO₂ avoided
// while driving, off-peak share), and the lines of text the owner puts on
// it. The picture itself is drawn on the phone; its bottom band is an
// image the owner uploads (/app/photo?vue=bandeau), kept in OAUTH_KV and never
// in this public repository.
//
// CO₂ avoided, while driving only (not the making of either car): the petrol
// the same kilometres would have burnt (the owner's L/100 km, at ADEME's
// 2.28 kg CO₂ a litre) less the electricity charged (ADEME Base Empreinte,
// French average mix 2024: 51.9 g CO₂e a kWh).
//
// POST {} answers the last full month; {"mois": "2026-11"} another one;
// {"brand": {"line1", "line2", "zone"}} saves the two lines at the bottom and
// the area of the trips ("en Gironde"). The caller has already
// checked the session cookie and the Face ID unlock token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { distance, readSamples } from "./battery";
import { chargeTotals, readFastPrice, readFuel, readSessions, readTariff } from "./charges";
import { monthStart } from "./widget";

export const APP_BILAN_PATH = "/app/bilan";
const BRAND_KEY = "bilan:brand";
const PETROL_KG_PER_L = 2.28;
const GRID_KG_PER_KWH = 0.0519;
const MAX_LINE = 40;

export type Bilan = {
  month: string;
  label: string;
  km: number | null;
  kwh: number;
  cost: number | null;
  petrol: number | null;
  co2Kg: number | null;
  offpeakPct: number | null;
};
export type Brand = { line1: string; line2: string; zone: string };

const MONTH_YEAR = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", month: "long", year: "numeric" });
const PARIS_MONTH = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit" });

/** "2026-11" for a moment, in Paris. */
export const monthKey = (ms: number) => PARIS_MONTH.format(new Date(ms)).slice(0, 7);

/** The first instant of a "YYYY-MM" month in Paris, or null. */
function startOf(month: string): number | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return null;
  const mm = Number(m[2]);
  if (mm < 1 || mm > 12) return null;
  return monthStart(Date.UTC(Number(m[1]), mm - 1, 15));
}

/** The month before this one ("2026-11" in December 2026). */
export const lastMonth = (now = Date.now()) => monthKey(monthStart(now) - 86_400_000);

export async function monthBilan(env: Env, month: string, now = Date.now()): Promise<Bilan | null> {
  const from = startOf(month);
  if (from === null || from > now) return null;
  const next = startOf(monthKey(from + 40 * 86_400_000)) ?? now;
  const to = Math.min(next, now + 1);
  const [sessions, tariff, fastPrice, samples, fuel] = await Promise.all([
    readSessions(env),
    readTariff(env),
    readFastPrice(env),
    readSamples(env),
    readFuel(env),
  ]);
  const totals = chargeTotals(sessions, tariff, fastPrice, from, to);
  const cost = totals.homeCost === null ? null : totals.homeCost + (totals.fastCost ?? 0);
  const kwh = totals.home + totals.fast;
  const km = distance(samples, from, to - 1);
  const litres = km === null ? null : (km * fuel.per100) / 100;
  const name = MONTH_YEAR.format(new Date(from + 86_400_000));
  return {
    month,
    label: name.charAt(0).toUpperCase() + name.slice(1),
    km,
    kwh: Math.round(kwh * 10) / 10,
    cost: cost === null ? null : Math.round(cost * 100) / 100,
    petrol: litres === null ? null : Math.round(litres * fuel.price * 100) / 100,
    co2Kg: litres === null ? null : Math.max(0, Math.round(litres * PETROL_KG_PER_L - kwh * GRID_KG_PER_KWH)),
    offpeakPct:
      tariff && "offpeakHours" in tariff && totals.home > 0 ? Math.round((totals.offpeak / totals.home) * 100) : null,
  };
}

export async function readBrand(env: Env): Promise<Brand> {
  const kept = (await env.OAUTH_KV.get(BRAND_KEY, "json")) as Partial<Brand> | null;
  return { line1: kept?.line1 ?? "", line2: kept?.line2 ?? "", zone: kept?.zone ?? "" };
}

const cleanLine = (value: unknown) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_LINE) : null;

export async function handleAppBilan(request: Request, env: Env, now = Date.now()): Promise<Response> {
  const raw = await readBoundedBody(request, 1_024);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { mois?: unknown; brand?: unknown } = {};
  try {
    if (raw.byteLength) body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  if (body.brand !== undefined) {
    const asked = (body.brand ?? {}) as Record<string, unknown>;
    const line1 = cleanLine(asked.line1);
    const line2 = cleanLine(asked.line2);
    const zone = asked.zone === undefined ? "" : cleanLine(asked.zone);
    if (line1 === null || line2 === null || zone === null)
      return Response.json({ error: "bad_brand" }, { status: 400 });
    await env.OAUTH_KV.put(BRAND_KEY, JSON.stringify({ line1, line2, zone }));
  }
  const month = typeof body.mois === "string" ? body.mois : lastMonth(now);
  const bilan = await monthBilan(env, month, now);
  if (!bilan) return Response.json({ error: "bad_month" }, { status: 400 });
  return Response.json({ bilan, brand: await readBrand(env), current: monthKey(now) });
}
