import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { b64u, encryptPayload, fromB64u, handleNotify, handlePush, vapidAuthorization } from "../src/app/push";

const BASE = "https://tesla-mcp.example";
const encoder = new TextEncoder();
const APPLE = "https://web.push.apple.com/QGuQyavXutnMH8";

const buf = (bytes: Uint8Array) => bytes.slice().buffer as ArrayBuffer;
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** HKDF-SHA-256 through WebCrypto's own HKDF (not the module's HMAC code), so
 * the receiving side below is an independent reading of RFC 8291. */
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", buf(ikm), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: buf(salt), info: buf(info) },
      key,
      length * 8,
    ),
  );
}

/** A phone: a P-256 key pair and an auth secret, made at runtime. */
async function phone() {
  const keys = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const publicRaw = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    keys,
    publicRaw,
    auth,
    subscription: { endpoint: APPLE, keys: { p256dh: b64u(publicRaw), auth: b64u(auth) } },
  };
}

/** What the phone does with an aes128gcm push body (RFC 8188 / 8291). */
async function receive(body: Uint8Array, device: Awaited<ReturnType<typeof phone>>): Promise<string> {
  const salt = body.slice(0, 16);
  const recordSize = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idLength = body[20] as number;
  const serverPublic = body.slice(21, 21 + idLength);
  const sealed = body.slice(21 + idLength);
  expect(recordSize).toBe(4096);
  const serverKey = await crypto.subtle.importKey(
    "raw",
    buf(serverPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: serverKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      device.keys.privateKey,
      256,
    ),
  );
  const ikm = await hkdf(
    device.auth,
    shared,
    concat(encoder.encode("WebPush: info\0"), device.publicRaw, serverPublic),
    32,
  );
  const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", buf(cek), "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf(nonce) }, aes, buf(sealed)));
  expect(plain[plain.length - 1]).toBe(2);
  return new TextDecoder().decode(plain.slice(0, -1));
}

const push = (body: unknown) =>
  handlePush(new Request(`${BASE}/app/push`, { method: "POST", body: JSON.stringify(body) }), env);
const notify = (body: unknown) =>
  handleNotify(new Request(`${BASE}/notify`, { method: "POST", body: JSON.stringify(body) }), env);

describe("web push", () => {
  beforeEach(async () => {
    for (const key of ["push:subs", "push:prefs", "push:vapid"]) await env.OAUTH_KV.delete(key);
  });
  afterEach(() => vi.restoreAllMocks());

  it("encrypts a message that the phone can read", async () => {
    const device = await phone();
    const body = await encryptPayload(encoder.encode("Recharge terminée"), device.subscription);
    expect(await receive(body, device)).toBe("Recharge terminée");
    const again = await encryptPayload(encoder.encode("Recharge terminée"), device.subscription);
    expect(b64u(again)).not.toBe(b64u(body));
  });

  it("signs a VAPID token for the push service with the key it publishes", async () => {
    const header = await vapidAuthorization(`${APPLE}?x=1`, env, Date.UTC(2026, 11, 9));
    const [, token, key] = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(header) ?? [];
    const [h, p, s] = (token as string).split(".");
    const claims = JSON.parse(new TextDecoder().decode(fromB64u(p as string)));
    expect(claims.aud).toBe("https://web.push.apple.com");
    expect(claims.exp).toBe(Date.UTC(2026, 11, 9) / 1000 + 12 * 3600);
    expect(claims.sub).toBe(new URL(env.OAUTH_REDIRECT_BASE).origin);
    const publicKey = await crypto.subtle.importKey(
      "raw",
      buf(fromB64u(key as string)),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      publicKey,
      buf(fromB64u(s as string)),
      buf(encoder.encode(`${h}.${p}`)),
    );
    expect(ok).toBe(true);
    // The same key is kept for the next push and given to the app.
    const status = (await (await push({})).json()) as { publicKey: string };
    expect(status.publicKey).toBe(key);
  });

  it("only keeps subscriptions from a browser's own push service", async () => {
    const device = await phone();
    const evil = { ...device.subscription, endpoint: "https://attacker.example/push" };
    expect((await push({ action: "subscribe", subscription: evil })).status).toBe(400);
    const plain = { ...device.subscription, endpoint: "http://web.push.apple.com/x" };
    expect((await push({ action: "subscribe", subscription: plain })).status).toBe(400);
    const short = { ...device.subscription, keys: { ...device.subscription.keys, auth: "AAAA" } };
    expect((await push({ action: "subscribe", subscription: short })).status).toBe(400);
    const ok = (await (await push({ action: "subscribe", subscription: device.subscription })).json()) as {
      devices: number;
      subscribed: boolean;
    };
    expect(ok).toMatchObject({ devices: 1, subscribed: true });
    const gone = (await (await push({ action: "unsubscribe", endpoint: APPLE })).json()) as { devices: number };
    expect(gone.devices).toBe(0);
    expect((await push({ action: "nope" })).status).toBe(400);
  });

  it("sends to each phone, skips the kinds turned off, and forgets phones the service dropped", async () => {
    const device = await phone();
    await push({ action: "subscribe", subscription: device.subscription });
    const sent: { url: string; headers: Headers; body: Uint8Array }[] = [];
    let reply = 201;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      sent.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: new Uint8Array(init?.body as ArrayBuffer),
      });
      return new Response(null, { status: reply });
    });
    const done = await notify({ title: "KIT", body: "Recharge terminée à 80 %.", tag: "charge", kind: "charge_done" });
    expect(await done.json()).toEqual({ sent: 1 });
    expect(sent[0]?.url).toBe(APPLE);
    expect(sent[0]?.headers.get("Content-Encoding")).toBe("aes128gcm");
    expect(sent[0]?.headers.get("Authorization")).toMatch(/^vapid t=/);
    expect(JSON.parse(await receive(sent[0]?.body as Uint8Array, device))).toEqual({
      title: "KIT",
      body: "Recharge terminée à 80 %.",
      tag: "charge",
    });

    await push({ action: "prefs", prefs: { charge_done: false, other: true } });
    expect(await (await notify({ title: "KIT", body: "x", kind: "charge_done" })).json()).toEqual({
      sent: 0,
      skipped: true,
    });
    expect((await notify({ title: "KIT", body: "x", kind: "made_up" })).status).toBe(400);
    expect((await notify({ title: "", body: "x" })).status).toBe(400);
    expect(sent).toHaveLength(1);

    reply = 410;
    expect(await (await notify({ title: "KIT", body: "Portière ouverte." })).json()).toEqual({ sent: 0 });
    expect(((await (await push({})).json()) as { devices: number }).devices).toBe(0);
  });

  it("asks for the bearer token on /notify and serves the service worker for /app", async () => {
    const anonymous = await SELF.fetch(`${BASE}/notify`, { method: "POST", body: "{}" });
    expect(anonymous.status).toBe(401);
    const allowed = await SELF.fetch(`${BASE}/notify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.MCP_BEARER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "KIT", body: "Bonjour." }),
    });
    expect(await allowed.json()).toEqual({ sent: 0 });
    const worker = await SELF.fetch(`${BASE}/app/sw.js`);
    expect(worker.headers.get("Service-Worker-Allowed")).toBe("/app");
    expect(await worker.text()).toContain("showNotification");
  });
});
