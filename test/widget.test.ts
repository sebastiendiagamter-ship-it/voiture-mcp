import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { AgendaEvent } from "../src/app/agenda";
import { dayEvents, monthStart, town, widgetAlerts, widgetDay, widgetMonth } from "../src/app/widget";

const event = (start: string, end: string, place: string, extra: Partial<AgendaEvent> = {}): AgendaEvent => ({
  title: "RDV",
  start,
  end,
  allDay: false,
  place,
  calendar: "Pro",
  personal: false,
  placeId: "",
  ...extra,
});

describe("widget extras", () => {
  beforeEach(async () => {
    for (const prefix of ["widget:", "geo:", "charges:", "battery:", "app:home-address"])
      for (const key of (await env.OAUTH_KV.list({ prefix })).keys) await env.OAUTH_KV.delete(key.name);
  });

  it("names the town of an address", () => {
    expect(town("2 Rue du 4 Septembre, 33780, SOULAC SUR MER")).toBe("Soulac sur Mer");
    expect(town("Coworking The Place TO - Eysines La Gravade; 144 avenue du Médoc; 33320 EYSINES")).toBe("Eysines");
    expect(town("12 rue Sainte-Catherine, 33000 Bordeaux")).toBe("Bordeaux");
    expect(town("Restaurant le Gavinies")).toBe("Restaurant le Gavinies");
  });

  it("plans today's appointments still to come, else tomorrow's", () => {
    const now = Date.parse("2026-12-10T09:30:00Z"); // 10:30 in Paris
    const events = [
      event("2026-12-10T07:00:00Z", "2026-12-10T08:00:00Z", "Pessac"),
      event("2026-12-10T10:30:00Z", "2026-12-10T11:30:00Z", "Soulac"),
      event("2026-12-10T12:00:00Z", "2026-12-10T13:00:00Z", "", { title: "Sans lieu" }),
      event("2026-12-11T08:00:00Z", "2026-12-11T09:00:00Z", "Mérignac"),
    ];
    expect(dayEvents(events, now)).toMatchObject({ label: "Aujourd'hui", events: [{ place: "Soulac" }] });
    expect(dayEvents(events, Date.parse("2026-12-10T15:00:00Z"))).toMatchObject({
      label: "Demain",
      events: [{ place: "Mérignac" }],
    });
  });

  it("works out the day's kilometres and the battery left on return", async () => {
    await env.OAUTH_KV.put("app:home-address", JSON.stringify({ address: "Léognan", placeId: "" }));
    const withScript = { ...env, AGENDA_URL: "https://script.google.com/macros/s/test/exec", AGENDA_KEY: "cle" };
    const now = Date.parse("2026-12-10T07:00:00Z");
    let routed = 0;
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "script.google.com")
        return Response.json({
          ok: true,
          events: [
            {
              title: "BNI",
              start: "2026-12-10T08:00:00Z",
              end: "2026-12-10T09:00:00Z",
              place: "144 avenue du Médoc, 33320 Eysines",
            },
            {
              title: "DPE",
              start: "2026-12-10T10:30:00Z",
              end: "2026-12-10T12:00:00Z",
              place: "2 Rue du 4 Septembre, 33780 Soulac-sur-Mer",
            },
          ],
        });
      if (url.hostname === "nominatim.openstreetmap.org") return Response.json([{ lat: "44.8", lon: "-0.6" }]);
      routed += 1;
      return Response.json({
        routes: [
          {
            legs: [
              { duration: 1500, distance: 20_000 },
              { duration: 6000, distance: 100_000 },
              { duration: 6000, distance: 112_400 },
            ],
          },
        ],
      });
    }) as typeof fetch;
    const day = await widgetDay(withScript, { level: 80, rangeKm: 360 }, fetcher, async () => {}, now);
    expect(day).toEqual({
      label: "Aujourd'hui",
      count: 2,
      stops: [
        { time: "09:00", place: "Eysines" },
        { time: "11:30", place: "Soulac-sur-Mer" },
      ],
      km: 232,
      returnLevel: 28,
    });
    // Kept for six hours: the router is not asked again.
    await widgetDay(withScript, { level: 80, rangeKm: 360 }, fetcher, async () => {}, now);
    expect(routed).toBe(1);
  });

  it("adds up the month: charging cost, kilometres and the petrol equivalent", async () => {
    const now = Date.parse("2026-12-10T08:00:00Z");
    const from = monthStart(now);
    expect(new Date(from).toISOString()).toBe("2026-11-30T23:00:00.000Z");
    await env.OAUTH_KV.put("charges:tariff", JSON.stringify({ price: 0.2 }));
    await env.OAUTH_KV.put("charges:fast-price", "0.5");
    await env.OAUTH_KV.put(
      "charges:log",
      JSON.stringify([
        { end: "2026-11-28T06:00:00.000Z", kwh: 30, fast: false },
        { end: "2026-12-05T06:00:00.000Z", kwh: 40, fast: false },
        { end: "2026-12-06T12:00:00.000Z", kwh: 20, fast: true },
      ]),
    );
    await env.OAUTH_KV.put(
      "battery:samples",
      JSON.stringify([
        [Math.round((from - 3_600_000) / 60_000), 80, 360, 10_000, 0],
        [Math.round((now - 3_600_000) / 60_000), 60, 270, 10_500, 0],
      ]),
    );
    expect(await widgetMonth(env, now)).toEqual({
      label: "Décembre",
      cost: 18,
      kwh: 60,
      offpeakPct: null,
      km: 500,
      petrol: 58.5,
    });
  });

  it("lists what needs a look", () => {
    expect(
      widgetAlerts(
        {
          tpms_pressure_rl: 2.55,
          tpms_rcp_rear_value: 2.9,
          tpms_pressure_fl: 2.9,
          tpms_rcp_front_value: 2.9,
          software_update: { status: "available", version: "2026.44.1" },
          rt: 1,
          df: 0,
          locked: false,
        },
        { battery_level: 15, charging_state: "Disconnected" },
      ),
    ).toEqual([
      "Pneu arrière gauche bas : 2,6 bar (conseillé 2,9)",
      "Mise à jour 2026.44.1 disponible",
      "Coffre ouvert",
      "Voiture déverrouillée",
      "Batterie basse : 15 %",
    ]);
    expect(
      widgetAlerts(
        { software_update: { status: "" }, locked: true },
        { battery_level: 15, charging_state: "Charging" },
      ),
    ).toEqual([]);
    const allFour = Object.fromEntries(
      ["fl", "fr", "rl", "rr"].flatMap((wheel) => [
        [`tpms_pressure_${wheel}`, wheel === "rl" ? 2.625 : 2.75],
        [`tpms_soft_warning_${wheel}`, true],
      ]),
    );
    expect(widgetAlerts({ ...allFour, locked: true }, {})).toEqual(["Les 4 pneus à regonfler : 2,6 à 2,8 bar"]);
  });
});
