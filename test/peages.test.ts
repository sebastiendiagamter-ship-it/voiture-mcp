import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleAppRoute } from "../src/app/route";

/** Google's polyline encoding, for the fake OSRM answers. */
function encode(points: [number, number][]): string {
  let out = "";
  let plat = 0;
  let plng = 0;
  const one = (value: number) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lat, lng] of points) {
    const a = Math.round(lat * 1e5);
    const b = Math.round(lng * 1e5);
    one(a - plat);
    one(b - plng);
    plat = a;
    plng = b;
  }
  return out;
}

const ask = (fetcher: typeof fetch) =>
  handleAppRoute(
    new Request("https://tesla-mcp.example/app/route", {
      method: "POST",
      body: JSON.stringify({
        points: [
          { lat: 44.7, lng: -0.6 },
          { lat: 48.0, lng: 0.2 },
        ],
        tollFree: true,
      }),
    }),
    { ...env, AGENDA_URL: "https://script.google.com/macros/s/test/exec", AGENDA_KEY: "cle" },
    fetcher,
    async () => {},
  );

// The motorway: straight north, a toll all the way to the middle, free after.
const motorway = {
  distance: 372_700,
  duration: 3.5 * 3600,
  geometry: encode([
    [44.7, -0.6],
    [46.6, -0.3],
    [48.0, 0.2],
  ]),
  legs: [
    {
      steps: [
        {
          distance: 212_550,
          duration: 2 * 3600,
          maneuver: { location: [-0.6, 44.7] },
          intersections: [{ classes: ["toll", "motorway"] }],
        },
        {
          distance: 160_170,
          duration: 1.5 * 3600,
          maneuver: { location: [-0.3, 46.6] },
          intersections: [{ classes: ["motorway"] }],
        },
        { distance: 0, duration: 0, maneuver: { location: [0.2, 48.0] } },
      ],
    },
  ],
};
const free = (minutes: number) => ({
  distance: 412_870,
  duration: minutes * 60 + 1.5 * 3600,
  geometry: encode([
    [44.7, -0.6],
    [45.0, -0.4],
    [45.65, 0.16],
    [46.4, 0.25],
    [46.6, -0.3],
    [48.0, 0.2],
  ]),
  legs: [
    {
      steps: [
        {
          distance: 252_700,
          duration: minutes * 60,
          maneuver: { location: [-0.6, 44.7] },
          intersections: [{ classes: [] }],
        },
        {
          distance: 160_170,
          duration: 1.5 * 3600,
          maneuver: { location: [-0.3, 46.6] },
          intersections: [{ classes: ["motorway"] }],
        },
        { distance: 0, duration: 0, maneuver: { location: [0.2, 48.0] } },
      ],
    },
  ],
});

function services(freeMinutes: number) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "router.project-osrm.org")
      return Response.json({ routes: [url.searchParams.get("exclude") === "toll" ? free(freeMinutes) : motorway] });
    if (url.hostname === "nominatim.openstreetmap.org") return Response.json({ address: { city: "Angoulême" } });
    return Response.json({ ok: true, placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4" });
  }) as typeof fetch;
}

describe("toll-free sections", () => {
  it("takes the free road where it costs at most 10 % more time", async () => {
    // 2 h on the toll motorway, 2 h 10 on the free road: +8 %, kept.
    const answer = (await (await ask(services(130))).json()) as {
      vias: { name: string; placeId: string; fastMinutes: number; freeMinutes: number }[];
    };
    expect(answer.vias).toHaveLength(1);
    expect(answer.vias[0]).toMatchObject({ name: "Angoulême", fastMinutes: 120, freeMinutes: 130 });
    expect(answer.vias[0]?.placeId).toBe("ChIJN1t_tDeuEmsRUsoyG83frY4");
  });

  it("keeps the motorway when the free road is much slower", async () => {
    // 2 h 30 instead of 2 h: +25 %, not worth it.
    const answer = (await (await ask(services(150))).json()) as { vias: unknown[] };
    expect(answer.vias).toEqual([]);
  });
});
