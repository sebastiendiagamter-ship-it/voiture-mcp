import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { AgendaEvent } from "../src/app/agenda";
import {
  carAtHome,
  dayEvents,
  monthStart,
  parkedSince,
  tomorrowPlan,
  town,
  widgetAlerts,
  widgetClimate,
  widgetDay,
  widgetMonth,
  widgetParking,
} from "../src/app/widget";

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
    for (const prefix of ["widget:", "geo:", "rev:", "car:", "charges:", "battery:", "app:home-address"])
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
      next: { at: "2026-12-10T08:00:00.000Z", minutes: 25 },
    });
    // Kept for six hours: the router is not asked again.
    await widgetDay(withScript, { level: 80, rangeKm: 360 }, fetcher, async () => {}, now);
    expect(routed).toBe(1);
    // The evening before: tomorrow's appointments, the same plan kept.
    const eve = Date.parse("2026-12-09T19:00:00Z");
    expect(await tomorrowPlan(withScript, fetcher, async () => {}, eve)).toEqual({ count: 2, km: 232 });
    expect(routed).toBe(1);
    expect(await tomorrowPlan(withScript, fetcher, async () => {}, now)).toBeNull();
    // At home when the last position seen is within 250 m of the address.
    expect(await carAtHome(withScript, fetcher, async () => {})).toBeNull();
    await env.OAUTH_KV.put("car:position", JSON.stringify({ lat: 44.801, lng: -0.6, at: now }));
    expect(await carAtHome(withScript, fetcher, async () => {})).toBe(true);
    await env.OAUTH_KV.put("car:position", JSON.stringify({ lat: 44.83, lng: -0.6, at: now }));
    expect(await carAtHome(withScript, fetcher, async () => {})).toBe(false);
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

  it("says when to start the climate before the next appointment", () => {
    const now = Date.parse("2026-12-10T16:00:00Z"); // 17:00 in Paris
    const next = { at: "2026-12-10T18:00:00Z", minutes: 25 };
    expect(widgetClimate({ outside_temp: 5.6, inside_temp: 9.2 }, next, now)).toEqual({
      outsideC: 6,
      insideC: 9,
      on: false,
      advice: "Préchauffer à 18:20",
    });
    expect(widgetClimate({ outside_temp: 14 }, next, now).advice).toBeNull();
    expect(widgetClimate({ outside_temp: 30 }, next, now).advice).toBe("Rafraîchir à 18:20");
    expect(widgetClimate({ outside_temp: 2, is_climate_on: true }, next, now)).toMatchObject({
      on: true,
      advice: null,
    });
    expect(widgetClimate({ outside_temp: 2 }, next, Date.parse("2026-12-10T17:25:00Z")).advice).toBe(
      "Préchauffer maintenant",
    );
    const tomorrow = { at: "2026-12-11T07:30:00Z", minutes: 20 };
    expect(widgetClimate({ outside_temp: 2 }, tomorrow, Date.parse("2026-12-10T20:00:00Z")).advice).toBe(
      "Préchauffer demain à 07:55",
    );
    expect(widgetClimate({ outside_temp: 2 }, null, now).advice).toBeNull();
  });

  it("finds since when the car is parked", () => {
    const now = Date.parse("2026-12-10T08:00:00Z");
    const min = (iso: string) => Math.round(Date.parse(iso) / 60_000);
    const samples: [number, number, number, number, number][] = [
      [min("2026-12-09T15:00:00Z"), 90, 400, 1000, 0],
      [min("2026-12-09T17:12:00Z"), 80, 360, 1042.3, 0],
      [min("2026-12-09T22:00:00Z"), 80, 360, 1042.3, 1],
    ];
    expect(parkedSince(samples, 1042.4, now)).toBe("hier 18:12");
    expect(parkedSince(samples, 1060, now)).toBeNull();
    expect(parkedSince(samples.slice(1), 1042.3, now)).toBeNull();
  });

  it("names where the car is parked: home, or the town", async () => {
    await env.OAUTH_KV.put("app:home-address", JSON.stringify({ address: "Léognan", placeId: "" }));
    let reverse = 0;
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/search") return Response.json([{ lat: "44.7290", lon: "-0.6010" }]);
      reverse += 1;
      return Response.json({ address: { town: "Talence", postcode: "33400" } });
    }) as typeof fetch;
    const wait = async () => {};
    expect(
      await widgetParking(env, { latitude: 44.7301, longitude: -0.6003 }, { sentry_mode: false }, null, fetcher, wait),
    ).toEqual({ moving: false, speedKmh: null, place: "À la maison", since: null, seen: null, sentry: false });
    const away = { latitude: 44.8077, longitude: -0.5886 };
    expect(await widgetParking(env, away, { sentry_mode: true }, null, fetcher, wait)).toMatchObject({
      place: "Talence",
      sentry: true,
    });
    await widgetParking(env, away, {}, null, fetcher, wait);
    expect(reverse).toBe(1);
    // Asleep, no position: the last one seen, and when.
    const later = Date.parse("2026-12-10T10:00:00Z");
    await env.OAUTH_KV.put(
      "car:position",
      JSON.stringify({ ...{ lat: 44.8077, lng: -0.5886 }, at: later - 3_600_000 }),
    );
    expect(await widgetParking(env, {}, {}, null, fetcher, wait, later)).toMatchObject({
      place: "Talence",
      since: null,
      seen: "10:00",
    });
    // Seen after the car stopped there: since when it is parked.
    const min = (ms: number) => Math.round(ms / 60_000);
    await env.OAUTH_KV.put(
      "battery:samples",
      JSON.stringify([
        [min(later - 3 * 3_600_000), 80, 360, 1000, 0],
        [min(later - 2 * 3_600_000), 78, 350, 1020, 0],
      ]),
    );
    expect(await widgetParking(env, {}, {}, 1020, fetcher, wait, later)).toMatchObject({
      place: "Talence",
      since: "09:00",
      seen: null,
    });
    expect(await widgetParking(env, { shift_state: "D", speed: 50 }, {}, null, fetcher, wait)).toMatchObject({
      moving: true,
      speedKmh: 80,
    });
  });
});
