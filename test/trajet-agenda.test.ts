import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleAppTripAgenda, handleTripAgendaFile, tripCalendar } from "../src/app/trajet-agenda";

describe("Trip in the calendar", () => {
  it("writes each drive and charge as an event, escaped and folded", () => {
    const calendar = tripCalendar([
      {
        title: "🚗 Trajet → Etoutteville",
        start: "2026-12-24T08:00:00Z",
        end: "2026-12-24T10:30:00Z",
        place: "Étoutteville, France",
        notes: "≈ 150 min · 230 km, avec le trafic; arrivée 20 %",
        alarm: 10,
      },
      { title: "", start: "2026-12-24T08:00:00Z", end: "2026-12-24T09:00:00Z" },
      { title: "À l'envers", start: "2026-12-24T09:00:00Z", end: "2026-12-24T08:00:00Z" },
    ]) as string;
    expect(calendar).toContain("BEGIN:VCALENDAR\r\n");
    expect(calendar.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    expect(calendar).toContain("DTSTART:20261224T080000Z");
    expect(calendar).toContain("TRIGGER:-PT10M");
    expect(calendar).toContain("230 km\\, avec le trafic\\; arrivée");
    for (const line of calendar.split("\r\n")) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
    expect(tripCalendar([])).toBeNull();
  });

  it("gives a one-time link to the .ics file", async () => {
    const answer = await handleAppTripAgenda(
      new Request("https://tesla-mcp.example/app/trajet-agenda", {
        method: "POST",
        body: JSON.stringify({
          events: [{ title: "Recharge", start: "2026-12-24T10:30:00Z", end: "2026-12-24T11:00:00Z" }],
        }),
      }),
      env,
    );
    const { url } = (await answer.json()) as { url: string };
    expect(url).toMatch(/^\/app\/trajet-agenda\?t=[a-f0-9]{32}$/);
    const file = await handleTripAgendaFile(new URL(url, "https://tesla-mcp.example"), env);
    expect(file.headers.get("Content-Type")).toContain("text/calendar");
    expect(await file.text()).toContain("SUMMARY:Recharge");
    const bad = await handleTripAgendaFile(new URL("https://tesla-mcp.example/app/trajet-agenda?t=abc"), env);
    expect(bad.status).toBe(404);
  });
});
