import { describe, expect, it } from "vitest";
import { handleVoix } from "../src/app/voix";

const get = (path: string, fetcher: typeof fetch) =>
  handleVoix(new Request(`https://tesla-mcp.example${path}`), fetcher);

describe("the built-in voice's model", () => {
  it("passes the two voice files through from a fixed revision", async () => {
    const asked: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return new Response("onnx-bytes", { headers: { "Content-Length": "10" } });
    }) as typeof fetch;
    const model = await get("/app/voix/fr_FR-tom-medium.onnx", fetcher);
    expect(model.status).toBe(200);
    expect(model.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(model.headers.get("Content-Length")).toBe("10");
    expect(await model.text()).toBe("onnx-bytes");
    const config = await get("/app/voix/fr_FR-tom-medium.onnx.json", fetcher);
    expect(config.headers.get("Content-Type")).toBe("application/json");
    expect(asked).toEqual([
      "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/fr/fr_FR/tom/medium/fr_FR-tom-medium.onnx",
      "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0/fr/fr_FR/tom/medium/fr_FR-tom-medium.onnx.json",
    ]);
  });

  it("serves nothing else, and says so when Hugging Face does not answer", async () => {
    const never = (async () => {
      throw new Error("must not be called");
    }) as typeof fetch;
    for (const path of ["/app/voix/../secret", "/app/voix/other.onnx", "/app/voix/", "/app/voix/constructor"]) {
      expect((await get(path, never)).status).toBe(404);
    }
    const down = (async () => new Response("no", { status: 503 })) as typeof fetch;
    expect((await get("/app/voix/fr_FR-tom-medium.onnx", down)).status).toBe(502);
    expect((await get("/app/voix/fr_FR-tom-medium.onnx", never)).status).toBe(502);
  });

  it("is behind the app's cookie", async () => {
    const { SELF } = await import("cloudflare:test");
    const response = await SELF.fetch("https://tesla-mcp.example/app/voix/fr_FR-tom-medium.onnx", { method: "POST" });
    expect([401, 403]).toContain(response.status);
    // The page's own request gets past the origin check, then needs the cookie.
    const fromPage = await SELF.fetch("https://tesla-mcp.example/app/voix/fr_FR-tom-medium.onnx", {
      method: "POST",
      headers: { Origin: "https://tesla-mcp.example", "X-Voiture-App": "1" },
    });
    expect(fromPage.status).toBe(401);
  });
});

describe("the app's requests for the voice", () => {
  it("carry the app's own header, without which /app/ refuses cookie requests", async () => {
    const script = (await import("../src/app/client.js.txt")).default as string;
    for (const target of ["PIPER.model", "PIPER.config"]) {
      const call = script.slice(script.indexOf(`fetch(${target},`), script.indexOf(`fetch(${target},`) + 160);
      expect(call).toContain('"X-Voiture-App": "1"');
      // A same-origin GET carries no Origin header, which /app/ checks.
      expect(call).toContain('method: "POST"');
    }
  });
});
