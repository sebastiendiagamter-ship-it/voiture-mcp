// /app/speak: the app's spoken answers as an MP3, made in French by xAI's
// Grok TTS through Workers AI (a partner model: it needs Unified Billing
// credits on the Cloudflare account; without them the app uses the iPhone's
// own voice). On iPhone, an app added to the Home Screen plays this sound
// reliably where the browser's own speech synthesis stays silent. The text is
// the app's own short answer ("C'est fait, Mickael. …"); nothing is stored.
// The caller has already checked the session cookie and the Face ID unlock
// token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";

export const APP_SPEAK_PATH = "/app/speak";
/** MeloTTS, Workers AI's own French voice, was retired on 2026-11-20. */
export const SPEAK_MODEL = "xai/grok-tts";
export const MAX_SPEAK_CHARS = 400;

function bytesFromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The sound in whatever shape the model returned it: raw bytes, a stream,
 * base64 text, or the link to a file (partner models). */
async function soundFrom(result: unknown, depth = 0): Promise<Uint8Array | null> {
  if (!result || depth > 2) return null;
  if (result instanceof Uint8Array) return result.byteLength ? result : null;
  if (result instanceof ArrayBuffer) return result.byteLength ? new Uint8Array(result) : null;
  if (result instanceof ReadableStream) return soundFrom(await new Response(result).arrayBuffer(), depth + 1);
  if (result instanceof Response) return result.ok ? soundFrom(await result.arrayBuffer(), depth + 1) : null;
  if (typeof result === "string") {
    if (/^https:\/\//.test(result)) {
      const file = await fetch(result);
      return file.ok ? soundFrom(await file.arrayBuffer(), depth + 1) : null;
    }
    return result ? bytesFromBase64(result) : null;
  }
  if (typeof result === "object") {
    const shaped = result as { audio?: unknown; result?: unknown };
    if (shaped.audio !== undefined) return soundFrom(shaped.audio, depth + 1);
    if (shaped.result !== undefined) return soundFrom(shaped.result, depth + 1);
  }
  return null;
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 160);

export async function handleSpeak(request: Request, env: Env): Promise<Response> {
  if (!env.AI) return Response.json({ error: "no_speech" }, { status: 503 });
  const body = await readBoundedBody(request, 4096);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  let text = "";
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as { text?: unknown };
    text = typeof parsed?.text === "string" ? parsed.text.trim() : "";
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }
  if (!text || text.length > MAX_SPEAK_CHARS) return Response.json({ error: "bad_request" }, { status: 400 });
  const failures: string[] = [];
  let audio: Uint8Array | null = null;
  const attempts: [string, Record<string, unknown>][] = [[SPEAK_MODEL, { text, language: "fr", voice_id: "rex" }]];
  for (const [model, input] of attempts) {
    try {
      audio = await soundFrom(await env.AI.run(model, input));
      if (audio) break;
      failures.push(`${model}: no sound`);
    } catch (error) {
      failures.push(`${model}: ${describe(error)}`);
    }
  }
  if (!audio) return Response.json({ error: "speech_failed", detail: failures.join(" | ") }, { status: 502 });
  return new Response(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
}
