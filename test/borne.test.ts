import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleAppBorne, kindOf } from "../src/app/borne";

const AT = { lat: 44.79, lng: -0.55 };
const ELEMENTS = [
  {
    type: "node",
    lat: 44.7901,
    lon: -0.5501,
    tags: {
      amenity: "charging_station",
      name: "Superchargeur Bègles",
      operator: "Tesla",
      capacity: "28",
      "socket:tesla_supercharger:output": "250 kW",
      opening_hours: "24/7",
    },
  },
  { type: "node", lat: 44.7905, lon: -0.5505, tags: { amenity: "toilets" } },
  { type: "way", center: { lat: 44.7912, lon: -0.5512 }, tags: { amenity: "fuel", name: "Total", toilets: "yes" } },
  {
    type: "node",
    lat: 44.7903,
    lon: -0.5502,
    tags: { amenity: "cafe", name: "Le Comptoir", opening_hours: "Mo-Sa 07:00-19:00" },
  },
  { type: "node", lat: 44.792, lon: -0.552, tags: { amenity: "fast_food", name: "McDonald's" } },
  { type: "node", lat: 44.791, lon: -0.551, tags: { shop: "bakery", name: "Fournil" } },
  { type: "node", lat: 44.791, lon: -0.551, tags: { amenity: "bench" } },
];

describe("a charger's sheet", () => {
  beforeEach(async () => {
    const listed = await env.OAUTH_KV.list({ prefix: "borne:" });
    for (const key of listed.keys) await env.OAUTH_KV.delete(key.name);
  });

  it("names what is around", () => {
    expect(kindOf({ amenity: "toilets", access: "customers" })?.kind).toBe("Toilettes (clients)");
    expect(kindOf({ amenity: "vending_machine", vending: "coffee" })?.list).toBe("coffee");
    expect(kindOf({ amenity: "bench" })).toBeNull();
  });

  it("finds the station, toilets, coffee, food and photos, and keeps them", async () => {
    let calls = 0;
    const fetcher = (async (input: RequestInfo | URL) => {
      calls += 1;
      const url = new URL(String(input));
      if (url.hostname === "overpass-api.de") return Response.json({ elements: ELEMENTS });
      return Response.json({
        query: {
          pages: {
            "1": {
              imageinfo: [
                {
                  thumburl: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/B.jpg/640px-B.jpg",
                  descriptionurl: "https://commons.wikimedia.org/wiki/File:B.jpg",
                  extmetadata: {
                    Artist: { value: '<a href="x">Jean</a>' },
                    LicenseShortName: { value: "CC BY-SA 4.0" },
                  },
                },
              ],
            },
            "2": { imageinfo: [{ thumburl: "https://evil.example/x.jpg" }] },
          },
        },
      });
    }) as typeof fetch;
    const ask = () =>
      handleAppBorne(
        new Request("https://tesla-mcp.example/app/borne", { method: "POST", body: JSON.stringify(AT) }),
        env,
        fetcher,
      );
    const borne = (await (await ask()).json()) as Record<string, unknown>;
    expect(borne.station).toEqual({
      name: "Superchargeur Bègles",
      operator: "Tesla",
      powerKw: 250,
      stalls: 28,
      hours: "24 h/24, 7 j/7",
      payment: null,
    });
    expect((borne.toilets as { kind: string }[]).map((p) => p.kind)).toEqual(["Toilettes", "Toilettes sur place"]);
    expect((borne.coffee as { name: string }[]).map((p) => p.name)).toEqual(["Le Comptoir", "Fournil"]);
    expect((borne.food as { name: string }[]).map((p) => p.name)).toEqual(["Total", "McDonald's"]);
    expect(borne.photos).toEqual([
      {
        thumb: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/B.jpg/640px-B.jpg",
        page: "https://commons.wikimedia.org/wiki/File:B.jpg",
        author: "Jean",
        licence: "CC BY-SA 4.0",
      },
    ]);
    await ask();
    expect(calls).toBe(2);
    const bad = await handleAppBorne(
      new Request("https://tesla-mcp.example/app/borne", { method: "POST", body: '{"lat":"x"}' }),
      env,
      fetcher,
    );
    expect(bad.status).toBe(400);
  });
});
