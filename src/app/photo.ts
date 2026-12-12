// /app/photo: the owner's own picture of the car, shown on the Statut tab in
// place of the drawn silhouette. It lives in OAUTH_KV, never in this public
// repository, because it is the owner's picture to choose. POST with an image
// body (PNG, JPEG or WebP, checked by its first bytes) replaces it, POST
// {"action": "delete"} removes it, and any other POST returns it, or
// {"exists": false} when there is none. ?vue=dessus selects the second
// picture, the car seen from above, for the Contrôles and Climatisation pages.
// ?vue=widget-libre, widget-branchee and widget-charge hold the Home Screen
// widget's three pictures (the car unplugged, plugged in, charging), drawn by
// the app from the main photo; replacing or deleting that photo drops them.
// ?vue=bandeau is the bottom band of the month's summary picture (/app/bilan),
// ?vue=logo the logo laid on the car's livery in that picture,
// ?vue=borne a cut-out photo of a charging post shown by the plugged car.
// The caller has already checked the session cookie and the Face ID unlock
// token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";

export const APP_PHOTO_PATH = "/app/photo";
const PHOTO_KEYS = {
  side: "app:car-photo",
  dessus: "app:car-photo-top",
  "widget-libre": "app:widget-libre",
  "widget-branchee": "app:widget-branchee",
  "widget-charge": "app:widget-charge",
  bandeau: "app:bilan-band",
  logo: "app:bilan-logo",
  borne: "app:borne-photo",
} as const;
export const WIDGET_ART = ["libre", "branchee", "charge"] as const;
export const widgetArtKey = (state: (typeof WIDGET_ART)[number]) => PHOTO_KEYS[`widget-${state}`];
export const MAX_PHOTO_BYTES = 1_500_000;
const MAX_JSON_BYTES = 256;

/** The image type its first bytes show, or null for anything else. */
export function imageType(bytes: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  if (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

export async function handlePhoto(request: Request, env: Env): Promise<Response> {
  const view = new URL(request.url).searchParams.get("vue") ?? "side";
  const PHOTO_KEY = Object.hasOwn(PHOTO_KEYS, view) ? PHOTO_KEYS[view as keyof typeof PHOTO_KEYS] : PHOTO_KEYS.side;
  const dropWidgetArt = async () => {
    if (PHOTO_KEY === PHOTO_KEYS.side)
      await Promise.all(WIDGET_ART.map((state) => env.OAUTH_KV.delete(widgetArtKey(state))));
  };
  const declared = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (declared.startsWith("image/")) {
    const body = await readBoundedBody(request, MAX_PHOTO_BYTES);
    if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
    const type = imageType(body);
    if (!type || type !== declared) return Response.json({ error: "not_an_image" }, { status: 415 });
    await dropWidgetArt();
    await env.OAUTH_KV.put(PHOTO_KEY, body, { metadata: { type } });
    return Response.json({ exists: true });
  }

  const body = await readBoundedBody(request, MAX_JSON_BYTES);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let action = "";
  let have = "";
  if (body.byteLength > 0) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body)) as { action?: unknown; have?: unknown };
      action = typeof parsed?.action === "string" ? parsed.action : "";
      have = typeof parsed?.have === "string" ? parsed.have : "";
    } catch {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
  }
  if (action === "delete") {
    await dropWidgetArt();
    await env.OAUTH_KV.delete(PHOTO_KEY);
    return Response.json({ exists: false });
  }

  const stored = await env.OAUTH_KV.getWithMetadata<{ type?: string }>(PHOTO_KEY, "arrayBuffer");
  const type = stored.value ? imageType(new Uint8Array(stored.value)) : null;
  if (!stored.value || !type) return Response.json({ exists: false });
  // The app keeps the photo on the phone: when its copy is the same, answer
  // without sending the image again.
  const version = await photoVersion(stored.value);
  const headers = { "Cache-Control": "no-store", "X-Photo-Version": version };
  if (have === version) return new Response(null, { status: 204, headers });
  return new Response(stored.value, { headers: { ...headers, "Content-Type": type } });
}

/** A short fingerprint of the photo's bytes. */
export async function photoVersion(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest.slice(0, 12)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
