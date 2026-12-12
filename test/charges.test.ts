import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  handleAppCharges,
  logCharge,
  MAX_SESSIONS,
  readFuel,
  readSessions,
  refreshFuelAverage,
  validSession,
  validTariff,
} from "../src/app/charges";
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
    for (const key of [
      "charges:log",
      "charges:tariff",
      "charges:fast-price",
      "charges:fuel",
      "charges:fuel-average",
      "car:position",
      "push:prefs",
    ])
      await env.OAUTH_KV.delete(key);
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

  it("keeps the start and the energy added between readings", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    const minutes = (iso: string) => Math.round(Date.parse(iso) / 60_000);
    const session = validSession(
      {
        end: "2026-12-09T06:30:00Z",
        kwh: 10,
        start: "2026-12-09T01:30:00Z",
        parts: [
          [minutes("2026-12-09T02:00:00Z"), 4.0004],
          [minutes("2026-12-09T05:00:00Z"), 6],
        ],
      },
      now,
    );
    expect(session).toMatchObject({
      start: "2026-12-09T01:30:00.000Z",
      parts: [
        [minutes("2026-12-09T02:00:00Z"), 4],
        [minutes("2026-12-09T05:00:00Z"), 6],
      ],
    });
    expect(validSession({ end: "2026-12-09T06:30:00Z", kwh: 10, start: "2026-12-09T07:00:00Z" }, now)).toBeNull();
    expect(validSession({ end: "2026-12-09T06:30:00Z", kwh: 10, parts: [["hier", 3]] }, now)).toBeNull();
    expect(validTariff(0.25)).toEqual({ price: 0.25 });
    expect(validTariff({ peak: 0.2, offpeak: 0.1, offpeakHours: [] })).toBeNull();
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
      fastPrice: null,
      fuel: { price: 1.8, per100: 6.5, auto: true, average: null },
    });
    expect(
      (
        (await (await post(handleAppCharges, { fuel: { price: 1.75, per100: 6, auto: false } })).json()) as {
          fuel: unknown;
        }
      ).fuel,
    ).toEqual({ price: 1.75, per100: 6, auto: false, average: null });
    expect((await post(handleAppCharges, { fuel: { price: 9, per100: 6 } })).status).toBe(400);
    expect(((await (await post(handleAppCharges, { fuel: null })).json()) as { fuel: unknown }).fuel).toEqual({
      price: 1.8,
      per100: 6.5,
      auto: true,
      average: null,
    });
    expect(
      ((await (await post(handleAppCharges, { fastPrice: 0.45 })).json()) as { fastPrice: unknown }).fastPrice,
    ).toBe(0.45);
    expect((await post(handleAppCharges, { fastPrice: 9 })).status).toBe(400);
    expect(
      ((await (await post(handleAppCharges, { fastPrice: null })).json()) as { fastPrice: unknown }).fastPrice,
    ).toBeNull();
    expect(((await (await post(handleAppCharges, { tariff: 0.2516 })).json()) as { tariff: unknown }).tariff).toEqual({
      price: 0.2516,
    });
    const hours = {
      peak: 0.1658,
      offpeak: 0.1289,
      offpeakHours: [
        ["01:30", "06:30"],
        ["14:00", "17:00"],
      ],
    };
    expect(((await (await post(handleAppCharges, { tariff: hours })).json()) as { tariff: unknown }).tariff).toEqual(
      hours,
    );
    expect((await post(handleAppCharges, { tariff: { ...hours, offpeakHours: [["25:00", "06:30"]] } })).status).toBe(
      400,
    );
    expect((await post(handleAppCharges, { tariff: 5 })).status).toBe(400);
    expect((await post(handleAppCharges, { tariff: "cher" })).status).toBe(400);
    expect(((await (await post(handleAppCharges, { tariff: null })).json()) as { tariff: null }).tariff).toBeNull();
  });

  it("gives the watcher the departure choice and the agenda, and records its sessions", async () => {
    const first = (await (await post(handleWatcher, {})).json()) as Record<string, unknown>;
    expect(first).toEqual({ logged: false, departure: false, nav: true, navPerso: true, events: [] });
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
    for (const path of ["/watcher", "/app/charges", "/app/battery"]) {
      const response = await SELF.fetch(`${BASE}${path}`, { method: "POST", body: "{}" });
      expect([401, 403]).toContain(response.status);
    }
  });

  it("uses the average price of the stations around the car, refreshed twice a day", async () => {
    await env.OAUTH_KV.put("car:position", JSON.stringify({ lat: 44.73, lng: -0.6, at: Date.now() }));
    const asked: URL[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      asked.push(url);
      if (url.searchParams.get("select")?.includes("e10_prix"))
        return Response.json({ results: [{ price: 1.7894, stations: 112 }] });
      return Response.json({ results: [] });
    }) as typeof fetch;
    const now = Date.parse("2026-12-12T08:00:00Z");
    const average = await refreshFuelAverage(env, fetcher, now);
    expect(average).toEqual({ price: 1.789, fuel: "SP95-E10", stations: 112, at: "2026-12-12T08:00:00.000Z", km: 30 });
    expect(asked[0]?.searchParams.get("where")).toBe(
      "within_distance(geom, geom'POINT(-0.6 44.73)', 30km) and e10_prix is not null",
    );
    // Kept: no new request within 12 hours.
    await refreshFuelAverage(env, fetcher, now + 3_600_000);
    expect(asked).toHaveLength(1);
    await post(handleAppCharges, { fuel: { price: 1.92, per100: 6.5 } });
    expect((await readFuel(env)).price).toBe(1.789);
    await post(handleAppCharges, { fuel: { price: 1.92, per100: 6.5, auto: false } });
    expect((await readFuel(env)).price).toBe(1.92);
  });
});
