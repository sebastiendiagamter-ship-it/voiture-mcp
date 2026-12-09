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
      expect(html).toContain('<script src="/app/voice.js" defer></script>\n<script src="/app/app.js" defer></script>');
      expect(html).toContain('rel="manifest"');
      expect(html).not.toMatch(/<script>/);
    }
  });

  it("serves the script, manifest and icons", async () => {
    const script = await SELF.fetch(`${BASE}/app/app.js`);
    expect(script.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(await script.text()).toContain('fetch("/app/mcp"');

    const voice = await SELF.fetch(`${BASE}/app/voice.js`);
    expect(voice.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(voice.headers.get("Content-Security-Policy")).toBe(APP_CSP);
    const voiceText = await voice.text();
    expect(voiceText).toContain("window.VoiceParser");
    expect(voiceText).not.toMatch(/\bfetch\(|XMLHttpRequest/);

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

  it("answers 304 for a file the phone already has", async () => {
    for (const path of ["/app", "/app/app.js"]) {
      const first = await SELF.fetch(`https://tesla-mcp.example${path}`);
      const etag = first.headers.get("ETag") as string;
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(first.headers.get("Cache-Control")).toBe("no-cache");
      await first.arrayBuffer();
      const again = await SELF.fetch(`https://tesla-mcp.example${path}`, { headers: { "If-None-Match": etag } });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      const changed = await SELF.fetch(`https://tesla-mcp.example${path}`, { headers: { "If-None-Match": '"old"' } });
      expect(changed.status).toBe(200);
      await changed.arrayBuffer();
    }
  });

  it("serves the page's fonts itself, and only the ones it has", async () => {
    const html = await (await SELF.fetch(`${BASE}/app`)).text();
    const names = [...html.matchAll(/url\(\/app\/fonts\/([a-z0-9-]+\.woff2)\)/g)].map((match) => match[1]);
    expect(names.length).toBe(5);
    for (const name of names) {
      const font = await SELF.fetch(`${BASE}/app/fonts/${name}`);
      expect(font.status).toBe(200);
      expect(font.headers.get("Content-Type")).toBe("font/woff2");
      const bytes = new Uint8Array(await font.arrayBuffer());
      expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("wOF2");
    }
    for (const name of ["missing.woff2", "constructor", "__proto__", "toString"]) {
      expect((await SELF.fetch(`${BASE}/app/fonts/${name}`)).status).toBe(404);
    }
    expect(APP_CSP).toContain("font-src 'self'");
    // The silent sound that keeps answers audible in silent mode is a blob.
    expect(APP_CSP).toContain("media-src blob:");
    // KIT's built-in voice compiles WebAssembly, served from this origin only.
    expect(APP_CSP).toContain("script-src 'self' 'wasm-unsafe-eval';");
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

  describe("session cookie", () => {
    const uniqueIp = () => `192.0.2.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;
    const appHeaders = (extra: Record<string, string> = {}) => ({
      Origin: BASE,
      "X-Voiture-App": "1",
      "CF-Connecting-IP": uniqueIp(),
      ...extra,
    });
    const statusCall = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "tesla_auth_status", arguments: {} },
    });
    const mcpHeaders = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    async function signIn(token: string) {
      return SELF.fetch(`${BASE}/app/session`, {
        method: "POST",
        headers: appHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ token }),
      });
    }

    function cookieOf(response: Response): string {
      const header = response.headers.get("Set-Cookie") ?? "";
      return header.split(";")[0] ?? "";
    }

    it("sets a long-lived, HttpOnly, SameSite=Strict cookie that is not the token", async () => {
      const response = await signIn(env.MCP_BEARER_TOKEN as string);
      expect(response.status).toBe(204);
      const header = response.headers.get("Set-Cookie") ?? "";
      expect(header).toMatch(/^__Host-voiture_session=[A-Za-z0-9_-]{43};/);
      for (const flag of ["Path=/", "Secure", "HttpOnly", "SameSite=Strict"]) expect(header).toContain(flag);
      expect(Number(header.match(/Max-Age=(\d+)/)?.[1])).toBeGreaterThan(300 * 24 * 3600);
      expect(header).not.toContain(env.MCP_BEARER_TOKEN as string);
    });

    it("refuses a wrong token, a cross-site request, and a request without the app header", async () => {
      expect((await signIn("wrong")).status).toBe(401);
      const crossSite = await SELF.fetch(`${BASE}/app/session`, {
        method: "POST",
        headers: { ...appHeaders(), Origin: "https://evil.example", "Content-Type": "application/json" },
        body: JSON.stringify({ token: env.MCP_BEARER_TOKEN }),
      });
      expect(crossSite.status).toBe(403);
      const noHeader = await SELF.fetch(`${BASE}/app/session`, {
        method: "POST",
        headers: { Origin: BASE, "Content-Type": "application/json" },
        body: JSON.stringify({ token: env.MCP_BEARER_TOKEN }),
      });
      expect(noHeader.status).toBe(403);
    });

    it("keeps /app/mcp locked without Face ID, and closed without the cookie", async () => {
      const cookie = cookieOf(await signIn(env.MCP_BEARER_TOKEN as string));
      const locked = await SELF.fetch(`${BASE}/app/mcp`, {
        method: "POST",
        headers: { ...appHeaders(), ...mcpHeaders, Cookie: cookie },
        body: statusCall,
      });
      expect(locked.status).toBe(403);
      expect(await locked.json()).toEqual({ error: "locked" });

      const none = await SELF.fetch(`${BASE}/app/mcp`, {
        method: "POST",
        headers: { ...appHeaders(), ...mcpHeaders },
        body: statusCall,
      });
      expect(none.status).toBe(401);

      const forged = await SELF.fetch(`${BASE}/app/mcp`, {
        method: "POST",
        headers: { ...appHeaders(), ...mcpHeaders, Cookie: "__Host-voiture_session=forged" },
        body: statusCall,
      });
      expect(forged.status).toBe(401);

      const crossSite = await SELF.fetch(`${BASE}/app/mcp`, {
        method: "POST",
        headers: { ...appHeaders(), ...mcpHeaders, Origin: "https://evil.example", Cookie: cookie },
        body: statusCall,
      });
      expect(crossSite.status).toBe(403);

      const bearerOnly = await SELF.fetch(`${BASE}/app/mcp`, {
        method: "POST",
        headers: { ...appHeaders(), ...mcpHeaders, Authorization: `Bearer ${env.MCP_BEARER_TOKEN}` },
        body: statusCall,
      });
      expect(bearerOnly.status).toBe(401);
    });

    it("reports and clears the session", async () => {
      const cookie = cookieOf(await signIn(env.MCP_BEARER_TOKEN as string));
      expect((await SELF.fetch(`${BASE}/app/session`, { headers: { Cookie: cookie } })).status).toBe(204);
      expect((await SELF.fetch(`${BASE}/app/session`)).status).toBe(401);
      const signOut = await SELF.fetch(`${BASE}/app/session`, { method: "DELETE", headers: appHeaders() });
      expect(signOut.status).toBe(204);
      expect(signOut.headers.get("Set-Cookie")).toContain("Max-Age=0");
    });
  });
});
