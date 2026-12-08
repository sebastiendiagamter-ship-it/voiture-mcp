// Face ID (passkey) step-up for the /app page. The owner enrolls a passkey
// once per device (the request must also carry MCP_BEARER_TOKEN), then every
// dangerous tool call made through /app/mcp needs a fresh step-up token,
// obtained by a WebAuthn assertion with user verification (Face ID, Touch ID
// or the device passcode). The token lives 60 seconds in OAUTH_KV, stored
// only as a hash. Only ES256 (P-256) passkeys are accepted; attestation is not
// checked (enrollment is gated by the session cookie and the bearer token).

import { asArrayBuffer, bytesToBase64, bytesToHex, secretsEqual, sha256 } from "../bytes";
import type { Env } from "../env";
import { CATALOG } from "../mcp/catalog";
import { failureWindow, PASSPHRASE_FAILURE_LIMIT, recordFailure } from "../oauth/authorize";

export const WEBAUTHN_PREFIX = "/app/webauthn/";
export const STEP_UP_HEADER = "X-Voiture-Stepup";
const CREDENTIALS_KEY = "webauthn:credentials";
const CHALLENGE_TTL_SECONDS = 300;
const STEP_UP_TTL_SECONDS = 60;
const MAX_BODY_BYTES = 16_384;
const MAX_CREDENTIALS = 10;

/** Every tool tagged with a dangerous action needs a step-up through /app. */
export const STEP_UP_TOOLS: ReadonlySet<string> = new Set(
  CATALOG.filter((spec) => spec.dangerousAction !== undefined).map((spec) => spec.name),
);

type StoredCredential = { id: string; x: string; y: string; signCount: number; createdAt: string };

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64url(value: unknown, maxLength = 8192): Uint8Array {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new WebAuthnError("bad_encoding");
  }
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "="));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

class WebAuthnError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "WebAuthnError";
  }
}

// ---------------------------------------------------------------------------
// Minimal CBOR decoder (definite lengths; what authenticators emit)
// ---------------------------------------------------------------------------

type Cbor = number | bigint | Uint8Array | string | Cbor[] | Map<Cbor, Cbor> | boolean | null | undefined;

export function decodeCbor(bytes: Uint8Array): { value: Cbor; length: number } {
  let offset = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (n: number) => {
    if (offset + n > bytes.byteLength) throw new WebAuthnError("bad_cbor");
  };
  const readLength = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) {
      need(1);
      return bytes[offset++] as number;
    }
    if (info === 25) {
      need(2);
      const value = view.getUint16(offset);
      offset += 2;
      return value;
    }
    if (info === 26) {
      need(4);
      const value = view.getUint32(offset);
      offset += 4;
      return value;
    }
    throw new WebAuthnError("bad_cbor");
  };
  const item = (depth: number): Cbor => {
    if (depth > 16) throw new WebAuthnError("bad_cbor");
    need(1);
    const head = bytes[offset++] as number;
    const major = head >> 5;
    const info = head & 31;
    switch (major) {
      case 0:
        return readLength(info);
      case 1:
        return -1 - readLength(info);
      case 2: {
        const n = readLength(info);
        need(n);
        const out = bytes.slice(offset, offset + n);
        offset += n;
        return out;
      }
      case 3: {
        const n = readLength(info);
        need(n);
        const out = new TextDecoder().decode(bytes.subarray(offset, offset + n));
        offset += n;
        return out;
      }
      case 4: {
        const n = readLength(info);
        if (n > 1024) throw new WebAuthnError("bad_cbor");
        const out: Cbor[] = [];
        for (let i = 0; i < n; i++) out.push(item(depth + 1));
        return out;
      }
      case 5: {
        const n = readLength(info);
        if (n > 1024) throw new WebAuthnError("bad_cbor");
        const out = new Map<Cbor, Cbor>();
        for (let i = 0; i < n; i++) out.set(item(depth + 1), item(depth + 1));
        return out;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new WebAuthnError("bad_cbor");
      default:
        throw new WebAuthnError("bad_cbor");
    }
  };
  const value = item(0);
  return { value, length: offset };
}

// ---------------------------------------------------------------------------
// Authenticator data and signatures
// ---------------------------------------------------------------------------

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

type AuthData = {
  rpIdHash: Uint8Array;
  flags: number;
  signCount: number;
  credentialId?: Uint8Array;
  publicKey?: { x: Uint8Array; y: Uint8Array };
};

function parseAuthData(bytes: Uint8Array): AuthData {
  if (bytes.byteLength < 37) throw new WebAuthnError("bad_auth_data");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = bytes[32] as number;
  const data: AuthData = { rpIdHash: bytes.slice(0, 32), flags, signCount: view.getUint32(33) };
  if (flags & FLAG_AT) {
    if (bytes.byteLength < 55) throw new WebAuthnError("bad_auth_data");
    const idLength = view.getUint16(53);
    if (idLength === 0 || idLength > 1023 || bytes.byteLength < 55 + idLength) throw new WebAuthnError("bad_auth_data");
    data.credentialId = bytes.slice(55, 55 + idLength);
    const { value } = decodeCbor(bytes.subarray(55 + idLength));
    if (!(value instanceof Map)) throw new WebAuthnError("bad_key");
    const x = value.get(-2);
    const y = value.get(-3);
    if (value.get(1) !== 2 || value.get(3) !== -7 || value.get(-1) !== 1) throw new WebAuthnError("unsupported_key");
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.byteLength !== 32 || y.byteLength !== 32) {
      throw new WebAuthnError("bad_key");
    }
    data.publicKey = { x, y };
  }
  return data;
}

/** DER ECDSA signature to the raw r||s form WebCrypto verifies. */
export function derToRaw(der: Uint8Array): Uint8Array {
  const fail = () => new WebAuthnError("bad_signature");
  if (der[0] !== 0x30) throw fail();
  let offset = 2;
  if ((der[1] as number) & 0x80) offset = 2 + ((der[1] as number) & 0x7f);
  const part = (): Uint8Array => {
    if (der[offset] !== 0x02) throw fail();
    const length = der[offset + 1] as number;
    let value = der.slice(offset + 2, offset + 2 + length);
    offset += 2 + length;
    while (value.byteLength > 32 && value[0] === 0) value = value.slice(1);
    if (value.byteLength > 32) throw fail();
    const padded = new Uint8Array(32);
    padded.set(value, 32 - value.byteLength);
    return padded;
  };
  return concat(part(), part());
}

async function verifyClientData(
  clientDataJSON: Uint8Array,
  type: "webauthn.create" | "webauthn.get",
  origin: string,
  env: Env,
  purpose: string,
): Promise<void> {
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown };
  try {
    clientData = JSON.parse(new TextDecoder().decode(clientDataJSON));
  } catch {
    throw new WebAuthnError("bad_client_data");
  }
  if (clientData.type !== type || clientData.origin !== origin) throw new WebAuthnError("bad_client_data");
  if (typeof clientData.challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(clientData.challenge)) {
    throw new WebAuthnError("bad_challenge");
  }
  const key = `webauthn:challenge:${clientData.challenge}`;
  const stored = await env.OAUTH_KV.get(key);
  if (stored !== purpose) throw new WebAuthnError("bad_challenge");
  await env.OAUTH_KV.delete(key);
}

async function checkRp(authData: AuthData, hostname: string): Promise<void> {
  const expected = await sha256(encoder.encode(hostname));
  if (bytesToHex(authData.rpIdHash) !== bytesToHex(expected)) throw new WebAuthnError("bad_rp");
  if (!(authData.flags & FLAG_UP) || !(authData.flags & FLAG_UV)) throw new WebAuthnError("user_not_verified");
}

async function loadCredentials(env: Env): Promise<StoredCredential[]> {
  return (await env.OAUTH_KV.get<StoredCredential[]>(CREDENTIALS_KEY, "json")) ?? [];
}

async function newChallenge(env: Env, purpose: string): Promise<string> {
  const challenge = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.OAUTH_KV.put(`webauthn:challenge:${challenge}`, purpose, { expirationTtl: CHALLENGE_TTL_SECONDS });
  return challenge;
}

// ---------------------------------------------------------------------------
// Step-up tokens
// ---------------------------------------------------------------------------

async function stepUpKey(token: string): Promise<string> {
  return `stepup:${bytesToHex(await sha256(encoder.encode(token)))}`;
}

export async function stepUpValid(request: Request, env: Env): Promise<boolean> {
  const token = request.headers.get(STEP_UP_HEADER) ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  return (await env.OAUTH_KV.get(await stepUpKey(token))) !== null;
}

/** Tool names a JSON-RPC body (single or batch) asks to call. */
export function calledTools(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  const names: string[] = [];
  for (const message of messages) {
    if (message && typeof message === "object" && (message as { method?: unknown }).method === "tools/call") {
      const name = (message as { params?: { name?: unknown } }).params?.name;
      names.push(typeof name === "string" ? name : "");
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Routes (the caller has already checked the session cookie and same origin)
// ---------------------------------------------------------------------------

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new WebAuthnError("too_large");
  try {
    const value = JSON.parse(text || "{}");
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    throw new WebAuthnError("bad_json");
  }
}

async function checkBearer(request: Request, env: Env, token: unknown): Promise<Response | null> {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const now = Math.floor(Date.now() / 1000);
  const window = await failureWindow(env, ip, now);
  if (window && window.count >= PASSPHRASE_FAILURE_LIMIT) return json({ error: "too_many_attempts" }, 429);
  if (typeof token !== "string" || !env.MCP_BEARER_TOKEN || !(await secretsEqual(token.trim(), env.MCP_BEARER_TOKEN))) {
    await recordFailure(env, ip, now);
    return json({ error: "invalid_token" }, 401);
  }
  return null;
}

export async function handleWebAuthn(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const action = url.pathname.slice(WEBAUTHN_PREFIX.length);
  try {
    if (action === "status" && request.method === "GET") {
      return json({ enrolled: (await loadCredentials(env)).length });
    }
    if (request.method !== "POST") return json({ error: "not_found" }, 404);
    const body = await readJson(request);

    if (action === "register/options") {
      const refused = await checkBearer(request, env, body.token);
      if (refused) return refused;
      const credentials = await loadCredentials(env);
      return json({
        challenge: await newChallenge(env, "register"),
        userId: base64url(encoder.encode("owner")),
        exclude: credentials.map((credential) => credential.id),
      });
    }

    if (action === "register/verify") {
      const clientDataJSON = fromBase64url(body.clientDataJSON);
      const attestation = decodeCbor(fromBase64url(body.attestationObject, 16_384)).value;
      if (!(attestation instanceof Map) || !(attestation.get("authData") instanceof Uint8Array)) {
        throw new WebAuthnError("bad_attestation");
      }
      await verifyClientData(clientDataJSON, "webauthn.create", url.origin, env, "register");
      const authData = parseAuthData(attestation.get("authData") as Uint8Array);
      await checkRp(authData, url.hostname);
      if (!authData.credentialId || !authData.publicKey) throw new WebAuthnError("bad_attestation");
      const credentials = await loadCredentials(env);
      const id = base64url(authData.credentialId);
      if (credentials.some((credential) => credential.id === id)) return json({ enrolled: credentials.length });
      if (credentials.length >= MAX_CREDENTIALS) return json({ error: "too_many_credentials" }, 409);
      credentials.push({
        id,
        x: base64url(authData.publicKey.x),
        y: base64url(authData.publicKey.y),
        signCount: authData.signCount,
        createdAt: new Date().toISOString(),
      });
      await env.OAUTH_KV.put(CREDENTIALS_KEY, JSON.stringify(credentials));
      return json({ enrolled: credentials.length });
    }

    if (action === "reset") {
      const refused = await checkBearer(request, env, body.token);
      if (refused) return refused;
      await env.OAUTH_KV.delete(CREDENTIALS_KEY);
      return json({ enrolled: 0 });
    }

    if (action === "auth/options") {
      const credentials = await loadCredentials(env);
      if (!credentials.length) return json({ error: "not_enrolled" }, 409);
      return json({
        challenge: await newChallenge(env, "auth"),
        allow: credentials.map((credential) => credential.id),
      });
    }

    if (action === "auth/verify") {
      const credentials = await loadCredentials(env);
      const id = typeof body.id === "string" ? body.id : "";
      const credential = credentials.find((candidate) => candidate.id === id);
      if (!credential) throw new WebAuthnError("unknown_credential");
      const clientDataJSON = fromBase64url(body.clientDataJSON);
      const authenticatorData = fromBase64url(body.authenticatorData);
      const signature = derToRaw(fromBase64url(body.signature));
      await verifyClientData(clientDataJSON, "webauthn.get", url.origin, env, "auth");
      const authData = parseAuthData(authenticatorData);
      await checkRp(authData, url.hostname);
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x: credential.x, y: credential.y, ext: true },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      const signed = concat(authenticatorData, await sha256(clientDataJSON));
      const valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        asArrayBuffer(signature),
        asArrayBuffer(signed),
      );
      if (!valid) throw new WebAuthnError("bad_signature");
      if (authData.signCount > 0 || credential.signCount > 0) {
        if (authData.signCount <= credential.signCount) throw new WebAuthnError("cloned_authenticator");
        credential.signCount = authData.signCount;
        await env.OAUTH_KV.put(CREDENTIALS_KEY, JSON.stringify(credentials));
      }
      const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
      await env.OAUTH_KV.put(await stepUpKey(token), "1", { expirationTtl: STEP_UP_TTL_SECONDS });
      return json({ token, expiresIn: STEP_UP_TTL_SECONDS });
    }

    return json({ error: "not_found" }, 404);
  } catch (error) {
    if (error instanceof WebAuthnError) return json({ error: error.code }, 400);
    throw error;
  }
}
