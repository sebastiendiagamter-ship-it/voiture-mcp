// /app/home: the owner's home address for the "Retour à la maison" card of the
// Trajets tab. It lives in OAUTH_KV, not in the page, because an iPhone
// home-screen app does not keep its storage reliably. POST {} reads it,
// POST {"address": "…"} replaces it, and an empty address clears it. The
// caller has already checked the session cookie and the Face ID unlock token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";

export const APP_HOME_PATH = "/app/home";
const HOME_KEY = "app:home-address";
const MAX_ADDRESS_CHARS = 200;
const MAX_BODY_BYTES = 2_048;

/** The address as stored: control characters and runs of spaces folded, trimmed, capped. */
export function cleanAddress(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim()
    .slice(0, MAX_ADDRESS_CHARS);
}

export async function handleHome(request: Request, env: Env): Promise<Response> {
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
    const clean = cleanAddress(address);
    if (clean) await env.OAUTH_KV.put(HOME_KEY, clean);
    else await env.OAUTH_KV.delete(HOME_KEY);
    return Response.json({ address: clean });
  }
  return Response.json({ address: (await env.OAUTH_KV.get(HOME_KEY)) ?? "" });
}
