import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handlePhoto, imageType, MAX_PHOTO_BYTES } from "../src/app/photo";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const WEBP = new TextEncoder().encode("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ");

const post = (body: BodyInit | undefined, type: string, query = "") =>
  handlePhoto(
    new Request(`https://tesla-mcp.example/app/photo${query}`, {
      method: "POST",
      headers: { "Content-Type": type },
      body,
    }),
    env,
  );

describe("car photo", () => {
  beforeEach(async () => {
    await env.OAUTH_KV.delete("app:car-photo");
    await env.OAUTH_KV.delete("app:car-photo-top");
    for (const state of ["libre", "branchee", "charge"]) await env.OAUTH_KV.delete(`app:widget-${state}`);
  });

  it("keeps the view from above apart from the side view", async () => {
    expect(await (await post(JPEG, "image/jpeg", "?vue=dessus")).json()).toEqual({ exists: true });
    expect(await (await post("{}", "application/json")).json()).toEqual({ exists: false });
    const top = await post("{}", "application/json", "?vue=dessus");
    expect(top.headers.get("Content-Type")).toBe("image/jpeg");
    expect(new Uint8Array(await top.arrayBuffer())).toEqual(JPEG);
    await post(JSON.stringify({ action: "delete" }), "application/json", "?vue=dessus");
    expect(await (await post("{}", "application/json", "?vue=dessus")).json()).toEqual({ exists: false });
  });

  it("keeps the widget's three pictures until the main photo changes", async () => {
    for (const state of ["libre", "branchee", "charge"])
      expect(await (await post(PNG, "image/png", `?vue=widget-${state}`)).json()).toEqual({ exists: true });
    expect((await post("{}", "application/json", "?vue=widget-charge")).headers.get("Content-Type")).toBe("image/png");
    // A new main photo drops them: the app draws them again from it.
    await post(JPEG, "image/jpeg");
    for (const state of ["libre", "branchee", "charge"])
      expect(await (await post("{}", "application/json", `?vue=widget-${state}`)).json()).toEqual({ exists: false });
    await post(PNG, "image/png", "?vue=widget-libre");
    await post(JSON.stringify({ action: "delete" }), "application/json");
    expect(await (await post("{}", "application/json", "?vue=widget-libre")).json()).toEqual({ exists: false });
    // An unknown view is the main photo, as before.
    expect((await post("{}", "application/json", "?vue=autre")).status).toBe(200);
  });

  it("starts empty, stores a picture, gives it back, and removes it", async () => {
    expect(await (await post("{}", "application/json")).json()).toEqual({ exists: false });
    expect(await (await post(PNG, "image/png")).json()).toEqual({ exists: true });
    const stored = await post("{}", "application/json");
    expect(stored.headers.get("Content-Type")).toBe("image/png");
    expect(stored.headers.get("Cache-Control")).toBe("no-store");
    expect(new Uint8Array(await stored.arrayBuffer())).toEqual(PNG);
    // The phone's copy is current: nothing is sent again.
    const version = stored.headers.get("X-Photo-Version") as string;
    expect(version).toMatch(/^[0-9a-f]{24}$/);
    const same = await post(JSON.stringify({ have: version }), "application/json");
    expect(same.status).toBe(204);
    expect(same.headers.get("X-Photo-Version")).toBe(version);
    const other = await post(JSON.stringify({ have: "0".repeat(24) }), "application/json");
    expect(new Uint8Array(await other.arrayBuffer())).toEqual(PNG);
    expect(await (await post(JSON.stringify({ action: "delete" }), "application/json")).json()).toEqual({
      exists: false,
    });
    expect(await (await post(undefined, "application/json")).json()).toEqual({ exists: false });
  });

  it("knows the three image types by their first bytes", () => {
    expect(imageType(PNG)).toBe("image/png");
    expect(imageType(JPEG)).toBe("image/jpeg");
    expect(imageType(WEBP)).toBe("image/webp");
    expect(imageType(new TextEncoder().encode("<svg></svg>"))).toBeNull();
  });

  it("refuses what is not the image it claims, too large a picture, and bad JSON", async () => {
    expect((await post(new TextEncoder().encode("<svg onload=x>"), "image/svg+xml")).status).toBe(415);
    expect((await post(JPEG, "image/png")).status).toBe(415);
    expect((await post(new Uint8Array(MAX_PHOTO_BYTES + 1), "image/png")).status).toBe(413);
    expect((await post("nope", "application/json")).status).toBe(400);
    expect(await (await post("{}", "application/json")).json()).toEqual({ exists: false });
  });
});
