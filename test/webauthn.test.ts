import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { base64url, derToRaw } from "../src/app/webauthn";

const BASE = "https://tesla-mcp.example";
const HOST = "tesla-mcp.example";
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// A software authenticator: CBOR encoding, authenticator data, signatures
// ---------------------------------------------------------------------------

type CborIn = number | string | Uint8Array | Map<CborIn, CborIn> | Record<string, never>;

function head(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 256) return [(major << 5) | 24, length];
  return [(major << 5) | 25, length >> 8, length & 255];
}

function cbor(value: CborIn): Uint8Array {
  if (typeof value === "number") {
    return Uint8Array.from(value >= 0 ? head(0, value) : head(1, -1 - value));
  }
  if (typeof value === "string") {
    const bytes = encoder.encode(value);
    return concat(Uint8Array.from(head(3, bytes.length)), bytes);
  }
  if (value instanceof Uint8Array) return concat(Uint8Array.from(head(2, value.length)), value);
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  return concat(Uint8Array.from(head(5, entries.length)), ...entries.flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32(value: number): Uint8Array {
  return Uint8Array.from([value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

async function sha(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (bytes: Uint8Array) => {
    let value = bytes;
    while (value.length > 1 && value[0] === 0 && (value[1] as number) < 0x80) value = value.slice(1);
    if ((value[0] as number) >= 0x80) value = concat(Uint8Array.of(0), value);
    return concat(Uint8Array.of(0x02, value.length), value);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
}

class Authenticator {
  readonly id = crypto.getRandomValues(new Uint8Array(16));
  private keys!: CryptoKeyPair;
  signCount = 0;

  async init() {
    this.keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    return this;
  }

  async attestation(challenge: string, options: { origin?: string; flags?: number } = {}) {
    const jwk = (await crypto.subtle.exportKey("jwk", this.keys.publicKey)) as JsonWebKey;
    const b = (text: string) =>
      Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const cose = cbor(
      new Map<CborIn, CborIn>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, b(jwk.x as string)],
        [-3, b(jwk.y as string)],
      ]),
    );
    const authData = concat(
      await sha(encoder.encode(HOST)),
      Uint8Array.of(options.flags ?? 0x45),
      u32(0),
      new Uint8Array(16),
      Uint8Array.of(0, this.id.length),
      this.id,
      cose,
    );
    const clientDataJSON = encoder.encode(
      JSON.stringify({ type: "webauthn.create", challenge, origin: options.origin ?? BASE }),
    );
    const attestationObject = cbor(
      new Map<CborIn, CborIn>([
        ["fmt", "none"],
        ["attStmt", {}],
        ["authData", authData],
      ]),
    );
    return { clientDataJSON: base64url(clientDataJSON), attestationObject: base64url(attestationObject) };
  }

  async assertion(challenge: string, options: { origin?: string; flags?: number; tamper?: boolean } = {}) {
    if (this.signCount > 0) this.signCount++;
    const authData = concat(await sha(encoder.encode(HOST)), Uint8Array.of(options.flags ?? 0x05), u32(this.signCount));
    const clientDataJSON = encoder.encode(
      JSON.stringify({ type: "webauthn.get", challenge, origin: options.origin ?? BASE }),
    );
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        this.keys.privateKey,
        concat(authData, await sha(clientDataJSON)),
      ),
    );
    if (options.tamper) raw[5] = (raw[5] as number) ^ 1;
    return {
      id: base64url(this.id),
      clientDataJSON: base64url(clientDataJSON),
      authenticatorData: base64url(authData),
      signature: base64url(rawToDer(raw)),
    };
  }
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

const uniqueIp = () => `198.18.0.${Math.floor(Math.random() * 250) + 1}-${crypto.randomUUID()}`;
let cookie = "";

async function api(path: string, body?: unknown, extra: Record<string, string> = {}) {
  const response = await SELF.fetch(`${BASE}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Origin: BASE,
      "X-Voiture-App": "1",
      "CF-Connecting-IP": uniqueIp(),
      "Content-Type": "application/json",
      Cookie: cookie,
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, data: (await response.json().catch(() => null)) as Record<string, unknown> };
}

async function callTool(name: string, unlock?: string, batch = false) {
  const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { confirm: true } } };
  return SELF.fetch(`${BASE}/app/mcp`, {
    method: "POST",
    headers: {
      Origin: BASE,
      "X-Voiture-App": "1",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Cookie: cookie,
      ...(unlock ? { "X-Voiture-Unlock": unlock } : {}),
    },
    body: JSON.stringify(batch ? [message] : message),
  });
}

async function enroll(authenticator: Authenticator) {
  const options = await api("/app/webauthn/register/options", { token: env.MCP_BEARER_TOKEN });
  expect(options.status).toBe(200);
  return api("/app/webauthn/register/verify", await authenticator.attestation(options.data.challenge as string));
}

async function openWithFaceId(authenticator: Authenticator, options: Parameters<Authenticator["assertion"]>[1] = {}) {
  const challenge = await api("/app/webauthn/auth/options", {});
  return api("/app/webauthn/auth/verify", await authenticator.assertion(challenge.data.challenge as string, options));
}

beforeEach(async () => {
  const response = await SELF.fetch(`${BASE}/app/session`, {
    method: "POST",
    headers: { Origin: BASE, "X-Voiture-App": "1", "CF-Connecting-IP": uniqueIp(), "Content-Type": "application/json" },
    body: JSON.stringify({ token: env.MCP_BEARER_TOKEN }),
  });
  cookie = (response.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  await env.OAUTH_KV.delete("webauthn:credentials");
});

describe("Face ID lock at app opening", () => {
  it("keeps every tool locked through /app until Face ID has been passed", async () => {
    expect((await callTool("tesla_auth_status")).status).toBe(403);
    expect((await callTool("tesla_unlock", undefined, true)).status).toBe(403);
    expect((await callTool("tesla_auth_status", "A".repeat(43))).status).toBe(403);
  });

  it("answers the status without relying on an Origin header on GET", async () => {
    const get = await SELF.fetch(`${BASE}/app/webauthn/status`, { headers: { "X-Voiture-App": "1", Cookie: cookie } });
    expect(get.status).not.toBe(200);
    expect((await api("/app/webauthn/status", {})).status).toBe(200);
  });

  it("needs the session cookie for every Face ID route", async () => {
    cookie = "";
    expect((await api("/app/webauthn/status", {})).status).toBe(401);
    expect((await api("/app/webauthn/auth/options", {})).status).toBe(401);
  });

  it("enrolls only with the access code, and opens the app right after enrolling", async () => {
    expect((await api("/app/webauthn/register/options", { token: "wrong" })).status).toBe(401);
    expect((await api("/app/webauthn/auth/options", {})).status).toBe(409);
    const authenticator = await new Authenticator().init();
    const enrolled = await enroll(authenticator);
    expect(enrolled.data.enrolled).toBe(1);
    expect(enrolled.data.expiresIn).toBe(7 * 24 * 3600);
    expect((await callTool("tesla_auth_status", enrolled.data.token as string)).status).toBe(200);
    const agenda = (unlock?: string) =>
      SELF.fetch(`${BASE}/app/agenda`, {
        method: "POST",
        headers: {
          Origin: BASE,
          "X-Voiture-App": "1",
          Cookie: cookie,
          ...(unlock ? { "X-Voiture-Unlock": unlock } : {}),
        },
        body: "{}",
      });
    expect((await agenda()).status).toBe(403);
    expect(await (await agenda(enrolled.data.token as string)).json()).toEqual({ configured: false, events: [] });
    const homeCall = (unlock?: string) =>
      SELF.fetch(`${BASE}/app/home`, {
        method: "POST",
        headers: {
          Origin: BASE,
          "X-Voiture-App": "1",
          Cookie: cookie,
          ...(unlock ? { "X-Voiture-Unlock": unlock } : {}),
        },
        body: "{}",
      });
    expect((await homeCall()).status).toBe(403);
    expect((await homeCall(enrolled.data.token as string)).status).toBe(200);
    const photoCall = (unlock?: string) =>
      SELF.fetch(`${BASE}/app/photo`, {
        method: "POST",
        headers: {
          Origin: BASE,
          "X-Voiture-App": "1",
          "Content-Type": "application/json",
          Cookie: cookie,
          ...(unlock ? { "X-Voiture-Unlock": unlock } : {}),
        },
        body: "{}",
      });
    expect((await photoCall()).status).toBe(403);
    expect(await (await photoCall(enrolled.data.token as string)).json()).toEqual({ exists: false });
    const pushCall = (unlock?: string) =>
      SELF.fetch(`${BASE}/app/push`, {
        method: "POST",
        headers: {
          Origin: BASE,
          "X-Voiture-App": "1",
          "Content-Type": "application/json",
          Cookie: cookie,
          ...(unlock ? { "X-Voiture-Unlock": unlock } : {}),
        },
        body: "{}",
      });
    expect((await pushCall()).status).toBe(403);
    const push = (await (await pushCall(enrolled.data.token as string)).json()) as {
      publicKey: string;
      devices: number;
    };
    expect(push.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(push.devices).toBe(0);
    expect((await api("/app/webauthn/status", {})).data).toEqual({ enrolled: 1 });
  });

  it("opens the app for every command after one Face ID", async () => {
    const authenticator = await new Authenticator().init();
    await enroll(authenticator);
    const granted = await openWithFaceId(authenticator);
    expect(granted.status).toBe(200);
    const token = granted.data.token as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await callTool("tesla_auth_status", token)).status).toBe(200);
    expect((await callTool("tesla_unlock", token)).status).toBe(200);
    expect((await callTool("tesla_trunk_open", token)).status).toBe(200);
  });

  it("rejects a wrong origin, a replayed challenge, a missing user verification, and a bad signature", async () => {
    const authenticator = await new Authenticator().init();
    await enroll(authenticator);
    expect((await openWithFaceId(authenticator, { origin: "https://evil.example" })).status).toBe(400);
    expect((await openWithFaceId(authenticator, { flags: 0x01 })).status).toBe(400);
    expect((await openWithFaceId(authenticator, { tamper: true })).status).toBe(400);

    const challenge = (await api("/app/webauthn/auth/options", {})).data.challenge as string;
    const once = await authenticator.assertion(challenge);
    expect((await api("/app/webauthn/auth/verify", once)).status).toBe(200);
    expect((await api("/app/webauthn/auth/verify", once)).status).toBe(400);

    const stranger = await new Authenticator().init();
    const options = (await api("/app/webauthn/auth/options", {})).data.challenge as string;
    expect((await api("/app/webauthn/auth/verify", await stranger.assertion(options))).status).toBe(400);
  });

  it("refuses an enrollment without user verification or from another origin", async () => {
    const authenticator = await new Authenticator().init();
    for (const bad of [{ flags: 0x41 }, { origin: "https://evil.example" }]) {
      const options = await api("/app/webauthn/register/options", { token: env.MCP_BEARER_TOKEN });
      const result = await api(
        "/app/webauthn/register/verify",
        await authenticator.attestation(options.data.challenge as string, bad),
      );
      expect(result.status).toBe(400);
    }
    expect((await api("/app/webauthn/status", {})).data).toEqual({ enrolled: 0 });
  });

  it("resets every enrolled device only with the access code", async () => {
    await enroll(await new Authenticator().init());
    expect((await api("/app/webauthn/reset", { token: "nope" })).status).toBe(401);
    expect((await api("/app/webauthn/reset", { token: env.MCP_BEARER_TOKEN })).data).toEqual({ enrolled: 0 });
  });

  it("converts DER signatures with and without leading zero bytes", () => {
    const raw = new Uint8Array(64).map((_, i) => (i === 0 || i === 32 ? 0x80 : i));
    expect([...derToRaw(rawToDer(raw))]).toEqual([...raw]);
    const small = new Uint8Array(64).map((_, i) => (i < 2 || (i >= 32 && i < 34) ? 0 : 7));
    expect([...derToRaw(rawToDer(small))]).toEqual([...small]);
  });
});
