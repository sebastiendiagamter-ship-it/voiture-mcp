// /app/home: the owner's home address for the "Retour à la maison" card of the
// Trajets tab, with its Google Maps place id (looked up through the agenda
// script) so it can end a multi-stop route. It lives in OAUTH_KV, not in the
// page, because an iPhone home-screen app does not keep its storage reliably.
// POST {} reads it, POST {"address": "…"} replaces it, and an empty address
// clears it. The caller has already checked the session cookie and the Face
// ID unlock token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { geocode, PLACE_ID } from "./agenda";

export const APP_HOME_PATH = "/app/home";
const HOME_KEY = "app:home-address";
const MAX_ADDRESS_CHARS = 200;
const MAX_BODY_BYTES = 2_048;

type Home = { address: string; placeId: string };

/** The address as stored: control characters and runs of spaces folded, trimmed, capped. */
export function cleanAddress(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, MAX_ADDRESS_CHARS);
}

/** The stored home; an older plain-text value is an address without a place id. */
export async function readHome(env: Env): Promise<Home> {
  const stored = await env.OAUTH_KV.get(HOME_KEY);
  if (!stored) return { address: "", placeId: "" };
  try {
    const parsed = JSON.parse(stored) as Partial<Home>;
    if (typeof parsed?.address === "string") {
      const placeId = typeof parsed.placeId === "string" && PLACE_ID.test(parsed.placeId) ? parsed.placeId : "";
      return { address: cleanAddress(parsed.address), placeId };
    }
  } catch {
    // An address saved before place ids existed.
  }
  return { address: cleanAddress(stored), placeId: "" };
}

async function saveHome(env: Env, address: string, fetcher: typeof fetch): Promise<Home> {
  if (!address) {
    await env.OAUTH_KV.delete(HOME_KEY);
    return { address: "", placeId: "" };
  }
  const home = { address, placeId: await geocode(env, address, fetcher) };
  await env.OAUTH_KV.put(HOME_KEY, JSON.stringify(home));
  return home;
}

export async function handleHome(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  const body = await readBoundedBody(request, MAX_BODY_BYTES);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let parsed: unknown = {};
  if (body.byteLength > 0) {
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return Response.json({ error: "bad_json" }, { status: 400 });
    }
  }
  const address = (parsed as { address?: unknown } | null)?.address;
  if (address !== undefined) {
    if (typeof address !== "string") return Response.json({ error: "bad_address" }, { status: 400 });
    return Response.json(await saveHome(env, cleanAddress(address), fetcher));
  }
  const home = await readHome(env);
  // Look the place id up again if it is missing (older save, or Maps was unreachable).
  if (home.address && !home.placeId) return Response.json(await saveHome(env, home.address, fetcher));
  return Response.json(home);
}
