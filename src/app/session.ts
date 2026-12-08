// Cookie session for the /app page. Home-screen web apps on iPhone can lose
// localStorage between launches, so the page trades MCP_BEARER_TOKEN once for
// a long-lived first-party cookie: __Host- prefixed, Secure, HttpOnly,
// SameSite=Strict. The cookie holds an HMAC of a fixed label keyed by
// MCP_BEARER_TOKEN, never the token itself, so rotating the token signs every
// phone out. /app/mcp accepts that cookie in place of the bearer token, only
// from same-origin requests that carry the app's own header.

import { type AuthResult, type McpAuthenticator, OWNER_ID } from "../auth";
import { readBoundedBody } from "../body";
import { bytesToBase64, secretsEqual } from "../bytes";
import type { Env } from "../env";
import { failureWindow, PASSPHRASE_FAILURE_LIMIT, recordFailure } from "../oauth/authorize";

export const APP_SESSION_PATH = "/app/session";
export const APP_MCP_PATH = "/app/mcp";
export const APP_COOKIE = "__Host-voiture_session";
/** The page sends this on every call; a cross-site form or link cannot. */
export const APP_HEADER = "X-Voiture-App";
const COOKIE_MAX_AGE_SECONDS = 400 * 24 * 3600;
const SESSION_LABEL = "voiture-app-session:v1";
const MAX_BODY_BYTES = 2048;

function json(body: unknown, status: number): Response {
  return Response.json(body, { status });
}

/** The cookie value for the current MCP_BEARER_TOKEN, or null when unset. */
async function sessionValue(env: Env): Promise<string | null> {
  const token = env.MCP_BEARER_TOKEN;
  if (!token) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(SESSION_LABEL));
  return bytesToBase64(new Uint8Array(mac)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function cookieFrom(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === APP_COOKIE) return rest.join("=");
  }
  return null;
}

/** Same origin as the server, judged by the Origin header browsers send on
 * POST and DELETE. A missing Origin is refused. */
function sameOrigin(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin;
}

function setCookie(value: string, maxAge: number): string {
  return `${APP_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

/** POST: exchange MCP_BEARER_TOKEN for the session cookie. DELETE: sign this
 * device out. GET: 204 when the cookie is valid, 401 otherwise. */
export async function handleAppSession(request: Request, env: Env): Promise<Response> {
  if (request.method === "GET") {
    return (await appSessionValid(request, env)) ? new Response(null, { status: 204 }) : json({ ok: false }, 401);
  }
  if (request.method !== "POST" && request.method !== "DELETE") {
    return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, POST, DELETE" } });
  }
  if (!sameOrigin(request) || request.headers.get(APP_HEADER) !== "1") return json({ error: "forbidden" }, 403);
  if (request.method === "DELETE")
    return new Response(null, { status: 204, headers: { "Set-Cookie": setCookie("", 0) } });

  const expected = await sessionValue(env);
  if (!expected || !env.MCP_BEARER_TOKEN) return json({ error: "not_configured" }, 503);
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const now = Math.floor(Date.now() / 1000);
  const window = await failureWindow(env, ip, now);
  if (window && window.count >= PASSPHRASE_FAILURE_LIMIT) return json({ error: "too_many_attempts" }, 429);

  const body = await readBoundedBody(request, MAX_BODY_BYTES);
  let token = "";
  try {
    const parsed = body ? (JSON.parse(new TextDecoder().decode(body)) as { token?: unknown }) : null;
    token = typeof parsed?.token === "string" ? parsed.token.trim() : "";
  } catch {
    token = "";
  }
  if (!token || !(await secretsEqual(token, env.MCP_BEARER_TOKEN))) {
    await recordFailure(env, ip, now);
    return json({ error: "invalid_token" }, 401);
  }
  return new Response(null, { status: 204, headers: { "Set-Cookie": setCookie(expected, COOKIE_MAX_AGE_SECONDS) } });
}

async function appSessionValid(request: Request, env: Env): Promise<boolean> {
  const presented = cookieFrom(request);
  const expected = await sessionValue(env);
  return Boolean(presented && expected && (await secretsEqual(presented, expected)));
}

/** Authenticates /app/mcp: a valid session cookie on a same-origin request
 * that carries the app's header. */
export const appCookieAuthenticator: McpAuthenticator = {
  async authenticate(request: Request, env: Env): Promise<AuthResult> {
    if (!sameOrigin(request) || request.headers.get(APP_HEADER) !== "1") {
      return { ok: false, response: json({ error: "forbidden" }, 403) };
    }
    if (!(await appSessionValid(request, env))) {
      return { ok: false, response: json({ error: "session_required" }, 401) };
    }
    return { ok: true, principal: { ownerId: OWNER_ID } };
  },
};
