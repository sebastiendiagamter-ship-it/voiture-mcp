import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { cleanEvents, fetchAgenda, geocode } from "../src/app/agenda";
import type { Env } from "../src/env";

const SCRIPT = "https://script.google.com/macros/s/abc/exec";
const withAgenda = (url = SCRIPT, key = "k3y") => ({ ...env, AGENDA_URL: url, AGENDA_KEY: key }) as Env;

function answering(body: string, status = 200, seen: string[] = []): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    return new Response(body, { status });
  }) as typeof fetch;
}

describe("agenda", () => {
  it("cleans, caps and sorts the script's events", () => {
    const events = cleanEvents({
      events: [
        {
          title: "B\u0007 rdv",
          start: "2026-12-09T10:00:00.000Z",
          end: "2026-12-09T11:00:00.000Z",
          place: " 1 rue X, 33000 Bordeaux ",
          calendar: "Perso",
          personal: true,
          placeId: "ChIJ-abcdefghij_123",
        },
        { title: "A", start: "2026-12-08T08:00:00.000Z", allDay: true, personal: "yes", placeId: "bad id!" },
        { title: "sans date" },
        { title: "bad", start: "pas une date" },
        "n'importe quoi",
      ],
    });
    expect(events).toEqual([
      {
        title: "A",
        start: "2026-12-08T08:00:00.000Z",
        end: "2026-12-08T08:00:00.000Z",
        allDay: true,
        place: "",
        calendar: "",
        personal: false,
        placeId: "",
      },
      {
        title: "B rdv",
        start: "2026-12-09T10:00:00.000Z",
        end: "2026-12-09T11:00:00.000Z",
        allDay: false,
        place: "1 rue X, 33000 Bordeaux",
        calendar: "Perso",
        personal: true,
        placeId: "ChIJ-abcdefghij_123",
      },
    ]);
    const many = Array.from({ length: 200 }, (_, i) => ({
      title: `${i}`,
      start: new Date(Date.UTC(2026, 11, 8, 0, i)).toISOString(),
    }));
    expect(cleanEvents({ events: many })).toHaveLength(80);
    expect(cleanEvents(null)).toEqual([]);
  });

  it("says when the agenda is not set up", async () => {
    const response = await fetchAgenda({ ...env, AGENDA_URL: "", AGENDA_KEY: "" } as Env, answering("{}"));
    expect(await response.json()).toEqual({ configured: false, events: [] });
  });

  it("only calls a Google Apps Script address, with the key and the number of days", async () => {
    const refused = await fetchAgenda(withAgenda("https://evil.example/exec"), answering("{}"));
    expect(await refused.json()).toMatchObject({ error: "bad_url" });

    const seen: string[] = [];
    const ok = await fetchAgenda(withAgenda(), answering(JSON.stringify({ ok: true, events: [] }), 200, seen));
    expect(await ok.json()).toEqual({ configured: true, events: [] });
    const called = new URL(seen[0] as string);
    expect(called.hostname).toBe("script.google.com");
    expect(called.searchParams.get("k")).toBe("k3y");
    expect(called.searchParams.get("jours")).toBe("7");
    expect(called.searchParams.has("frais")).toBe(false);
    // Fresh: the script is asked to read the calendars again.
    await fetchAgenda(withAgenda(), answering(JSON.stringify({ ok: true, events: [] }), 200, seen), true);
    expect(new URL(seen[1] as string).searchParams.get("frais")).toBe("1");
  });

  it("explains the script's failures", async () => {
    const cases: [typeof fetch, string, number][] = [
      [answering("<html>Connexion</html>"), "not_public", 502],
      [answering(JSON.stringify({ ok: false, erreur: "cle" })), "bad_key", 502],
      [answering(JSON.stringify({ ok: false })), "agenda_error", 502],
      [answering("oops", 500), "agenda_unavailable", 502],
      [answering("x".repeat(300_000)), "too_large", 502],
      [
        (async () => {
          throw new Error("network");
        }) as typeof fetch,
        "agenda_timeout",
        504,
      ],
    ];
    for (const [fetcher, error, status] of cases) {
      const response = await fetchAgenda(withAgenda(), fetcher);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ configured: true, error });
    }
  });

  it("looks a place id up through the script, and gives up quietly", async () => {
    const seen: string[] = [];
    const found = await geocode(
      withAgenda(),
      "1 rue X, 33000 Bordeaux",
      answering(JSON.stringify({ ok: true, placeId: "ChIJ0123456789" }), 200, seen),
    );
    expect(found).toBe("ChIJ0123456789");
    expect(new URL(seen[0] as string).searchParams.get("adresse")).toBe("1 rue X, 33000 Bordeaux");
    expect(await geocode(withAgenda(), "x", answering(JSON.stringify({ ok: true, placeId: "<script>" })))).toBe("");
    expect(await geocode(withAgenda(), "x", answering("oops", 500))).toBe("");
    expect(await geocode({ ...env, AGENDA_URL: "", AGENDA_KEY: "" } as Env, "x", answering("{}"))).toBe("");
    expect(await geocode(withAgenda(), "", answering("{}"))).toBe("");
  });
});

describe("trips saved in the calendar", () => {
  it("are not taken for appointments", async () => {
    const { cleanEvents } = await import("../src/app/agenda");
    const events = cleanEvents({
      events: [
        { title: "⚡ Recharge 17 → 71 % · Poitiers Supercharger", start: "2026-12-24T10:00:00Z" },
        { title: "🚗 Trajet → Etoutteville", start: "2026-12-24T08:00:00Z" },
        { title: "🚗 Retour à la maison", start: "2026-12-24T19:00:00Z" },
        { title: "Etoutteville", start: "2026-12-24T16:00:00Z" },
      ],
    });
    expect(events.map((e) => e.title)).toEqual(["Etoutteville"]);
  });
});
