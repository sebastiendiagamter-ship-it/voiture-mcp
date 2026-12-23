import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAppRoute, MAX_POINTS, readPoint } from "../src/app/route";

const ask = (points: unknown, fetcher: typeof fetch) =>
  handleAppRoute(
    new Request("https://tesla-mcp.example/app/route", { method: "POST", body: JSON.stringify({ points }) }),
    env,
    fetcher,
    async () => {},
  );

/** Nominatim knows « Bordeaux » and « Pessac »; OSRM answers 10 min / 8.2 km a leg. */
function fakeServices() {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.hostname);
    if (url.hostname === "nominatim.openstreetmap.org") {
      const q = url.searchParams.get("q") ?? "";
      const known: Record<string, [string, string]> = { Bordeaux: ["44.84", "-0.58"], Pessac: ["44.80", "-0.63"] };
      return Response.json(known[q] ? [{ lat: known[q][0], lon: known[q][1] }] : []);
    }
    const stops = url.pathname.split("/").pop()?.split(";") ?? [];
    return Response.json({ routes: [{ legs: stops.slice(1).map(() => ({ duration: 600, distance: 8_240 })) }] });
  }) as typeof fetch;
  return { calls, fetcher };
}

describe("trip timeline", () => {
  beforeEach(async () => {
    for (const key of (await env.OAUTH_KV.list({ prefix: "geo:" })).keys) await env.OAUTH_KV.delete(key.name);
  });

  it("reads coordinates or an address, nothing else", () => {
    expect(readPoint({ lat: 44.7, lng: -0.59 })).toEqual({ lat: 44.7, lng: -0.59 });
    expect(readPoint({ address: "  Bordeaux \n" })).toEqual({ address: "Bordeaux" });
    expect(readPoint({ lat: 120, lng: 0 })).toBeNull();
    expect(readPoint("Bordeaux")).toBeNull();
  });

  it("gives one leg per stop, from the last place found, and keeps the lookups", async () => {
    const { calls, fetcher } = fakeServices();
    const answer = await (
      await ask(
        [{ lat: 44.72, lng: -0.59 }, { address: "Bordeaux" }, { address: "Nulle part" }, { address: "Pessac" }],
        fetcher,
      )
    ).json();
    expect(answer).toEqual({
      legs: [{ minutes: 10, km: 8.2 }, null, { minutes: 10, km: 8.2 }],
      located: [true, true, false, true],
      traffic: false,
    });
    expect(calls.filter((host) => host === "nominatim.openstreetmap.org")).toHaveLength(3);
    // The addresses are kept: the next time, only the router is asked.
    const again = fakeServices();
    await ask([{ address: "Bordeaux" }, { address: "Nulle part" }, { address: "Pessac" }], again.fetcher);
    expect(again.calls).toEqual(["router.project-osrm.org"]);
  });

  it("asks the agenda script for the traffic, and falls back when it cannot", async () => {
    const withScript = { ...env, AGENDA_URL: "https://script.google.com/macros/s/test/exec", AGENDA_KEY: "cle" };
    let asked: Record<string, unknown> | null = null;
    let scriptLegs: unknown = [
      { minutes: 31, km: 18.3, traffic: true },
      { minutes: 22.4, km: 19.12, traffic: true },
    ];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "script.google.com") {
        asked = JSON.parse(url.searchParams.get("trajet") ?? "{}");
        return Response.json({ ok: true, legs: scriptLegs });
      }
      return fakeServices().fetcher(input);
    }) as typeof fetch;
    const points = [
      { lat: 44.72, lng: -0.59 },
      { address: "Bordeaux", start: "2026-12-10T08:00:00.000Z", end: "2026-12-10T09:00:00.000Z" },
      { address: "Pessac" },
    ];
    const request = (body: unknown) =>
      handleAppRoute(
        new Request("https://tesla-mcp.example/app/route", { method: "POST", body: JSON.stringify(body) }),
        withScript,
        fetcher,
        async () => {},
      );
    const answer = await (await request({ points, traffic: true, depart: "2026-12-10T07:15:00.000Z" })).json();
    expect(answer).toEqual({
      legs: [
        { minutes: 31, km: 18.3, traffic: true },
        { minutes: 22, km: 19.1, traffic: true },
      ],
      traffic: true,
    });
    expect(asked).toEqual({
      depart: "2026-12-10T07:15:00.000Z",
      points: [
        { lat: 44.72, lng: -0.59 },
        { address: "Bordeaux", start: "2026-12-10T08:00:00.000Z", end: "2026-12-10T09:00:00.000Z" },
        { address: "Pessac" },
      ],
    });
    // A script not updated yet (no legs) or without traffic: the free router answers.
    scriptLegs = undefined;
    expect(((await (await request({ points, traffic: true })).json()) as { traffic: boolean }).traffic).toBe(false);
    scriptLegs = [
      { minutes: 10, km: 8, traffic: false },
      { minutes: 10, km: 8, traffic: false },
    ];
    expect(((await (await request({ points, traffic: true })).json()) as { traffic: boolean }).traffic).toBe(false);
  });

  it("refuses too few or too many points", async () => {
    const { fetcher } = fakeServices();
    expect((await ask([{ address: "Bordeaux" }], fetcher)).status).toBe(400);
    expect((await ask(new Array(MAX_POINTS + 1).fill({ address: "Bordeaux" }), fetcher)).status).toBe(400);
  });

  it("is behind the app's cookie and Face ID", async () => {
    const { SELF } = await import("cloudflare:test");
    const response = await SELF.fetch("https://tesla-mcp.example/app/route", { method: "POST", body: "{}" });
    expect([401, 403]).toContain(response.status);
  });
});

describe("trip on the map", () => {
  it("draws the road through the points, or straight lines when the router fails", async () => {
    const shape = (fetcher: typeof fetch) =>
      handleAppRoute(
        new Request("https://tesla-mcp.example/app/route", {
          method: "POST",
          body: JSON.stringify({
            points: [
              { lat: 44.7, lng: -0.6 },
              { lat: 46.6, lng: 0.3 },
            ],
            shape: true,
          }),
        }),
        env,
        fetcher,
        async () => {},
      );
    const road = (async () =>
      Response.json({
        routes: [
          {
            geometry: {
              coordinates: [
                [-0.6, 44.7],
                [-0.2, 45.5],
                [0.3, 46.6],
              ],
            },
          },
        ],
      })) as unknown as typeof fetch;
    const answer = (await (await shape(road)).json()) as { path: number[][]; road: boolean };
    expect(answer.road).toBe(true);
    expect(answer.path).toEqual([
      [44.7, -0.6],
      [45.5, -0.2],
      [46.6, 0.3],
    ]);
    const down = (async () => new Response("busy", { status: 503 })) as unknown as typeof fetch;
    const straight = (await (await shape(down)).json()) as { path: number[][]; road: boolean };
    expect(straight).toMatchObject({
      road: false,
      path: [
        [44.7, -0.6],
        [46.6, 0.3],
      ],
    });
  });
});
