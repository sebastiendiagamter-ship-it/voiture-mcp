import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { handleRequest } from "../src/routes";

afterEach(() => {
  vi.restoreAllMocks();
});

const BASE = "https://tesla-mcp.example";
const PASSPHRASE = env.OAUTH_ADMIN_PASSPHRASE as string;
const DOMAIN = "abc12.fleetkey.net";
const setupEnv = { ...env, TESLA_CLIENT_SECRET: "test-secret", TESLA_PARTNER_DOMAIN: DOMAIN } as Env;
const uniqueIp = () => `203.0.113.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;

async function call(request: Request, environment: Env = setupEnv) {
  return handleRequest(request, environment, createExecutionContext());
}

async function openForm(ip: string) {
  const response = await call(new Request(`${BASE}/setup/partner`, { headers: { "CF-Connecting-IP": ip } }));
  expect(response.status).toBe(200);
  const html = await response.text();
  const token = html.match(/name="csrf_token" value="([0-9a-f]{64})"/)?.[1];
  expect(token).toBeDefined();
  return token as string;
}

function submit(ip: string, token: string, passphrase: string) {
  return call(
    new Request(`${BASE}/setup/partner`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": ip },
      body: new URLSearchParams({ csrf_token: token, passphrase }).toString(),
    }),
  );
}

describe("/setup/partner", () => {
  it("is disabled without a valid partner domain", async () => {
    const response = await call(new Request(`${BASE}/setup/partner`), { ...setupEnv, TESLA_PARTNER_DOMAIN: "" });
    expect(response.status).toBe(503);
  });

  it("refuses a wrong passphrase without contacting Tesla", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const ip = uniqueIp();
    const response = await submit(ip, await openForm(ip), "wrong");
    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a replayed form token", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ error: "x" }, { status: 401 }));
    const ip = uniqueIp();
    const token = await openForm(ip);
    await submit(ip, token, PASSPHRASE);
    const replay = await submit(ip, token, PASSPHRASE);
    expect(replay.status).toBe(403);
  });

  it("gets a partner token for the configured region and registers the domain", async () => {
    const calls: { url: string; body: string; auth: string | null }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        body: String(init?.body ?? ""),
        auth: new Headers(init?.headers).get("Authorization"),
      });
      if (url === env.TESLA_AUTH_TOKEN_URL) return Response.json({ access_token: "partner-token-123" });
      return Response.json({ response: { domain: DOMAIN } });
    });
    const ip = uniqueIp();
    const response = await submit(ip, await openForm(ip), PASSPHRASE);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(`https://tesla.com/_ak/${DOMAIN}`);
    expect(html).not.toContain("partner-token-123");
    expect(calls).toHaveLength(2);
    const [tokenCall, registerCall] = calls as [(typeof calls)[0], (typeof calls)[0]];
    const grant = new URLSearchParams(tokenCall.body);
    expect(grant.get("grant_type")).toBe("client_credentials");
    expect(grant.get("audience")).toBe(env.TESLA_FLEET_BASE_URL);
    expect(registerCall.url).toBe(`${env.TESLA_FLEET_BASE_URL}/api/1/partner_accounts`);
    expect(registerCall.auth).toBe("Bearer partner-token-123");
    expect(JSON.parse(registerCall.body)).toEqual({ domain: DOMAIN });
  });

  it("reports Tesla's refusal without leaking the token", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === env.TESLA_AUTH_TOKEN_URL
        ? Response.json({ access_token: "partner-token-456" })
        : Response.json({ error: "Public key download failed" }, { status: 424 }),
    );
    const ip = uniqueIp();
    const response = await submit(ip, await openForm(ip), PASSPHRASE);
    expect(response.status).toBe(502);
    const html = await response.text();
    expect(html).toContain("424");
    expect(html).not.toContain("partner-token-456");
  });
});
