import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanAddress, handleHome } from "../src/app/home";
import type { Env } from "../src/env";

const withScript = { ...env, AGENDA_URL: "https://script.google.com/macros/s/abc/exec", AGENDA_KEY: "k" } as Env;
let lookups = 0;
const maps = (async (input: RequestInfo | URL) => {
  lookups++;
  const address = new URL(String(input)).searchParams.get("adresse");
  return Response.json({ ok: true, placeId: address?.includes("Léognan") ? "ChIJ_leognan_123" : "" });
}) as typeof fetch;

const post = (body?: string, target: Env = withScript) =>
  handleHome(new Request("https://tesla-mcp.example/app/home", { method: "POST", body }), target, maps);

describe("home address", () => {
  beforeEach(async () => {
    await env.OAUTH_KV.delete("app:home-address");
    lookups = 0;
  });

  it("starts empty, saves with its place id, reads back and clears", async () => {
    expect(await (await post("{}")).json()).toEqual({ address: "", placeId: "" });
    expect(await (await post(JSON.stringify({ address: "  12 rue des Vignes,\n33850 Léognan " }))).json()).toEqual({
      address: "12 rue des Vignes, 33850 Léognan",
      placeId: "ChIJ_leognan_123",
    });
    expect(await (await post()).json()).toEqual({
      address: "12 rue des Vignes, 33850 Léognan",
      placeId: "ChIJ_leognan_123",
    });
    expect(lookups).toBe(1);
    expect(await (await post(JSON.stringify({ address: "   " }))).json()).toEqual({ address: "", placeId: "" });
    expect(await (await post("{}")).json()).toEqual({ address: "", placeId: "" });
  });

  it("upgrades an address saved before place ids", async () => {
    await env.OAUTH_KV.put("app:home-address", "8 rue Y, 33850 Léognan");
    expect(await (await post("{}")).json()).toEqual({ address: "8 rue Y, 33850 Léognan", placeId: "ChIJ_leognan_123" });
    expect(JSON.parse((await env.OAUTH_KV.get("app:home-address")) as string)).toEqual({
      address: "8 rue Y, 33850 Léognan",
      placeId: "ChIJ_leognan_123",
    });
  });

  it("keeps the address when no place id can be found", async () => {
    expect(await (await post(JSON.stringify({ address: "Nulle part" }))).json()).toEqual({
      address: "Nulle part",
      placeId: "",
    });
    const noScript = { ...env, AGENDA_URL: "", AGENDA_KEY: "" } as Env;
    expect(await (await post("{}", noScript)).json()).toEqual({ address: "Nulle part", placeId: "" });
  });

  it("refuses bad input", async () => {
    expect((await post("nope")).status).toBe(400);
    expect((await post(JSON.stringify({ address: 42 }))).status).toBe(400);
    expect((await post(JSON.stringify({ address: "x".repeat(5000) }))).status).toBe(413);
    expect(cleanAddress("a".repeat(500))).toHaveLength(200);
  });
});
