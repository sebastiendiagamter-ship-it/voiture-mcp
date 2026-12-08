// /app/agenda: the owner's appointments for the next days, for the app's
// "Trajets" tab. They come from a Google Apps Script web app in the owner's
// own Google account (scripts/agenda.gs): AGENDA_URL is its /exec address and
// AGENDA_KEY the key it checks. The script reads Google Agenda and any
// published ICS calendar (Exchange, Outlook) the owner adds to it, and answers
// only title, times, place, calendar name and whether it is personal; this module re-validates and trims every field before
// the page sees it. The caller has already checked the session cookie and the
// Face ID unlock token.

import type { Env } from "../env";

export const APP_AGENDA_PATH = "/app/agenda";
const AGENDA_DAYS = 7;
const MAX_EVENTS = 80;
const MAX_BODY_CHARS = 262_144;
const TIMEOUT_MS = 20_000;

export type AgendaEvent = {
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  place: string;
  calendar: string;
  /** From a published (ICS) personal calendar rather than Google Agenda. */
  personal: boolean;
};

function text(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, max);
}

function instant(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The events of a script answer, cleaned, capped and sorted by start. */
export function cleanEvents(answer: unknown): AgendaEvent[] {
  const list = (answer as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) return [];
  const events: AgendaEvent[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const start = instant(raw.start);
    if (!start) continue;
    events.push({
      title: text(raw.title, 200) || "(sans titre)",
      start,
      end: instant(raw.end) ?? start,
      allDay: raw.allDay === true,
      place: text(raw.place, 300),
      calendar: text(raw.calendar, 80),
      personal: raw.personal === true,
    });
    if (events.length >= MAX_EVENTS) break;
  }
  return events.sort((a, b) => a.start.localeCompare(b.start));
}

function fail(error: string, status = 502): Response {
  return Response.json({ configured: true, error, events: [] }, { status });
}

/** Asks the owner's script for the next days' events. */
export async function fetchAgenda(env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  const address = env.AGENDA_URL?.trim();
  const key = env.AGENDA_KEY?.trim();
  if (!address || !key) return Response.json({ configured: false, events: [] });
  let target: URL;
  try {
    target = new URL(address);
  } catch {
    return fail("bad_url");
  }
  if (target.protocol !== "https:" || target.hostname !== "script.google.com") return fail("bad_url");
  target.searchParams.set("k", key);
  target.searchParams.set("jours", String(AGENDA_DAYS));

  let body: string;
  try {
    const response = await fetcher(target.toString(), {
      redirect: "follow",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return fail("agenda_unavailable");
    body = await response.text();
  } catch {
    return fail("agenda_timeout", 504);
  }
  if (body.length > MAX_BODY_CHARS) return fail("too_large");
  let answer: { ok?: unknown; erreur?: unknown };
  try {
    answer = JSON.parse(body);
  } catch {
    // Google answers with a sign-in page when the web app is not open to "anyone".
    return fail("not_public");
  }
  if (answer?.ok !== true) return fail(answer?.erreur === "cle" ? "bad_key" : "agenda_error");
  return Response.json({ configured: true, events: cleanEvents(answer) });
}
