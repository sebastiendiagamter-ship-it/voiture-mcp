import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleListen, isWav, LISTEN_MODEL, MAX_LISTEN_BYTES } from "../src/app/listen";
import type { Env } from "../src/env";

/** A WAV header followed by a little silence. */
function wav(samples = 160): Uint8Array {
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}

const post = (body: BodyInit, type: string, withEnv: Env) =>
  handleListen(
    new Request("https://tesla-mcp.example/app/listen", { method: "POST", headers: { "Content-Type": type }, body }),
    withEnv,
  );

describe("speech to text for the app", () => {
  it("sends the recording to Whisper in French and returns its text", async () => {
    const calls: { model: string; input: Record<string, unknown> }[] = [];
    const AI = {
      async run(model: string, input: Record<string, unknown>) {
        calls.push({ model, input });
        return { text: "  KIT, verrouille la voiture. " };
      },
    };
    const answer = await post(wav(), "audio/wav", { ...env, AI });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ text: "KIT, verrouille la voiture." });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe(LISTEN_MODEL);
    expect(calls[0]?.input.language).toBe("fr");
    expect(atob(calls[0]?.input.audio as string).slice(0, 4)).toBe("RIFF");
  });

  it("refuses anything but a WAV recording, and recordings that are too long", async () => {
    const AI = { run: async () => ({ text: "x" }) };
    expect((await post(wav(), "audio/mp4", { ...env, AI })).status).toBe(415);
    expect((await post("not a recording at all, just text", "audio/wav", { ...env, AI })).status).toBe(415);
    expect((await post(new Uint8Array(MAX_LISTEN_BYTES + 1), "audio/wav", { ...env, AI })).status).toBe(413);
    expect(isWav(wav())).toBe(true);
  });

  it("says so when transcription is unavailable or fails", async () => {
    expect((await post(wav(), "audio/wav", { ...env, AI: undefined })).status).toBe(503);
    const failing = {
      run: async () => {
        throw new Error("down");
      },
    };
    expect((await post(wav(), "audio/wav", { ...env, AI: failing })).status).toBe(502);
  });

  it("is behind the app's cookie", async () => {
    const { SELF } = await import("cloudflare:test");
    const response = await SELF.fetch("https://tesla-mcp.example/app/listen", {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: wav(),
    });
    expect([401, 403]).toContain(response.status);
  });
});
