import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleAppRoute } from "../src/app/route";

/** Google's polyline encoding, for the fake answers. */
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

type Fixture = typeof motorway;

/** A route as the owner's script gives it (Google Maps). */
const google = (route: Fixture) => {
  const steps = route.legs[0]?.steps ?? [];
  return {
    minutes: route.duration / 60,
    km: route.distance / 1000,
    tolls: steps.some((step) => (step.intersections ?? []).some((x) => x.classes.includes("toll"))),
    line: route.geometry,
    steps: steps.map((step) => [
      step.maneuver.location[1],
      step.maneuver.location[0],
      step.distance,
      step.duration,
      (step.intersections ?? []).some((x) => x.classes.includes("toll")),
    ]),
  };
};

function services(freeMinutes: number) {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "script.google.com" && url.searchParams.get("peage"))
      return Response.json({ ok: true, fast: google(motorway), free: google(free(freeMinutes) as Fixture) });
    if (url.hostname === "nominatim.openstreetmap.org") return Response.json({ address: { city: "Angoulême" } });
    return Response.json({ ok: true, placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4" });
  }) as typeof fetch;
}

describe("toll-free sections", () => {
  it("takes the free road where it costs at most 15 % more time", async () => {
    // 2 h on the toll motorway, 2 h 15 on the free road: +12.5 %, kept.
    const answer = (await (await ask(services(135))).json()) as {
      vias: { name: string; placeId: string; fastMinutes: number; freeMinutes: number }[];
    };
    expect(answer.vias).toHaveLength(1);
    expect(answer.vias[0]).toMatchObject({ name: "Angoulême", fastMinutes: 120, freeMinutes: 135 });
    expect(answer.vias[0]?.placeId).toBe("ChIJN1t_tDeuEmsRUsoyG83frY4");
  });

  it("keeps the motorway when the free road is much slower", async () => {
    // 2 h 30 instead of 2 h: +25 %, not worth it.
    const answer = (await (await ask(services(150))).json()) as { vias: unknown[] };
    expect(answer.vias).toEqual([]);
  });
});

/** A route through points, each part with its minutes and whether it is tolled. */
function through(points: [number, number][], minutes: number[], tolled: boolean[]) {
  const km = (a: [number, number], b: [number, number]) => {
    const rad = Math.PI / 180;
    const x = (b[1] - a[1]) * rad * Math.cos(((a[0] + b[0]) / 2) * rad);
    const y = (b[0] - a[0]) * rad;
    return 6371 * Math.hypot(x, y);
  };
  const parts = points.slice(1).map((point, i) => km(points[i] as [number, number], point));
  return {
    minutes: minutes.reduce((a, b) => a + b, 0),
    km: parts.reduce((a, b) => a + b, 0),
    tolls: tolled.some(Boolean),
    line: encode(points),
    steps: parts.map((part, i) => [
      (points[i] as [number, number])[0],
      (points[i] as [number, number])[1],
      part * 1000,
      (minutes[i] ?? 0) * 60,
      tolled[i] ?? false,
    ]),
  };
}

describe("a long trip with several toll motorways", () => {
  it("takes the N10 by Angoulême as far as Poitiers, and the A10 after", async () => {
    const leognan: [number, number] = [44.73, -0.6];
    const cubzac: [number, number] = [45.01, -0.42];
    const croutelle: [number, number] = [46.55, 0.29];
    const tours: [number, number] = [47.39, 0.69];
    // A10 by Saintes and Niort: 2 h 20 to Poitiers, 1 h on to Tours.
    const fast = through(
      [leognan, cubzac, [45.75, -0.63], [46.32, -0.42], croutelle, [46.81, 0.55], tours],
      [25, 45, 40, 55, 30, 30],
      [false, true, true, true, true, true],
    );
    // As Google answers in French: no warning about tolls, only the toll steps.
    fast.tolls = false;
    // N10 by Angoulême (2 h 35 to Poitiers, +11 %), then slow roads to Tours (+60 %).
    const free = through(
      [leognan, cubzac, [45.65, 0.16], [46.03, 0.18], croutelle, [46.9, 0.3], tours],
      [25, 55, 30, 70, 50, 46],
      [false, false, false, false, false, false],
    );
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.hostname === "script.google.com" && url.searchParams.get("peage"))
        return Response.json({ ok: true, fast, free });
      if (url.hostname === "nominatim.openstreetmap.org") return Response.json({ address: { city: "Angoulême" } });
      return Response.json({ ok: true, placeId: "ChIJN1t_tDeuEmsRUsoyG83frY4" });
    }) as typeof fetch;
    const answer = (await (
      await handleAppRoute(
        new Request("https://tesla-mcp.example/app/route", {
          method: "POST",
          body: JSON.stringify({
            points: [
              { lat: leognan[0], lng: leognan[1] },
              { lat: tours[0], lng: tours[1] },
            ],
            tollFree: true,
          }),
        }),
        { ...env, AGENDA_URL: "https://script.google.com/macros/s/test/exec", AGENDA_KEY: "cle" },
        fetcher,
        async () => {},
      )
    ).json()) as { vias: { name: string; via: { lat: number }; fastMinutes: number; freeMinutes: number }[] };
    expect(answer.vias).toHaveLength(1);
    expect(answer.vias[0]?.name).toBe("Angoulême");
    expect(answer.vias[0]?.via.lat).toBeLessThan(46.55);
  });
});
