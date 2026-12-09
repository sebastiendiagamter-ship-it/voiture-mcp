import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleSpeak, MAX_SPEAK_CHARS, SPEAK_MODEL } from "../src/app/speak";
import type { Env } from "../src/env";

const post = (body: string, withEnv: Env) =>
  handleSpeak(
    new Request("https://tesla-mcp.example/app/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }),
    withEnv,
  );

describe("spoken answers for the app", () => {
  it("asks MeloTTS for French speech and returns the MP3", async () => {
    const calls: { model: string; input: Record<string, unknown> }[] = [];
    const AI = {
      async run(model: string, input: Record<string, unknown>) {
        calls.push({ model, input });
        return { audio: btoa("ID3fake-mp3") };
      },
    };
    const answer = await post(JSON.stringify({ text: "C'est fait, Mickael." }), { ...env, AI });
    expect(answer.status).toBe(200);
    expect(answer.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(new TextDecoder().decode(await answer.arrayBuffer())).toBe("ID3fake-mp3");
    expect(calls).toEqual([{ model: SPEAK_MODEL, input: { prompt: "C'est fait, Mickael.", lang: "fr" } }]);
  });

  it("refuses empty, too long or malformed text", async () => {
    const AI = { run: async () => ({ audio: btoa("x") }) };
    expect((await post(JSON.stringify({ text: "  " }), { ...env, AI })).status).toBe(400);
    expect((await post(JSON.stringify({ text: "a".repeat(MAX_SPEAK_CHARS + 1) }), { ...env, AI })).status).toBe(400);
    expect((await post("not json", { ...env, AI })).status).toBe(400);
  });

  it("says so when speech is unavailable or fails", async () => {
    expect((await post(JSON.stringify({ text: "Bonjour" }), { ...env, AI: undefined })).status).toBe(503);
    const failing = {
      run: async () => {
        throw new Error("down");
      },
    };
    expect((await post(JSON.stringify({ text: "Bonjour" }), { ...env, AI: failing })).status).toBe(502);
    const empty = { run: async () => ({}) };
    expect((await post(JSON.stringify({ text: "Bonjour" }), { ...env, AI: empty })).status).toBe(502);
  });
});
