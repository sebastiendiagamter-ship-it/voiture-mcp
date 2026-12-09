// The car's charging sessions, for the app's "Coût des recharges" card. Tesla
// keeps no history of home charging, so the owner's own watcher reports each
// session when it ends (through /watcher, with the MCP bearer token); the app
// reads them through /app/charges (session cookie + Face ID unlock), where
// the owner also sets the electricity price per kWh. Only the end time, the
// energy added and whether it was a fast (Supercharger) session are kept.

import { readBoundedBody } from "../body";
import type { Env } from "../env";

export const APP_CHARGES_PATH = "/app/charges";
const LOG_KEY = "charges:log";
const TARIFF_KEY = "charges:tariff";
export const MAX_SESSIONS = 600;
const MAX_KWH = 150;

export type ChargeSession = { end: string; kwh: number; fast: boolean };

/** A session as the watcher reports it, or null. */
export function validSession(value: unknown, now = Date.now()): ChargeSession | null {
  if (!value || typeof value !== "object") return null;
  const { end, kwh, fast } = value as { end?: unknown; kwh?: unknown; fast?: unknown };
  if (typeof end !== "string" || end.length > 40) return null;
  const when = Date.parse(end);
  if (!Number.isFinite(when) || when > now + 3_600_000 || when < now - 2 * 365 * 86_400_000) return null;
  if (typeof kwh !== "number" || !Number.isFinite(kwh) || kwh <= 0 || kwh > MAX_KWH) return null;
  return { end: new Date(when).toISOString(), kwh: Math.round(kwh * 100) / 100, fast: fast === true };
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

/** POST /app/charges: {} → { sessions, tariff }; {"tariff": 0.25} sets the
 * price per kWh in euros, {"tariff": null} clears it. */
export async function handleAppCharges(request: Request, env: Env): Promise<Response> {
  const raw = await readBoundedBody(request, 256);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { tariff?: unknown } = {};
  try {
    if (raw.byteLength) body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  if ("tariff" in body) {
    if (body.tariff === null) await env.OAUTH_KV.delete(TARIFF_KEY);
    else if (typeof body.tariff === "number" && body.tariff > 0 && body.tariff < 2)
      await env.OAUTH_KV.put(TARIFF_KEY, String(Math.round(body.tariff * 10_000) / 10_000));
    else return Response.json({ error: "bad_tariff" }, { status: 400 });
  }
  const stored = await env.OAUTH_KV.get(TARIFF_KEY);
  return Response.json({ sessions: await readSessions(env), tariff: stored === null ? null : Number(stored) });
}
