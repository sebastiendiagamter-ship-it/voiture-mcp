// /app/voix/<file>: the model of the app's built-in French voice (Piper,
// « fr_FR-tom-medium »), fetched from Hugging Face at a fixed revision and
// passed through, so the page loads it from its own origin. The page checks
// the model's SHA-256 before using it; the static runtime that plays it is
// under /voix/ (scripts/voice-assets.mjs). Only these two files are served.
// The caller has already checked the session cookie (a POST with the app's
// header, like every /app/ route the page calls).

export const APP_VOIX_PREFIX = "/app/voix/";
const BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/fr/fr_FR/tom/medium/";
const FILES: Record<string, string> = {
  "fr_FR-tom-medium.onnx": "application/octet-stream",
  "fr_FR-tom-medium.onnx.json": "application/json",
};

export async function handleVoix(request: Request, fetcher: typeof fetch = fetch): Promise<Response> {
  const name = new URL(request.url).pathname.slice(APP_VOIX_PREFIX.length);
  const type = Object.hasOwn(FILES, name) ? FILES[name] : undefined;
  if (!type) return Response.json({ error: "not_found" }, { status: 404 });
  let upstream: Response;
  try {
    upstream = await fetcher(`${BASE}${name}`, {
      redirect: "follow",
      cf: { cacheEverything: true, cacheTtl: 31_536_000 },
    } as RequestInit);
  } catch {
    return Response.json({ error: "voice_unreachable" }, { status: 502 });
  }
  if (!upstream.ok || !upstream.body) return Response.json({ error: "voice_unreachable" }, { status: 502 });
  const headers = new Headers({ "Content-Type": type, "Cache-Control": "private, max-age=31536000, immutable" });
  const length = upstream.headers.get("Content-Length");
  if (length) headers.set("Content-Length", length);
  return new Response(upstream.body, { headers });
}
