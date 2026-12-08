import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { customIcon, handleIcon, MAX_ICON_BYTES } from "../src/app/icon";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const BASE = "https://tesla-mcp.example";

const post = (body: BodyInit | undefined, type: string) =>
  handleIcon(new Request(`${BASE}/app/icon`, { method: "POST", headers: { "Content-Type": type }, body }), env);

describe("home-screen icon", () => {
  beforeEach(async () => {
    await env.OAUTH_KV.delete("app:icon");
  });

  it("serves the built-in icon until the owner sets one, then theirs, then the built-in again", async () => {
    const builtIn = new Uint8Array(await (await SELF.fetch(`${BASE}/app/icon-180.png`)).arrayBuffer());
    expect(builtIn.length).toBeGreaterThan(PNG.length);
    expect(await (await post("{}", "application/json")).json()).toEqual({ exists: false });
    expect(await (await post(PNG, "image/png")).json()).toEqual({ exists: true });
    for (const size of ["180", "512"]) {
      const icon = await SELF.fetch(`${BASE}/app/icon-${size}.png`);
      expect(icon.headers.get("Content-Type")).toBe("image/png");
      expect(icon.headers.get("Cache-Control")).toBe("no-cache");
      expect(new Uint8Array(await icon.arrayBuffer())).toEqual(PNG);
    }
    const page = await (await SELF.fetch(`${BASE}/app`)).text();
    const version = /\/app\/icon-180\.png\?v=([a-z0-9]+)"/.exec(page)?.[1];
    expect(version).toBeTruthy();
    expect(await (await SELF.fetch(`${BASE}/app/manifest.webmanifest`)).text()).toContain(
      `/app/icon-512.png?v=${version}`,
    );
    expect(await (await post("{}", "application/json")).json()).toEqual({ exists: true });
    expect(await (await post(JSON.stringify({ action: "delete" }), "application/json")).json()).toEqual({
      exists: false,
    });
    expect(await customIcon(env)).toBeNull();
    expect(new Uint8Array(await (await SELF.fetch(`${BASE}/app/icon-180.png`)).arrayBuffer())).toEqual(builtIn);
    expect(await (await SELF.fetch(`${BASE}/app`)).text()).toContain('href="/app/icon-180.png"');
  });

  it("takes PNG only, within its size, and refuses bad JSON", async () => {
    expect((await post(JPEG, "image/jpeg")).status).toBe(415);
    expect((await post(JPEG, "image/png")).status).toBe(415);
    expect((await post(new Uint8Array(MAX_ICON_BYTES + 1), "image/png")).status).toBe(413);
    expect((await post("nope", "application/json")).status).toBe(400);
  });

  it("keeps uploads behind the app's session", async () => {
    const response = await SELF.fetch(`${BASE}/app/icon`, {
      method: "POST",
      headers: { "Content-Type": "image/png", "X-Voiture-App": "1", Origin: BASE },
      body: PNG,
    });
    expect(response.status).toBe(401);
    expect(await customIcon(env)).toBeNull();
  });
});
