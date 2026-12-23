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
  /** Google Maps place id of `place` ("" if unknown), for multi-stop routes. */
  placeId: string;
};

/** A Google Maps place id, as the car's waypoint command accepts it. */
export const PLACE_ID = /^[A-Za-z0-9_-]{10,256}$/;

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
/** Events the app itself put in the calendar (a trip saved with « Mon
 * agenda »): not appointments to plan a trip to. */
export const TRIP_EVENT = /^(🚗 Trajet →|🚗 Retour à la maison|⚡ Recharge)/u;

export function cleanEvents(answer: unknown): AgendaEvent[] {
  const list = (answer as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) return [];
  const events: AgendaEvent[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const start = instant(raw.start);
    if (!start) continue;
    if (typeof raw.title === "string" && TRIP_EVENT.test(raw.title.trim())) continue;
    events.push({
      title: text(raw.title, 200) || "(sans titre)",
      start,
      end: instant(raw.end) ?? start,
      allDay: raw.allDay === true,
      place: text(raw.place, 300),
      calendar: text(raw.calendar, 80),
      personal: raw.personal === true,
      placeId: typeof raw.placeId === "string" && PLACE_ID.test(raw.placeId) ? raw.placeId : "",
    });
    if (events.length >= MAX_EVENTS) break;
  }
  return events.sort((a, b) => a.start.localeCompare(b.start));
}

type ScriptAnswer = { ok?: unknown; erreur?: unknown; events?: unknown; placeId?: unknown; legs?: unknown };

/** One call to the owner's script, or the error code to report. */
export async function callScript(
  env: Env,
  params: Record<string, string>,
  fetcher: typeof fetch = fetch,
): Promise<{ answer: ScriptAnswer } | { error: string; status: number } | null> {
  const address = env.AGENDA_URL?.trim();
  const key = env.AGENDA_KEY?.trim();
  if (!address || !key) return null;
  let target: URL;
  try {
    target = new URL(address);
  } catch {
    return { error: "bad_url", status: 502 };
  }
  if (target.protocol !== "https:" || target.hostname !== "script.google.com") return { error: "bad_url", status: 502 };
  target.searchParams.set("k", key);
  for (const [name, value] of Object.entries(params)) target.searchParams.set(name, value);

  let body: string;
  try {
    const response = await fetcher(target.toString(), {
      redirect: "follow",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { error: "agenda_unavailable", status: 502 };
    body = await response.text();
  } catch {
    return { error: "agenda_timeout", status: 504 };
  }
  if (body.length > MAX_BODY_CHARS) return { error: "too_large", status: 502 };
  let answer: ScriptAnswer;
  try {
    answer = JSON.parse(body);
  } catch {
    // Google answers with a sign-in page when the web app is not open to "anyone".
    return { error: "not_public", status: 502 };
  }
  if (answer?.ok !== true) return { error: answer?.erreur === "cle" ? "bad_key" : "agenda_error", status: 502 };
  return { answer };
}

/** Asks the owner's script for the next days' events (fresh: past its cache). */
export async function fetchAgenda(env: Env, fetcher: typeof fetch = fetch, fresh = false): Promise<Response> {
  const result = await callScript(env, { jours: String(AGENDA_DAYS), ...(fresh ? { frais: "1" } : {}) }, fetcher);
  if (result === null) return Response.json({ configured: false, events: [] });
  if ("error" in result) {
    return Response.json({ configured: true, error: result.error, events: [] }, { status: result.status });
  }
  return Response.json({ configured: true, events: cleanEvents(result.answer) });
}

/** The Google Maps place id of an address, through the owner's script ("" if unknown). */
export async function geocode(env: Env, address: string, fetcher: typeof fetch = fetch): Promise<string> {
  if (!address) return "";
  const result = await callScript(env, { adresse: address }, fetcher);
  if (result === null || "error" in result) return "";
  const id = result.answer.placeId;
  return typeof id === "string" && PLACE_ID.test(id) ? id : "";
}
