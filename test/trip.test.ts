import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { nextTrip, todayRound } from "../src/app/trip";

const withScript = { ...env, AGENDA_URL: "https://script.google.com/macros/s/test/exec", AGENDA_KEY: "cle" };
const EVENTS = [
  { title: "BNI", start: "2026-12-10T08:00:00Z", end: "2026-12-10T09:00:00Z", place: "Eysines" },
  { title: "DPE", start: "2026-12-10T10:30:00Z", end: "2026-12-10T12:00:00Z", place: "Soulac-sur-Mer" },
  { title: "Amiante", start: "2026-12-11T08:00:00Z", end: "2026-12-11T09:00:00Z", place: "Pessac" },
  { title: "Dîner", start: "2026-12-10T18:00:00Z", end: "2026-12-10T20:00:00Z", place: "Talence", personal: true },
];

function fake(trafficMinutes: number | null) {
  const calls = { route: 0, traffic: 0 };
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "script.google.com") {
      if (url.searchParams.has("trajet")) {
        calls.traffic += 1;
        return trafficMinutes === null
          ? Response.json({ ok: false, error: "inconnu" })
          : Response.json({ ok: true, legs: [{ minutes: trafficMinutes, km: 21, traffic: true }] });
      }
      return Response.json({ ok: true, events: EVENTS });
    }
    if (url.hostname === "nominatim.openstreetmap.org")
      return Response.json([
        url.searchParams.get("q") === "Eysines" ? { lat: "44.884", lon: "-0.65" } : { lat: "44.80", lon: "-0.60" },
      ]);
    calls.route += 1;
    return Response.json({
      routes: [{ legs: [1, 2, 3, 4].map(() => ({ duration: 1500, distance: 20_000 })) }],
    });
  }) as typeof fetch;
  return { fetcher, calls };
}
const wait = async () => {};

describe("trips for the watcher", () => {
  beforeEach(async () => {
    for (const prefix of ["trip:", "widget:", "geo:", "car:", "app:home"]) {
      const listed = await env.OAUTH_KV.list({ prefix });
      for (const key of listed.keys) await env.OAUTH_KV.delete(key.name);
    }
  });

  it("finds the next appointment and the drive to it from the car, with the traffic", async () => {
    await env.OAUTH_KV.put("app:home-address", JSON.stringify({ address: "Léognan", placeId: "" }));
    await env.OAUTH_KV.put("car:position", JSON.stringify({ lat: 44.73, lng: -0.6, at: 0 }));
    const { fetcher, calls } = fake(27);
    const now = Date.parse("2026-12-10T07:00:00Z");
    expect(await nextTrip(withScript, fetcher, wait, now)).toEqual({
      title: "BNI",
      place: "Eysines",
      start: "2026-12-10T08:00:00.000Z",
      minutes: 27,
      traffic: true,
      here: false,
      personal: false,
    });
    // Kept ten minutes: no second call to the script for the same trip.
    await nextTrip(withScript, fetcher, wait, now);
    expect(calls.traffic).toBe(1);
    // Nothing in the next three hours.
    expect(await nextTrip(withScript, fetcher, wait, Date.parse("2026-12-10T12:30:00Z"))).toBeNull();
  });

  it("falls back on the drive without traffic, and knows when the car is there", async () => {
    await env.OAUTH_KV.put("car:position", JSON.stringify({ lat: 44.8841, lng: -0.6502, at: 0 }));
    const { fetcher } = fake(null);
    const trip = await nextTrip(withScript, fetcher, wait, Date.parse("2026-12-10T07:30:00Z"));
    expect(trip).toMatchObject({ minutes: 25, traffic: false, here: true });
  });

  it("sums up today's round", async () => {
    await env.OAUTH_KV.put("app:home-address", JSON.stringify({ address: "Léognan", placeId: "" }));
    const { fetcher } = fake(null);
    expect(await todayRound(withScript, fetcher, wait, Date.parse("2026-12-10T06:00:00Z"))).toEqual({
      count: 2,
      km: 60,
      first: { title: "BNI", place: "Eysines", start: "2026-12-10T08:00:00.000Z" },
      minutes: 25,
    });
    expect(await todayRound(withScript, fetcher, wait, Date.parse("2026-12-10T13:00:00Z"))).toBeNull();
    // Personal appointments apart.
    const perso = await todayRound(withScript, fetcher, wait, Date.parse("2026-12-10T06:00:00Z"), undefined, true);
    expect(perso).toMatchObject({ count: 1, first: { title: "Dîner", place: "Talence" } });
    const evening = Date.parse("2026-12-10T16:00:00Z");
    expect(await nextTrip(withScript, fetcher, wait, evening)).toMatchObject({ title: "Dîner", personal: true });
    expect(await nextTrip(withScript, fetcher, wait, evening, undefined, { pro: true, perso: false })).toBeNull();
  });
});
