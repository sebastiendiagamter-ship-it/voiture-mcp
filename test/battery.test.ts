import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CHARGING,
  distance,
  healthByDay,
  idleLoss,
  logSample,
  readSamples,
  type Sample,
  SENTRY,
  validSample,
} from "../src/app/battery";
import { chargeTotals } from "../src/app/charges";
import { mondayMidnight, weekRecap } from "../src/app/recap";
import { handleWatcher } from "../src/app/watcher";

const BASE = "https://tesla-mcp.example";
const minutes = (iso: string) => Math.round(Date.parse(iso) / 60_000);
const watcher = (body: unknown) =>
  handleWatcher(
    new Request(`${BASE}/watcher`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
  );

describe("battery readings", () => {
  beforeEach(async () => {
    for (const key of ["battery:samples", "charges:log", "charges:tariff", "charges:fast-price", "push:prefs"])
      await env.OAUTH_KV.delete(key);
  });

  it("accepts only plausible readings", () => {
    const now = Date.parse("2026-12-09T12:00:00Z");
    const good = {
      at: "2026-12-09T11:00:00Z",
      level: 80.4,
      rangeKm: 361.26,
      odometerKm: 88120.04,
      charging: true,
      sentry: true,
    };
    expect(validSample(good, now)).toEqual([minutes("2026-12-09T11:00:00Z"), 80, 361.3, 88120, CHARGING | SENTRY]);
    expect(validSample({ ...good, level: 140 }, now)).toBeNull();
    expect(validSample({ ...good, at: "2026-11-01T11:00:00Z" }, now)).toBeNull();
    expect(validSample({ ...good, rangeKm: "loin" }, now)).toBeNull();
  });

  it("keeps each reading once, in order", async () => {
    await logSample(env, [200, 50, 220, 1000, 0]);
    await logSample(env, [100, 60, 270, 990, 0]);
    await logSample(env, [200, 51, 221, 1000, 0]);
    expect(await readSamples(env)).toEqual([
      [100, 60, 270, 990, 0],
      [200, 51, 221, 1000, 0],
    ]);
  });

  it("works out the range at 100 %, the loss while parked and the distance", () => {
    const at = (iso: string) => minutes(iso);
    const samples: Sample[] = [
      [at("2026-12-07T08:00:00Z"), 80, 360, 1000, 0],
      [at("2026-12-07T20:00:00Z"), 60, 268, 1100, 0], // drove 100 km
      [at("2026-12-08T08:00:00Z"), 59, 265, 1100, SENTRY], // parked 12 h: 1 %
      [at("2026-12-08T20:00:00Z"), 56, 250, 1100, 0], // parked 12 h with Sentry: 3 %
      [at("2026-12-08T22:00:00Z"), 70, 315, 1100, CHARGING], // charging: not counted
      [at("2026-12-09T06:00:00Z"), 90, 405, 1100, 0],
      [at("2026-12-09T09:00:00Z"), 30, 130, 1300, 0], // under 40 %: not in the health
    ];
    expect(healthByDay(samples)).toEqual([
      ["2026-12-07", 448.3],
      ["2026-12-08", 449.2],
      ["2026-12-09", 450],
    ]);
    const idle = idleLoss(samples, Date.parse("2026-12-07T00:00:00Z"), Date.parse("2026-12-10T00:00:00Z"));
    expect(idle).toEqual({ hours: 24, lost: 4, perDay: 4, sentryHours: 12, sentryLost: 3 });
    expect(distance(samples, Date.parse("2026-12-07T00:00:00Z"), Date.parse("2026-12-10T00:00:00Z"))).toBe(300);
    expect(distance(samples, Date.parse("2026-12-08T00:00:00Z"), Date.parse("2026-12-09T00:00:00Z"))).toBe(0);
    expect(distance([], 0, 1)).toBeNull();
  });

  it("finds Monday midnight in Paris, winter and summer", () => {
    expect(new Date(mondayMidnight(Date.parse("2026-12-09T12:00:00Z"))).toISOString()).toBe("2026-12-06T23:00:00.000Z");
    expect(new Date(mondayMidnight(Date.parse("2026-12-06T23:30:00Z"))).toISOString()).toBe("2026-12-06T23:00:00.000Z");
    expect(new Date(mondayMidnight(Date.parse("2026-07-12T21:00:00Z"))).toISOString()).toBe("2026-07-05T22:00:00.000Z");
  });

  it("prices home charging at the hour it went in, Paris time, and Superchargers at their price", () => {
    const tariff = {
      peak: 0.2,
      offpeak: 0.1,
      offpeakHours: [["01:30", "06:30"]] as [string, string][],
    };
    const sessions = [
      // 02:00 and 08:00 Paris time in December (UTC+1)
      {
        end: "2026-12-08T07:00:00.000Z",
        kwh: 20,
        fast: false,
        parts: [
          [minutes("2026-12-08T01:00:00Z"), 10],
          [minutes("2026-12-08T07:00:00Z"), 10],
        ] as [number, number][],
      },
      { end: "2026-12-08T12:00:00.000Z", kwh: 30, fast: true },
    ];
    const totals = chargeTotals(
      sessions,
      tariff,
      0.5,
      Date.parse("2026-12-07T00:00:00Z"),
      Date.parse("2026-12-09T00:00:00Z"),
    );
    expect(totals.home).toBe(20);
    expect(totals.offpeak).toBe(10);
    expect(totals.homeCost).toBeCloseTo(3);
    expect(totals.fast).toBe(30);
    expect(totals.fastCost).toBeCloseTo(15);
  });

  it("records the watcher's readings and gives it the last week's recap", async () => {
    const now = Date.now();
    const sample = {
      at: new Date(now).toISOString(),
      level: 70,
      rangeKm: 315,
      odometerKm: 5000,
      charging: false,
      sentry: false,
    };
    const answer = (await (await watcher({ sample })).json()) as Record<string, unknown>;
    expect(answer.recap).toBeUndefined();
    expect((await readSamples(env)).length).toBe(1);
    expect((await watcher({ sample: { ...sample, level: 300 } })).status).toBe(400);
    // With the car's position: kept as the last one seen, not in the readings.
    await watcher({
      sample: { ...sample, at: new Date(now + 60_000).toISOString(), position: { lat: 44.73, lng: -0.6 } },
    });
    expect(await env.OAUTH_KV.get("car:position", "json")).toEqual({
      lat: 44.73,
      lng: -0.6,
      at: Math.round((now + 60_000) / 60_000) * 60_000,
    });
    expect(JSON.stringify(await readSamples(env))).not.toContain("44.73");
    await env.OAUTH_KV.delete("car:position");

    const to = mondayMidnight(now);
    const from = to - 7 * 86_400_000;
    await env.OAUTH_KV.put(
      "battery:samples",
      JSON.stringify([
        [Math.round((from - 3_600_000) / 60_000), 80, 360, 4000, 0],
        [Math.round((from + 86_400_000) / 60_000), 60, 270, 4200, 0],
        [Math.round((to - 3_600_000) / 60_000), 70, 315, 4412, 0],
      ]),
    );
    await env.OAUTH_KV.put("charges:tariff", JSON.stringify({ price: 0.2 }));
    await env.OAUTH_KV.put(
      "charges:log",
      JSON.stringify([{ end: new Date(from + 2 * 86_400_000).toISOString(), kwh: 40, fast: false }]),
    );
    const recap = await weekRecap(env, now);
    expect(recap?.title).toMatch(/^Récap du /);
    expect(recap?.body).toContain("412 km");
    expect(recap?.body).toContain("40 kWh à la maison (8,00");
    expect(((await (await watcher({ recap: true })).json()) as { recap: unknown }).recap).toEqual(recap);

    await env.OAUTH_KV.delete("battery:samples");
    await env.OAUTH_KV.delete("charges:log");
    expect(await weekRecap(env, now)).toBeNull();
  });
});
