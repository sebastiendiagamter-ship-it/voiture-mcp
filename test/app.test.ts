import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { APP_CSP } from "../src/app/routes";

const BASE = "https://tesla-mcp.example";

describe("/app", () => {
  it("serves the page with its own content policy and the security headers", async () => {
    for (const path of ["/app", "/app/"]) {
      const response = await SELF.fetch(`${BASE}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(response.headers.get("Content-Security-Policy")).toBe(APP_CSP);
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      const html = await response.text();
      expect(html).toContain('<script src="/app/app.js" defer></script>');
      expect(html).toContain('rel="manifest"');
      expect(html).not.toMatch(/<script>/);
    }
  });

  it("serves the script, manifest and icons", async () => {
    const script = await SELF.fetch(`${BASE}/app/app.js`);
    expect(script.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toContain('fetch("/mcp"');

    const manifest = await SELF.fetch(`${BASE}/app/manifest.webmanifest`);
    expect(manifest.headers.get("Content-Type")).toBe("application/manifest+json");
    expect(await manifest.json()).toMatchObject({ start_url: "/app", display: "standalone" });

    for (const name of ["icon-180.png", "icon-512.png"]) {
      const icon = await SELF.fetch(`${BASE}/app/${name}`);
      expect(icon.headers.get("Content-Type")).toBe("image/png");
      const bytes = new Uint8Array(await icon.arrayBuffer());
      expect([...bytes.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    }
  });

  it("keeps the default policy and 404 for other paths and methods", async () => {
    const missing = await SELF.fetch(`${BASE}/app/other`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect((await SELF.fetch(`${BASE}/app`, { method: "POST" })).status).toBe(404);
  });

  it("lets the page call a tool directly over /mcp, without a separate initialize", async () => {
    const response = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${env.MCP_BEARER_TOKEN}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "tesla_auth_status", arguments: {} },
      }),
    });
    expect(response.status).toBe(200);
    const raw = await response.text();
    const message = (response.headers.get("Content-Type") ?? "").includes("text/event-stream")
      ? JSON.parse(
          raw
            .split("\n")
            .find((line) => line.startsWith("data:"))
            ?.slice(5) ?? "null",
        )
      : JSON.parse(raw);
    expect(message.id).toBe(7);
    expect(message.result.structuredContent).toHaveProperty("authState");
  });
});
