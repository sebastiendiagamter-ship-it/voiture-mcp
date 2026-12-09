// /app/listen: turns a short recording from the app's microphone into text,
// for the voice commands on iPhone, where the browser's own dictation does
// not work in an app added to the Home Screen. The page sends one sentence
// at a time (16 kHz mono WAV, cut where the speaker paused); Workers AI's
// Whisper transcribes it and the text goes back to the page, which only acts
// on sentences that start with the wake word KIT. Nothing is stored.
// The caller has already checked the session cookie and the Face ID unlock
// token.

import { readBoundedBody } from "../body";
import type { Env } from "../env";

export const APP_LISTEN_PATH = "/app/listen";
/** About 15 s of 16 kHz, 16-bit mono WAV. */
export const MAX_LISTEN_BYTES = 500_000;
export const LISTEN_MODEL = "@cf/openai/whisper-large-v3-turbo";
// Primes Whisper with the wake word and the kind of sentence it will hear.
const PROMPT = "KIT, verrouille la voiture. KIT, quelle est mon autonomie ?";

/** True for a RIFF/WAVE header. */
export function isWav(bytes: Uint8Array): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.slice(from, to));
  return bytes.length > 44 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE";
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function handleListen(request: Request, env: Env): Promise<Response> {
  if (!env.AI) return Response.json({ error: "no_transcription" }, { status: 503 });
  const declared = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (declared !== "audio/wav") return Response.json({ error: "not_audio" }, { status: 415 });
  const body = await readBoundedBody(request, MAX_LISTEN_BYTES);
  if (body === null) return Response.json({ error: "too_large" }, { status: 413 });
  if (!isWav(body)) return Response.json({ error: "not_audio" }, { status: 415 });
  let text = "";
  try {
    const result = (await env.AI.run(LISTEN_MODEL, {
      audio: base64(body),
      language: "fr",
      initial_prompt: PROMPT,
      vad_filter: true,
    })) as { text?: unknown } | null;
    text = typeof result?.text === "string" ? result.text.trim() : "";
  } catch {
    return Response.json({ error: "transcription_failed" }, { status: 502 });
  }
  return Response.json({ text });
}
