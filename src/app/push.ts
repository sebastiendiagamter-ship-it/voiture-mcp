// Notifications on the owner's phone (Web Push, RFC 8030 / 8291 / 8292).
//
// The app, installed on the home screen, subscribes through its service
// worker and posts the subscription to /app/push (session cookie + Face ID
// unlock), where the owner also picks which kinds of alert to get. A watcher
// that runs outside this server reads the car through /mcp and asks for a
// notification through /notify (bearer token); this module encrypts it and
// hands it to each phone's push service.
//
// The VAPID signing key is generated here on first use and kept in OAUTH_KV;
// nobody ever types or sees it.

import { readBoundedBody } from "../body";
import { asArrayBuffer, bytesFromBase64, bytesToBase64, concatBytes } from "../bytes";
import type { Env } from "../env";

export const APP_PUSH_PATH = "/app/push";
const VAPID_KEY = "push:vapid";
const SUBS_KEY = "push:subs";
const PREFS_KEY = "push:prefs";
const MAX_SUBS = 5;
const MAX_BODY_BYTES = 4_096;

export const ALERTS = [
  "charge_done",
  "charge_stopped",
  "unlocked",
  "open",
  "battery_low",
  "tires",
  "departure",
  "recap",
  "bilan",
  "leave",
  "tournee",
  "nav",
  // The same three for personal appointments (published personal calendar).
  "leave_perso",
  "tournee_perso",
  "nav_perso",
] as const;
export type Alert = (typeof ALERTS)[number];
export type Prefs = Record<Alert, boolean>;
const DEFAULT_PREFS: Prefs = {
  charge_done: true,
  charge_stopped: true,
  unlocked: true,
  open: true,
  battery_low: true,
  tires: true,
  // Not only an alert: the owner's watcher reads it (/watcher) to know whether
  // to prepare the car before the first appointment. Off until chosen.
  departure: false,
  recap: true,
  bilan: true,
  leave: true,
  tournee: true,
  // Not an alert either: whether the watcher sends the next appointment's
  // address to the car's GPS when someone gets in.
  nav: true,
  leave_perso: true,
  tournee_perso: true,
  nav_perso: true,
};
/** Notes about the day's trips open the app on Localisation › Trajet, on the
 * Pro or Perso tab. */
const TRIP_KINDS: readonly Alert[] = [
  "leave",
  "tournee",
  "departure",
  "nav",
  "leave_perso",
  "tournee_perso",
  "nav_perso",
];

export type PushSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };
export type PushMessage = { title: string; body: string; tag: string; url?: string };

/** Only the browsers' own push services: the endpoint comes from the phone,
 * and this server must never be pointed at anything else. */
const PUSH_HOSTS = [
  /\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /\.push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];

// ---------------------------------------------------------------------------
// Encoding and crypto helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

export function b64u(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromB64u(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  return bytesFromBase64(padded + "=".repeat((4 - (padded.length % 4)) % 4), 4_096);
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey("raw", asArrayBuffer(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, asArrayBuffer(data)));
}

const ONE = new Uint8Array([1]);

/** RFC 8291 aes128gcm body for one record. `salt` and `serverKeys` are
 * parameters so tests can reproduce a known message; production passes none. */
export async function encryptPayload(
  plaintext: Uint8Array,
  subscription: PushSubscription,
  salt: Uint8Array = crypto.getRandomValues(new Uint8Array(16)),
  serverKeys?: CryptoKeyPair,
): Promise<Uint8Array> {
  const uaPublic = fromB64u(subscription.keys.p256dh);
  const authSecret = fromB64u(subscription.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length !== 16) throw new Error("bad_subscription_keys");
  const keys =
    serverKeys ??
    ((await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair);
  const asPublic = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const uaKey = await crypto.subtle.importKey(
    "raw",
    asArrayBuffer(uaPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      // WebCrypto's standard member is `public`; Cloudflare's generated type
      // spells the same Web IDL member `$public`.
      { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      keys.privateKey,
      256,
    ),
  );
  const prkKey = await hmac(authSecret, ecdhSecret);
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), uaPublic, asPublic, ONE);
  const ikm = await hmac(prkKey, keyInfo);
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concatBytes(encoder.encode("Content-Encoding: aes128gcm\0"), ONE))).slice(0, 16);
  const nonce = (await hmac(prk, concatBytes(encoder.encode("Content-Encoding: nonce\0"), ONE))).slice(0, 12);
  const aes = await crypto.subtle.importKey("raw", asArrayBuffer(cek), "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: asArrayBuffer(nonce) },
      aes,
      asArrayBuffer(concatBytes(plaintext, new Uint8Array([2]))),
    ),
  );
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPublic, 21);
  return concatBytes(header, sealed);
}

type Vapid = { privateKey: CryptoKey; publicRaw: Uint8Array };

/** The server's VAPID key pair, made on first use and kept in OAUTH_KV. */
async function vapidKeys(env: Env): Promise<Vapid> {
  let jwk = (await env.OAUTH_KV.get(VAPID_KEY, "json")) as JsonWebKey | null;
  if (!jwk?.d || !jwk.x || !jwk.y) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
    await env.OAUTH_KV.put(VAPID_KEY, JSON.stringify(jwk));
  }
  const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const publicRaw = concatBytes(new Uint8Array([4]), fromB64u(jwk.x as string), fromB64u(jwk.y as string));
  return { privateKey, publicRaw };
}

/** The Authorization header for one push service (RFC 8292). */
export async function vapidAuthorization(endpoint: string, env: Env, now = Date.now()): Promise<string> {
  const { privateKey, publicRaw } = await vapidKeys(env);
  const subject = new URL(env.OAUTH_REDIRECT_BASE).origin;
  const part = (value: object) => b64u(encoder.encode(JSON.stringify(value)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 3600,
    sub: subject,
  })}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, asArrayBuffer(encoder.encode(unsigned))),
  );
  return `vapid t=${unsigned}.${b64u(signature)}, k=${b64u(publicRaw)}`;
}

// ---------------------------------------------------------------------------
// Subscriptions and preferences
// ---------------------------------------------------------------------------

function validSubscription(value: unknown): PushSubscription | null {
  const sub = value as Partial<PushSubscription> | null;
  if (!sub || typeof sub.endpoint !== "string" || sub.endpoint.length > 1_024) return null;
  if (typeof sub.keys?.p256dh !== "string" || typeof sub.keys?.auth !== "string") return null;
  let url: URL;
  try {
    url = new URL(sub.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !PUSH_HOSTS.some((host) => host.test(url.hostname))) return null;
  try {
    if (fromB64u(sub.keys.p256dh).length !== 65 || fromB64u(sub.keys.auth).length !== 16) return null;
  } catch {
    return null;
  }
  return { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
}

async function readSubs(env: Env): Promise<PushSubscription[]> {
  return ((await env.OAUTH_KV.get(SUBS_KEY, "json")) as PushSubscription[] | null) ?? [];
}

async function writeSubs(env: Env, subs: PushSubscription[]): Promise<void> {
  if (subs.length) await env.OAUTH_KV.put(SUBS_KEY, JSON.stringify(subs));
  else await env.OAUTH_KV.delete(SUBS_KEY);
}

export async function readPrefs(env: Env): Promise<Prefs> {
  const stored = ((await env.OAUTH_KV.get(PREFS_KEY, "json")) as Partial<Prefs> | null) ?? {};
  return { ...DEFAULT_PREFS, ...stored };
}

/** Sends one message to one phone; returns the push service's status. */
export async function sendPush(env: Env, sub: PushSubscription, message: PushMessage): Promise<number> {
  const body = await encryptPayload(encoder.encode(JSON.stringify(message)), sub);
  const response = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuthorization(sub.endpoint, env),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: "normal",
      Topic: message.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "kit",
    },
    body: asArrayBuffer(body),
  });
  return response.status;
}

/** Sends to every subscribed phone and forgets the ones the service says are gone. */
export async function notifyAll(env: Env, message: PushMessage): Promise<number> {
  const subs = await readSubs(env);
  let sent = 0;
  const kept: PushSubscription[] = [];
  for (const sub of subs) {
    let status = 0;
    try {
      status = await sendPush(env, sub, message);
    } catch {
      status = 0;
    }
    if (status >= 200 && status < 300) sent++;
    if (status !== 404 && status !== 410) kept.push(sub);
  }
  if (kept.length !== subs.length) await writeSubs(env, kept);
  return sent;
}

/** POST /app/push: {} → status; {"action":"subscribe","subscription":…};
 * {"action":"unsubscribe","endpoint":…}; {"action":"prefs","prefs":{…}};
 * {"action":"test"}. */
export async function handlePush(request: Request, env: Env): Promise<Response> {
  const raw = await readBoundedBody(request, MAX_BODY_BYTES);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { action?: unknown; subscription?: unknown; endpoint?: unknown; prefs?: unknown };
  try {
    body = raw.byteLength ? JSON.parse(new TextDecoder().decode(raw)) : {};
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  const status = async (extra: Record<string, unknown> = {}) => {
    const { publicRaw } = await vapidKeys(env);
    const subs = await readSubs(env);
    const endpoint = typeof body.endpoint === "string" ? body.endpoint : "";
    return Response.json({
      publicKey: b64u(publicRaw),
      devices: subs.length,
      subscribed: Boolean(endpoint) && subs.some((sub) => sub.endpoint === endpoint),
      prefs: await readPrefs(env),
      ...extra,
    });
  };
  switch (body.action) {
    case undefined:
      return status();
    case "subscribe": {
      const sub = validSubscription(body.subscription);
      if (!sub) return Response.json({ error: "bad_subscription" }, { status: 400 });
      const subs = (await readSubs(env)).filter((old) => old.endpoint !== sub.endpoint);
      subs.push(sub);
      await writeSubs(env, subs.slice(-MAX_SUBS));
      body.endpoint = sub.endpoint;
      return status();
    }
    case "unsubscribe": {
      if (typeof body.endpoint !== "string") return Response.json({ error: "bad_endpoint" }, { status: 400 });
      await writeSubs(
        env,
        (await readSubs(env)).filter((sub) => sub.endpoint !== body.endpoint),
      );
      return status();
    }
    case "prefs": {
      const next = await readPrefs(env);
      const asked = (body.prefs ?? {}) as Record<string, unknown>;
      for (const alert of ALERTS) if (typeof asked[alert] === "boolean") next[alert] = asked[alert] as boolean;
      await env.OAUTH_KV.put(PREFS_KEY, JSON.stringify(next));
      return status();
    }
    case "test": {
      const sent = await notifyAll(env, {
        title: "KIT",
        body: "Les notifications fonctionnent sur cet iPhone.",
        tag: "test",
      });
      return status({ sent });
    }
    default:
      return Response.json({ error: "bad_action" }, { status: 400 });
  }
}

// ---------------------------------------------------------------------------
// /notify: the owner's own watcher asks for a notification
// ---------------------------------------------------------------------------

export const NOTIFY_PATH = "/notify";

/** POST /notify (bearer token): {"title","body","tag","kind"?}. A kind the
 * owner turned off in the app is skipped. The watcher that decides what to
 * send runs outside this server (AGENTS.md: no schedules in the Worker). */
export async function handleNotify(request: Request, env: Env): Promise<Response> {
  const raw = await readBoundedBody(request, MAX_BODY_BYTES);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { title?: unknown; body?: unknown; tag?: unknown; kind?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  const text = (value: unknown, max: number) =>
    typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
  const title = text(body.title, 80);
  const message = text(body.body, 400);
  const tag = text(body.tag, 32) ?? "kit";
  if (!title || !message) return Response.json({ error: "bad_message" }, { status: 400 });
  if (body.kind !== undefined) {
    if (!(ALERTS as readonly unknown[]).includes(body.kind))
      return Response.json({ error: "bad_kind" }, { status: 400 });
    if (!(await readPrefs(env))[body.kind as Alert]) return Response.json({ sent: 0, skipped: true });
  }
  const kind = body.kind as Alert;
  const url = TRIP_KINDS.includes(kind) ? (kind.endsWith("_perso") ? "/app#trajet-perso" : "/app#trajet") : undefined;
  return Response.json({ sent: await notifyAll(env, { title, body: message, tag, ...(url && { url }) }) });
}

// ---------------------------------------------------------------------------
// The service worker
// ---------------------------------------------------------------------------

/** Shows each push as a notification; a tap opens the app. */
export const SERVICE_WORKER = `// KIT — notifications (source : src/app/push.ts).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("push", (event) => {
  let message = { title: "KIT", body: "", tag: "kit" };
  try {
    message = { ...message, ...event.data.json() };
  } catch {
    if (event.data) message.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag,
      icon: "/app/icon-180.png",
      badge: "/app/icon-180.png",
      data: { url: message.url || "/app" },
    }),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/app";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      for (const client of windows)
        if ("focus" in client) {
          client.postMessage({ open: url });
          return client.focus();
        }
      return self.clients.openWindow(url);
    }),
  );
});
`;
