import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { bearing, handleAppBorne, kindOf, readPanoramax } from "../src/app/borne";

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
      "parking:fee": "no",
      "addr:street": "Avenue de Bordeaux",
      "addr:city": "Bègles",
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

  it("turns street photos towards the charger", () => {
    expect(Math.round(bearing({ lat: 44, lng: 0 }, { lat: 44.01, lng: 0 }))).toBe(0);
    expect(Math.round(bearing({ lat: 44, lng: 0 }, { lat: 44, lng: 0.01 }))).toBe(90);
    const feature = (azimuth: number, fov: number) => ({
      geometry: { coordinates: [0, 44] as [number, number] },
      assets: { sd: { href: "https://p.example/sd.jpg" } },
      properties: { "view:azimuth": azimuth, "pers:interior_orientation": { field_of_view: fov } },
    });
    const east = { lat: 44, lng: 0.0005 };
    // A panorama facing north: the charger (east) is three quarters across.
    expect(readPanoramax([feature(0, 360)], east)[0]?.x).toBeCloseTo(0.75, 2);
    // A flat photo facing west shows nothing of a charger to the east.
    expect(readPanoramax([feature(270, 90)], east)).toEqual([]);
    expect(readPanoramax([feature(80, 90)], east)).toHaveLength(1);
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
      if (url.hostname === "nominatim.openstreetmap.org")
        return Response.json({ address: { road: "Rue X", postcode: "33130", town: "Bègles" } });
      if (url.hostname === "api.panoramax.xyz")
        return Response.json({
          features: [
            {
              geometry: { coordinates: [-0.55, 44.7897] },
              assets: {
                sd: { href: "https://panoramax.openstreetmap.fr/derivates/a/sd.jpg" },
                hd: { href: "https://panoramax.openstreetmap.fr/images/a.jpg" },
              },
              providers: [{ name: "cquest" }],
              links: [{ rel: "via", href: "https://panoramax.openstreetmap.fr" }],
              properties: {
                license: "CC-BY-SA-4.0",
                datetime: "2026-04-21T09:58:13Z",
                "view:azimuth": 0,
                "pers:interior_orientation": { field_of_view: 360 },
              },
            },
          ],
        });
      if (url.hostname === "panoramax.openstreetmap.fr")
        return new Response(new Uint8Array([255, 216, 255]), { headers: { "Content-Type": "image/jpeg" } });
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
      network: null,
      powerKw: 250,
      stalls: 28,
      hours: "24 h/24, 7 j/7",
      payment: null,
      fee: null,
      parking: "Gratuit",
      covered: null,
      address: "Avenue de Bordeaux, Bègles",
    });
    expect(borne.address).toBe("Avenue de Bordeaux, Bègles");
    expect(borne.around).toBe(true);
    expect((borne.toilets as { kind: string }[]).map((p) => p.kind)).toEqual(["Toilettes", "Toilettes sur place"]);
    expect((borne.coffee as { name: string }[]).map((p) => p.name)).toEqual(["Le Comptoir", "Fournil"]);
    expect((borne.food as { name: string }[]).map((p) => p.name)).toEqual(["Total", "McDonald's"]);
    const photos = borne.photos as { source: string; pano: boolean; x: number }[];
    expect(photos[0]).toMatchObject({ source: "Panoramax", pano: true, author: "cquest", date: "2026-04-21" });
    // Taken 33 m south of the charger, facing north: the charger is mid-image.
    expect(photos[0]?.x).toBeCloseTo(0.5, 1);
    expect(photos.slice(1)).toEqual([
      {
        src: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/B.jpg/640px-B.jpg",
        page: "https://commons.wikimedia.org/wiki/File:B.jpg",
        author: "Jean",
        licence: "CC BY-SA 4.0",
        source: "Wikimedia Commons",
        date: null,
        pano: false,
        x: 0.5,
        meters: null,
      },
    ]);
    await ask();
    // Four Overpass servers, Panoramax, Commons, Nominatim; then the cache.
    expect(calls).toBe(7);
    const photo = await handleAppBorne(
      new Request("https://tesla-mcp.example/app/borne", { method: "POST", body: JSON.stringify({ ...AT, photo: 0 }) }),
      env,
      fetcher,
    );
    expect(photo.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(new Uint8Array([255, 216, 255]));
    let asked = "";
    const full = await handleAppBorne(
      new Request("https://tesla-mcp.example/app/borne", {
        method: "POST",
        body: JSON.stringify({ ...AT, photo: 0, full: true }),
      }),
      env,
      ((input: RequestInfo | URL) => {
        asked = String(input);
        return fetcher(input);
      }) as typeof fetch,
    );
    expect(full.status).toBe(200);
    expect(asked).toBe("https://panoramax.openstreetmap.fr/images/a.jpg");
    const none = await handleAppBorne(
      new Request("https://tesla-mcp.example/app/borne", { method: "POST", body: JSON.stringify({ ...AT, photo: 9 }) }),
      env,
      fetcher,
    );
    expect(none.status).toBe(404);
    const bad = await handleAppBorne(
      new Request("https://tesla-mcp.example/app/borne", { method: "POST", body: '{"lat":"x"}' }),
      env,
      fetcher,
    );
    expect(bad.status).toBe(400);
  });

  it("still gives photos and address when OpenStreetMap's servers are busy", async () => {
    const servers: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/api/interpreter")) {
        servers.push(url.hostname);
        return new Response("busy", { status: 504 });
      }
      if (url.pathname === "/reverse") return Response.json({ address: { road: "Quai du Lac", city: "Bordeaux" } });
      if (url.pathname === "/search") return new Response("busy", { status: 503 });
      return Response.json({});
    }) as typeof fetch;
    const response = await handleAppBorne(
      new Request("https://tesla-mcp.example/app/borne", {
        method: "POST",
        body: JSON.stringify({ lat: 44.88, lng: -0.56 }),
      }),
      env,
      fetcher,
      async () => {},
    );
    expect(response.status).toBe(200);
    const borne = (await response.json()) as Record<string, unknown>;
    expect(servers.sort()).toEqual([
      "maps.mail.ru",
      "overpass-api.de",
      "overpass.kumi.systems",
      "overpass.private.coffee",
    ]);
    expect(borne).toMatchObject({ around: false, address: "Quai du Lac, Bordeaux", toilets: [], photos: [] });
  });

  it("asks Nominatim for each kind of place when no Overpass server answers", async () => {
    const asked: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/interpreter")) return new Response("too many", { status: 429 });
      if (url.pathname === "/search") {
        asked.push(url.searchParams.get("q") ?? "");
        if (url.searchParams.get("q") === "cafe")
          return Response.json([
            {
              lat: "44.8801",
              lon: "-0.5601",
              name: "Le Kiosque",
              category: "amenity",
              type: "cafe",
              extratags: { opening_hours: "Mo-Su 07:00-20:00" },
            },
          ]);
        return Response.json([]);
      }
      return Response.json({});
    }) as typeof fetch;
    const response = await handleAppBorne(
      new Request("https://tesla-mcp.example/app/borne", {
        method: "POST",
        body: JSON.stringify({ lat: 44.881, lng: -0.561 }),
      }),
      env,
      fetcher,
      async () => {},
    );
    const borne = (await response.json()) as { around: boolean; coffee: { name: string; hours: string }[] };
    expect(asked).toEqual(["toilets", "cafe", "bakery", "fast food", "restaurant", "supermarket"]);
    expect(borne.around).toBe(true);
    expect(borne.coffee).toMatchObject([{ name: "Le Kiosque", hours: "Mo-Su 07:00-20:00" }]);
  });
});
