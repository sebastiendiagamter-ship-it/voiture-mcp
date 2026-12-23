// /app/trajet-agenda: the planned trip as calendar events (each drive, each
// Supercharger stop), for the owner to add to the calendar of his choice on
// the iPhone. The app POSTs the events (behind the session cookie and the
// Face ID unlock); the server answers with a one-time link kept 10 minutes,
// and the iPhone opens it as an .ics file (« Tout ajouter »). Nothing is read
// from or written to any calendar here.

import { readBoundedBody } from "../body";
import type { Env } from "../env";

export const APP_TRIP_AGENDA_PATH = "/app/trajet-agenda";
const MAX_BODY_BYTES = 16_384;
const MAX_EVENTS = 30;
const LINK_TTL = 600;
const TOKEN = /^[a-f0-9]{32}$/;

type TripEvent = { title: string; start: string; end: string; place?: string; notes?: string; alarm?: number };

const text = (value: unknown, max: number) =>
  typeof value === "string"
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .trim()
        .slice(0, max)
    : "";
const instant = (value: unknown) =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

/** Escapes a text value for an iCalendar property. */
const ics = (value: string) => value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,");
/** 20261223T210500Z */
const stamp = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
/** Lines longer than 75 octets folded, as RFC 5545 asks. */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  for (const char of line) {
    if (new TextEncoder().encode(current + char).length > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = "";
    }
    current += char;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

/** The events as an iCalendar file; null when none is valid. */
export function tripCalendar(raw: unknown, now = Date.now()): string | null {
  if (!Array.isArray(raw)) return null;
  const events: TripEvent[] = [];
  for (const item of raw.slice(0, MAX_EVENTS)) {
    const e = (item ?? {}) as Record<string, unknown>;
    const start = instant(e.start);
    const end = instant(e.end);
    const title = text(e.title, 120);
    if (start === null || end === null || end < start || end - start > 24 * 3_600_000 || !title) continue;
    const alarm =
      typeof e.alarm === "number" && Number.isFinite(e.alarm) && e.alarm >= 0 && e.alarm <= 120
        ? Math.round(e.alarm)
        : undefined;
    events.push({
      title,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      place: text(e.place, 300),
      notes: text(e.notes, 500),
      ...(alarm !== undefined && { alarm }),
    });
  }
  if (!events.length) return null;
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//voiture-mcp//Trajet KIT//FR", "CALSCALE:GREGORIAN"];
  events.forEach((e, i) => {
    lines.push(
      "BEGIN:VEVENT",
      `UID:trajet-${stamp(Date.parse(e.start))}-${i}-${crypto.randomUUID()}@voiture-mcp`,
      `DTSTAMP:${stamp(now)}`,
      `DTSTART:${stamp(Date.parse(e.start))}`,
      `DTEND:${stamp(Date.parse(e.end))}`,
      `SUMMARY:${ics(e.title)}`,
    );
    if (e.place) lines.push(`LOCATION:${ics(e.place)}`);
    if (e.notes) lines.push(`DESCRIPTION:${ics(e.notes)}`);
    if (e.alarm !== undefined)
      lines.push(
        "BEGIN:VALARM",
        "ACTION:DISPLAY",
        `DESCRIPTION:${ics(e.title)}`,
        `TRIGGER:-PT${e.alarm}M`,
        "END:VALARM",
      );
    lines.push("END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

/** POST {events: [...]} → {url}: a one-time link to the .ics file. */
export async function handleAppTripAgenda(request: Request, env: Env): Promise<Response> {
  const body = await readBoundedBody(request, MAX_BODY_BYTES);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let events: unknown;
  try {
    events = (JSON.parse(new TextDecoder().decode(body)) as { events?: unknown }).events;
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  const calendar = tripCalendar(events);
  if (!calendar) return Response.json({ error: "no_events" }, { status: 400 });
  const token = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.OAUTH_KV.put(`trajet-ics:${token}`, calendar, { expirationTtl: LINK_TTL });
  return Response.json({ url: `${APP_TRIP_AGENDA_PATH}?t=${token}` });
}

/** GET ?t=… → the .ics file, while the link lasts. */
export async function handleTripAgendaFile(url: URL, env: Env): Promise<Response> {
  const token = url.searchParams.get("t") ?? "";
  if (!TOKEN.test(token)) return new Response("Lien invalide.", { status: 404 });
  const calendar = await env.OAUTH_KV.get(`trajet-ics:${token}`);
  if (!calendar) return new Response("Lien expiré : enregistrez de nouveau le trajet depuis KIT.", { status: 404 });
  return new Response(calendar, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'inline; filename="trajet.ics"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
