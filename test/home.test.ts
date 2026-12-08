import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanAddress, handleHome } from "../src/app/home";

const post = (body?: string) =>
  handleHome(new Request("https://tesla-mcp.example/app/home", { method: "POST", body }), env);

describe("home address", () => {
  beforeEach(async () => {
    await env.OAUTH_KV.delete("app:home-address");
  });

  it("starts empty, saves, reads back and clears", async () => {
    expect(await (await post("{}")).json()).toEqual({ address: "" });
    expect(await (await post(JSON.stringify({ address: "  12 rue des Vignes,\n33850 Léognan " }))).json()).toEqual({
      address: "12 rue des Vignes, 33850 Léognan",
    });
    expect(await (await post()).json()).toEqual({ address: "12 rue des Vignes, 33850 Léognan" });
    expect(await (await post(JSON.stringify({ address: "   " }))).json()).toEqual({ address: "" });
    expect(await (await post("{}")).json()).toEqual({ address: "" });
  });

  it("refuses bad input", async () => {
    expect((await post("nope")).status).toBe(400);
    expect((await post(JSON.stringify({ address: 42 }))).status).toBe(400);
    expect((await post(JSON.stringify({ address: "x".repeat(5000) }))).status).toBe(413);
    expect(cleanAddress("a".repeat(500))).toHaveLength(200);
  });
});
