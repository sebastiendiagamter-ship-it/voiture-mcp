import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { addTrackPoint, handleAppCarnet, readTrack, type TrackPoint, tripsFrom, validPoint } from "../src/app/carnet";

const min = (iso: string) => Math.round(Date.parse(iso) / 60_000);
const P = (iso: string, lat: number, lng: number, odo: number, level: number): TrackPoint => [
  min(iso),
  lat,
  lng,
  odo,
  level,
];

// Parked at home overnight, a drive to Pessac (two readings on the way),
// parked there, then a short hop back seen only once it was over.
const TRACK: TrackPoint[] = [
  P("2026-12-11T06:00:00Z", 44.73, -0.6, 1000, 90),
  P("2026-12-11T07:00:00Z", 44.73, -0.6, 1000, 90),
  P("2026-12-11T07:45:00Z", 44.76, -0.62, 1006, 88),
  P("2026-12-11T08:00:00Z", 44.79, -0.64, 1015, 86),
  P("2026-12-11T08:15:00Z", 44.8, -0.65, 1020, 85),
  P("2026-12-11T09:15:00Z", 44.8, -0.65, 1020, 85),
  P("2026-12-11T16:30:00Z", 44.73, -0.6, 1041, 80),
];

describe("driving log", () => {
  beforeEach(async () => {
    for (const prefix of ["carnet:", "rev:", "geo:", "app:home"]) {
      const listed = await env.OAUTH_KV.list({ prefix });
      for (const key of listed.keys) await env.OAUTH_KV.delete(key.name);
    }
  });

  it("cuts the readings into trips", () => {
    const trips = tripsFrom(TRACK);
    expect(trips).toHaveLength(2);
    expect(trips[0]).toMatchObject({
      id: String(min("2026-12-11T07:00:00Z")),
      km: 20,
      used: 5,
      points: 4,
      from: { lat: 44.73, lng: -0.6 },
      to: { lat: 44.8, lng: -0.65 },
      end: Date.parse("2026-12-11T08:15:00Z"),
    });
    // Left about 6 km / 45 km/h before the first moving reading.
    expect(trips[0]?.start).toBe(Date.parse("2026-12-11T07:37:00Z"));
    // Seen only at the end: left 21 km / 45 km/h before.
    expect(trips[1]).toMatchObject({ km: 21, points: 2, end: Date.parse("2026-12-11T16:30:00Z") });
    expect(trips[1]?.start).toBe(Date.parse("2026-12-11T16:02:00Z"));
  });

  it("keeps readings in order, once a minute, and checks them", async () => {
    await addTrackPoint(env, TRACK[1] as TrackPoint, Date.parse("2026-12-12T00:00:00Z"));
    await addTrackPoint(env, TRACK[0] as TrackPoint, Date.parse("2026-12-12T00:00:00Z"));
    await addTrackPoint(env, TRACK[0] as TrackPoint, Date.parse("2026-12-12T00:00:00Z"));
    expect((await readTrack(env)).map((p) => p[0])).toEqual([TRACK[0]?.[0], TRACK[1]?.[0]]);
    expect(validPoint([1, 95, 0, 10, 50])).toBeNull();
    expect(validPoint([1, 44, -0.6, 10, 50])).toEqual([1, 44, -0.6, 10, 50]);
  });

  it("lists the trips with their places, and draws one on the road", async () => {
    await env.OAUTH_KV.put("carnet:track", JSON.stringify(TRACK));
    await env.OAUTH_KV.put("app:home-address", JSON.stringify({ address: "Léognan", placeId: "" }));
    let osrm = 0;
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname === "/search") return Response.json([{ lat: "44.7301", lon: "-0.6001" }]);
      if (url.pathname === "/reverse") return Response.json({ address: { city: "Pessac" } });
      osrm += 1;
      expect(url.pathname.split(";")).toHaveLength(4);
      return Response.json({
        routes: [
          {
            geometry: {
              coordinates: [
                [-0.6, 44.73],
                [-0.63, 44.77],
                [-0.65, 44.8],
              ],
            },
          },
        ],
      });
    }) as typeof fetch;
    const now = Date.parse("2026-12-12T08:00:00Z");
    const ask = (body: unknown) =>
      handleAppCarnet(
        new Request("https://tesla-mcp.example/app/carnet", { method: "POST", body: JSON.stringify(body) }),
        env,
        fetcher,
        async () => {},
        now,
      );
    const list = (await (await ask({})).json()) as { trips: { id: string; fromName: string; toName: string }[] };
    expect(list.trips.map((t) => [t.fromName, t.toName])).toEqual([
      ["Pessac", "Maison"],
      ["Maison", "Pessac"],
    ]);
    const id = list.trips[1]?.id;
    const detail = (await (await ask({ id })).json()) as { path: number[][] };
    expect(detail.path).toEqual([
      [44.73, -0.6],
      [44.77, -0.63],
      [44.8, -0.65],
    ]);
    await ask({ id });
    expect(osrm).toBe(1);
    expect((await ask({ id: "1" })).status).toBe(404);
  });
});
