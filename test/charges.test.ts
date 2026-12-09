import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAppCharges, logCharge, MAX_SESSIONS, readSessions, validSession } from "../src/app/charges";
import { handleWatcher } from "../src/app/watcher";

const BASE = "https://tesla-mcp.example";
const post = (handler: typeof handleAppCharges, body: unknown) =>
  handler(
    new Request(`${BASE}/x`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
  );

describe("charging sessions", () => {
  beforeEach(async () => {
    for (const key of ["charges:log", "charges:tariff", "push:prefs"]) await env.OAUTH_KV.delete(key);
  });

  it("accepts only plausible sessions", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    expect(validSession({ end: "2026-12-09T06:30:00Z", kwh: 28.367, fast: false }, now)).toEqual({
      end: "2026-12-09T06:30:00.000Z",
      kwh: 28.37,
      fast: false,
    });
    expect(validSession({ end: "2026-12-09T06:30:00Z", kwh: 0 }, now)).toBeNull();
    expect(validSession({ end: "2026-12-09T06:30:00Z", kwh: 500 }, now)).toBeNull();
    expect(validSession({ end: "pas une date", kwh: 10 }, now)).toBeNull();
    expect(validSession({ end: "2026-12-10T12:00:00Z", kwh: 10 }, now)).toBeNull();
    expect(validSession({ end: "2026-12-09T06:30:00Z", kwh: 30, fast: true }, now)?.fast).toBe(true);
  });

  it("keeps each session once, in order, and only the latest ones", async () => {
    await logCharge(env, { end: "2026-12-09T06:30:00.000Z", kwh: 20, fast: false });
    await logCharge(env, { end: "2026-12-01T06:30:00.000Z", kwh: 10, fast: true });
    await logCharge(env, { end: "2026-12-09T06:30:00.000Z", kwh: 21, fast: false });
    expect(await readSessions(env)).toEqual([
      { end: "2026-12-01T06:30:00.000Z", kwh: 10, fast: true },
      { end: "2026-12-09T06:30:00.000Z", kwh: 21, fast: false },
    ]);
    const many = Array.from({ length: MAX_SESSIONS + 5 }, (_, i) => ({
      end: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
      kwh: 1,
      fast: false,
    }));
    await env.OAUTH_KV.put("charges:log", JSON.stringify(many.slice(0, -1)));
    await logCharge(env, many.at(-1) as (typeof many)[number]);
    const kept = await readSessions(env);
    expect(kept).toHaveLength(MAX_SESSIONS);
    expect(kept.at(-1)?.end).toBe(many.at(-1)?.end);
  });

  it("lets the app read the sessions and set the price per kWh", async () => {
    await logCharge(env, { end: "2026-12-09T06:30:00.000Z", kwh: 20, fast: false });
    expect(await (await post(handleAppCharges, undefined)).json()).toEqual({
      sessions: [{ end: "2026-12-09T06:30:00.000Z", kwh: 20, fast: false }],
      tariff: null,
    });
    expect(((await (await post(handleAppCharges, { tariff: 0.2516 })).json()) as { tariff: number }).tariff).toBe(
      0.2516,
    );
    expect((await post(handleAppCharges, { tariff: 5 })).status).toBe(400);
    expect((await post(handleAppCharges, { tariff: "cher" })).status).toBe(400);
    expect(((await (await post(handleAppCharges, { tariff: null })).json()) as { tariff: null }).tariff).toBeNull();
  });

  it("gives the watcher the departure choice and the agenda, and records its sessions", async () => {
    const first = (await (await post(handleWatcher, {})).json()) as Record<string, unknown>;
    expect(first).toEqual({ logged: false, departure: false, events: [] });
    await env.OAUTH_KV.put("push:prefs", JSON.stringify({ departure: true }));
    const answer = (await (
      await post(handleWatcher, { charge: { end: new Date().toISOString(), kwh: 12.5, fast: false } })
    ).json()) as Record<string, unknown>;
    expect(answer.logged).toBe(true);
    expect(answer.departure).toBe(true);
    expect((await readSessions(env))[0]?.kwh).toBe(12.5);
    expect((await post(handleWatcher, { charge: { end: "hier", kwh: 3 } })).status).toBe(400);
  });

  it("keeps both routes behind their credentials", async () => {
    for (const path of ["/watcher", "/app/charges"]) {
      const response = await SELF.fetch(`${BASE}${path}`, { method: "POST", body: "{}" });
      expect([401, 403]).toContain(response.status);
    }
  });
});
