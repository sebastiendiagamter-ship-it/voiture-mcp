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
    });
    expect(calls.filter((host) => host === "nominatim.openstreetmap.org")).toHaveLength(3);
    // The addresses are kept: the next time, only the router is asked.
    const again = fakeServices();
    await ask([{ address: "Bordeaux" }, { address: "Nulle part" }, { address: "Pessac" }], again.fetcher);
    expect(again.calls).toEqual(["router.project-osrm.org"]);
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
