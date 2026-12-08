// /app/icon: the owner's own home-screen icon for the app. Like the car photo
// it lives in OAUTH_KV, never in this public repository. POST a PNG (checked
// by its first bytes) to replace it, POST {"action": "delete"} to go back to
// the built-in icon, any other POST to learn whether one is set. The caller
// has already checked the session cookie and the Face ID unlock token.
// customIcon() serves it at /app/icon-180.png and /app/icon-512.png, which
// iOS fetches without credentials when the app is added to the home screen.
// Safari keeps icons by address, so the page and the manifest name them with
// the icon's version (iconVersion) and a new icon gets a new address.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { imageType } from "./photo";

export const APP_ICON_PATH = "/app/icon";
const ICON_KEY = "app:icon";
export const MAX_ICON_BYTES = 600_000;
const MAX_JSON_BYTES = 256;

export async function handleIcon(request: Request, env: Env): Promise<Response> {
  const declared = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (declared.startsWith("image/")) {
    const body = await readBoundedBody(request, MAX_ICON_BYTES);
    if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
    if (declared !== "image/png" || imageType(body) !== "image/png") {
      return Response.json({ error: "not_a_png" }, { status: 415 });
    }
    await env.OAUTH_KV.put(ICON_KEY, body, { metadata: { v: Date.now().toString(36) } });
    return Response.json({ exists: true });
  }

  const body = await readBoundedBody(request, MAX_JSON_BYTES);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let action = "";
  if (body.byteLength > 0) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as { action?: unknown };
      action = typeof parsed?.action === "string" ? parsed.action : "";
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
  }
  if (action === "delete") {
    await env.OAUTH_KV.delete(ICON_KEY);
    return Response.json({ exists: false });
  }
  return Response.json({ exists: (await customIcon(env)) !== null });
}

/** The owner's icon as a PNG response, or null to fall back to the built-in one. */
export async function customIcon(env: Env): Promise<Response | null> {
  const stored = await env.OAUTH_KV.get(ICON_KEY, "arrayBuffer");
  if (!stored || imageType(new Uint8Array(stored)) !== "image/png") return null;
  return new Response(stored, { headers: { "Content-Type": "image/png", "Cache-Control": "no-cache" } });
}

/** The owner's icon's version, for the icon addresses in the page, or null when there is none. */
export async function iconVersion(env: Env): Promise<string | null> {
  const { value, metadata } = await env.OAUTH_KV.getWithMetadata<{ v?: string }>(ICON_KEY, "arrayBuffer");
  if (!value) return null;
  const version = metadata?.v ?? "";
  return /^[a-z0-9]{1,16}$/.test(version) ? version : "1";
}

/** The page or manifest with its icon addresses carrying the icon's version. */
export async function withIconVersion(response: Response, env: Env): Promise<Response> {
  const version = await iconVersion(env);
  if (!version) return response;
  const text = (await response.text()).replace(/\/app\/icon-(180|512)\.png/g, `/app/icon-$1.png?v=${version}`);
  return new Response(text, { status: response.status, headers: response.headers });
}
