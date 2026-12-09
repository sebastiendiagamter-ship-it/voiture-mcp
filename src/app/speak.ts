// /app/speak: the app's spoken answers as an MP3, made by Workers AI's MeloTTS
// in French. On iPhone, an app added to the Home Screen plays this sound
// reliably where the browser's own speech synthesis stays silent. The text is
// the app's own short answer ("C'est fait, Mickael. …"); nothing is stored.
// The caller has already checked the session cookie and the Face ID unlock
// token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";

export const APP_SPEAK_PATH = "/app/speak";
export const SPEAK_MODEL = "@cf/myshell-ai/melotts";
export const MAX_SPEAK_CHARS = 400;

function bytesFromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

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
  let audio: Uint8Array | null = null;
  try {
    const result = (await env.AI.run(SPEAK_MODEL, { prompt: text, lang: "fr" })) as { audio?: unknown } | null;
    if (typeof result?.audio === "string" && result.audio) audio = bytesFromBase64(result.audio);
  } catch {
    audio = null;
  }
  if (!audio) return Response.json({ error: "speech_failed" }, { status: 502 });
  return new Response(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } });
}
