import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAppBilan, lastMonth, monthBilan, monthKey } from "../src/app/bilan";
import { handleWatcher } from "../src/app/watcher";

const BASE = "https://tesla-mcp.example";
const post = (body: unknown, now: number) =>
  handleAppBilan(new Request(`${BASE}/app/bilan`, { method: "POST", body: JSON.stringify(body) }), env, now);
const min = (iso: string) => Math.round(Date.parse(iso) / 60_000);

describe("month's summary", () => {
  beforeEach(async () => {
    for (const key of [
      "charges:log",
      "charges:tariff",
      "charges:fuel",
      "battery:samples",
      "bilan:brand",
      "car:position",
    ])
      await env.OAUTH_KV.delete(key);
  });

  it("names months in Paris", () => {
    expect(monthKey(Date.parse("2026-11-30T23:30:00Z"))).toBe("2026-12");
    expect(lastMonth(Date.parse("2026-12-10T12:00:00Z"))).toBe("2026-11");
    expect(lastMonth(Date.parse("2027-01-01T08:00:00Z"))).toBe("2026-12");
  });

  it("adds up the month: kilometres, electricity, petrol it replaced, CO₂ avoided", async () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    await env.OAUTH_KV.put(
      "battery:samples",
      JSON.stringify([
        [min("2026-10-31T20:00:00Z"), 80, 360, 10_000, 0],
        [min("2026-11-15T12:00:00Z"), 60, 270, 10_600, 0],
        [min("2026-11-30T20:00:00Z"), 70, 315, 11_000, 0],
        [min("2026-12-05T12:00:00Z"), 70, 315, 11_300, 0],
      ]),
    );
    await env.OAUTH_KV.put(
      "charges:log",
      JSON.stringify([
        { end: "2026-11-10T05:00:00.000Z", kwh: 100, fast: false },
        { end: "2026-11-20T05:00:00.000Z", kwh: 80, fast: false },
        { end: "2026-12-02T05:00:00.000Z", kwh: 50, fast: false },
      ]),
    );
    await env.OAUTH_KV.put("charges:tariff", JSON.stringify({ price: 0.2 }));
    const bilan = await monthBilan(env, "2026-11", now);
    // 1 000 km at 6,5 L/100 km: 65 L, 117 € of petrol, 148,2 kg of CO₂, less 180 kWh × 51,9 g.
    expect(bilan).toEqual({
      month: "2026-11",
      label: "Novembre 2026",
      km: 1000,
      kwh: 180,
      cost: 36,
      petrol: 117,
      co2Kg: 139,
      offpeakPct: null,
    });
    expect(await monthBilan(env, "2027-01", now)).toBeNull();
    expect(await monthBilan(env, "2026-13", now)).toBeNull();

    const answer = (await (await post({}, now)).json()) as { bilan: { month: string }; brand: unknown };
    expect(answer.bilan.month).toBe("2026-11");
    expect(answer.brand).toEqual({ line1: "", line2: "", zone: "" });
    const saved = (await (
      await post({ brand: { line1: "  Mon   agence ", line2: "05 00" }, mois: "2026-12" }, now)
    ).json()) as {
      bilan: { month: string };
      brand: unknown;
    };
    expect(saved.brand).toEqual({ line1: "Mon agence", line2: "05 00", zone: "" });
    expect(saved.bilan.month).toBe("2026-12");
    expect((await post({ brand: { line1: 3 } }, now)).status).toBe(400);

    const watcher = (await (
      await handleWatcher(new Request(`${BASE}/watcher`, { method: "POST", body: '{"bilan": true}' }), env)
    ).json()) as { bilan?: { month: string } };
    expect(watcher.bilan?.month).toBe(lastMonth());
  });
});
