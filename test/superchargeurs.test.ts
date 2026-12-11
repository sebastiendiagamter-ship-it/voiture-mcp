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
