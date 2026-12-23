import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAppSuperchargers } from "../src/app/superchargeurs";

const post = (body: unknown, fetcher: typeof fetch) =>
  handleAppSuperchargers(
    new Request("https://tesla-mcp.example/app/superchargeurs", { method: "POST", body: JSON.stringify(body) }),
    { ...env, AGENDA_URL: "https://script.google.com/macros/s/test/exec", AGENDA_KEY: "cle" },
    fetcher,
    async () => {},
  );

describe("Supercharger on the way", () => {
  beforeEach(async () => {
    for (const prefix of ["sc:", "geo:"]) {
      const listed = await env.OAUTH_KV.list({ prefix });
      for (const key of listed.keys) await env.OAUTH_KV.delete(key.name);
    }
  });

  it("picks the station with the least detour, with its place id for the car", async () => {
    let overpass = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === "overpass-api.de") {
        overpass += 1;
        expect(String(init?.body)).toContain("Supercharger");
        return Response.json({
          elements: [
            { type: "node", lat: 45.3, lon: -0.2, tags: { name: "Loin" } },
            { type: "way", center: { lat: 45.0, lon: -0.65 }, tags: { name: "Tesla Supercharger Lesparre" } },
          ],
        });
      }
      if (url.hostname === "script.google.com")
        return Response.json({ ok: true, placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4" });
      if (url.searchParams.get("q") === "Soulac-sur-Mer") return Response.json([{ lat: "45.5", lon: "-1.1" }]);
      return Response.json([]);
    }) as typeof fetch;
    const answer = (await (
      await post({ from: { lat: 44.8, lng: -0.6 }, to: { address: "Soulac-sur-Mer" } }, fetcher)
    ).json()) as {
      site: { name: string; placeId: string; detourKm: number };
    };
    expect(answer.site).toMatchObject({ name: "Tesla Supercharger Lesparre", placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4" });
    expect(answer.site.detourKm).toBeGreaterThanOrEqual(0);
    await post({ from: { lat: 44.8, lng: -0.6 }, to: { address: "Soulac-sur-Mer" } }, fetcher);
    expect(overpass).toBe(1);
    expect((await post({ from: { lat: 44.8, lng: -0.6 }, to: { address: "Nulle part" } }, fetcher)).status).toBe(404);
  });
});

describe("Superchargers for a long leg", () => {
  beforeEach(async () => {
    for (const prefix of ["sc:", "geo:"]) {
      const listed = await env.OAUTH_KV.list({ prefix });
      for (const key of listed.keys) await env.OAUTH_KV.delete(key.name);
    }
  });

  it("chooses the farthest stations in reach, until the rest fits in one charge", async () => {
    const { chooseStops } = await import("../src/app/superchargeurs");
    const site = (alongKm: number, offKm = 0.5) => ({ name: `S${alongKm}`, lat: 0, lng: 0, alongKm, offKm });
    // 680 km, 3.3 km per percent, leaving with 100 %: 297 km to arrive with 10 %.
    const plan = chooseStops({ km: 680 }, [site(150), site(280), site(300), site(420), site(540)], 100, 3.3, 15);
    expect(plan.complete).toBe(true);
    expect(plan.stops.map((s) => s.alongKm)).toEqual([280, 420, 540]);
    // Nothing needed when the battery is enough.
    expect(chooseStops({ km: 200 }, [site(100)], 90, 3.3, 15)).toEqual({ stops: [], complete: true });
    // No station in reach.
    expect(chooseStops({ km: 680 }, [site(400)], 60, 3.3, 15).complete).toBe(false);
  });

  it("plans the stops along the road from OSRM and OpenStreetMap", async () => {
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "router.project-osrm.org")
        return Response.json({
          routes: [
            {
              distance: 600_000,
              geometry: {
                coordinates: [
                  [0, 45],
                  [0, 47.7],
                  [0, 50.4],
                ],
              },
            },
          ],
        });
      if (url.pathname.endsWith("/interpreter"))
        return Response.json({
          elements: [
            { type: "node", lat: 46.5, lon: 0.01, tags: { name: "Tesla Supercharger A" } },
            { type: "node", lat: 47.4, lon: 0.02, tags: { name: "Tesla Supercharger B" } },
            { type: "node", lat: 48.9, lon: 0.0, tags: { name: "Tesla Supercharger C" } },
            { type: "node", lat: 47.0, lon: 0.5, tags: { name: "Trop loin de la route" } },
          ],
        });
      if (url.hostname === "script.google.com")
        return Response.json({ ok: true, placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4" });
      return Response.json([]);
    }) as typeof fetch;
    const answer = (await (
      await post({ from: { lat: 45, lng: 0 }, to: { lat: 50.4, lng: 0 }, level: 100, kmPerPercent: 3.3 }, fetcher)
    ).json()) as { sites: { name: string; placeId: string; alongKm: number }[]; complete: boolean };
    expect(answer.complete).toBe(true);
    expect(answer.sites.map((s) => s.name)).toEqual(["Tesla Supercharger B", "Tesla Supercharger C"]);
    expect(answer.sites[0]?.placeId).toBe("ChIJN1t_tDeuEmsRUsoyG83frY4");
  });
});
