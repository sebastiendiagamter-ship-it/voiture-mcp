// HTTP routes: security headers, CORS, the public key, browser sign-in (/login
// and /callback), the OAuth front door (discovery, /authorize, /token,
// /register, /admin/clients), and the /mcp transport.
// Kept out of index.ts because the Worker entry module may only export
// handlers and Durable Object classes.

import { createMcpHandler } from "@modelcontextprotocol/server";
import { APP_AGENDA_PATH, fetchAgenda } from "./app/agenda";
import { APP_BATTERY_PATH, handleAppBattery } from "./app/battery";
import { APP_BILAN_PATH, handleAppBilan } from "./app/bilan";
import { APP_BORNE_PATH, handleAppBorne } from "./app/borne";
import { APP_CARNET_PATH, handleAppCarnet } from "./app/carnet";
import { APP_CHARGES_PATH, handleAppCharges } from "./app/charges";
import { APP_HOME_PATH, handleHome } from "./app/home";
import { APP_ICON_PATH, customIcon, handleIcon, withIconVersion } from "./app/icon";
import { APP_LISTEN_PATH, handleListen } from "./app/listen";
import { APP_PHOTO_PATH, handlePhoto } from "./app/photo";
import { APP_PUSH_PATH, handleNotify, handlePush, NOTIFY_PATH } from "./app/push";
import { APP_ROUTE_PATH, handleAppRoute } from "./app/route";
import { APP_CSP, appResponse, isAppPath } from "./app/routes";
import { APP_MCP_PATH, APP_SESSION_PATH, appCookieAuthenticator, handleAppSession } from "./app/session";
import { APP_SPEAK_PATH, handleSpeak } from "./app/speak";
import { APP_SUPERCHARGERS_PATH, handleAppSuperchargers } from "./app/superchargeurs";
import { APP_TRIP_AGENDA_PATH, handleAppTripAgenda, handleTripAgendaFile } from "./app/trajet-agenda";
import { APP_VOIX_PREFIX, handleVoix } from "./app/voix";
import {
  APP_WATCH_PATH,
  handleWatchCode,
  handleWatchVoice,
  handleWatchWidget,
  WATCH_PATH,
  WIDGET_PATH,
} from "./app/watch";
import { handleWatcher, WATCHER_PATH } from "./app/watcher";
import { handleWebAuthn, unlockValid, WEBAUTHN_PREFIX } from "./app/webauthn";
import { bearerTokenAuthenticator, type McpAuthenticator, OWNER_ID } from "./auth";
import { readBoundedBody } from "./body";
import type { Env } from "./env";
import { escapeHtml } from "./html";
import { createMcpServer } from "./mcp/server";
import { handleAdminClients, isAdminClientsPath } from "./oauth/admin";
import { handleAuthorize } from "./oauth/authorize";
import { handlePartnerSetup, PARTNER_SETUP_PATH } from "./oauth/partner";
import {
  AUTHORIZATION_SERVER_METADATA_PATH,
  AUTHORIZE_PATH,
  authorizationServer,
  MCP_PATH,
  PROTECTED_RESOURCE_METADATA_PATHS,
  protectedResourceMetadata,
  REGISTER_PATH,
  TOKEN_PATH,
} from "./oauth/server";
import type { SignInResult } from "./owner/state";
import { authorizeUrl, signInRedirectUri } from "./tesla/oauth";

export const PUBLIC_KEY_PATH = "/.well-known/appspecific/com.tesla.3p.public-key.pem";
export const MAX_MCP_BODY_BYTES = 65_536;

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/** Browser MCP and OAuth clients call these cross-origin. Bearer tokens are
 * not ambient credentials, so any origin may present one it holds. */
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

function corsPath(pathname: string): boolean {
  return (
    pathname === MCP_PATH ||
    pathname === TOKEN_PATH ||
    pathname === REGISTER_PATH ||
    pathname.startsWith("/.well-known/")
  );
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function secure(response: Response, contentSecurityPolicy?: string): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (contentSecurityPolicy) headers.set("Content-Security-Policy", contentSecurityPolicy);
  if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function text(body: string, status = 200, contentType = "text/plain; charset=utf-8"): Response {
  return new Response(body, { status, headers: { "Content-Type": contentType } });
}

const HOME_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>tesla-mcp</title></head>
<body><h1>tesla-mcp</h1>
<p>A private MCP server for one Tesla owner. The MCP endpoint is /mcp and requires authorization.</p>
<p>Source: <a href="https://github.com/Oceanswave/tesla-mcp">github.com/Oceanswave/tesla-mcp</a></p>
</body></html>
`;

/** A plain sign-in page. `message` is escaped; it never carries a code or token. */
function signInPage(message: string, status: number): Response {
  return text(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>tesla-mcp sign-in</title></head>
<body><h1>Tesla sign-in</h1>
<p>${escapeHtml(message)}</p>
</body></html>
`,
    status,
    "text/html; charset=utf-8",
  );
}

const SIGN_IN_FAILURES: Record<Exclude<SignInResult, { ok: true }>["reason"], [string, number]> = {
  invalid_state: ["This sign-in link is missing, expired, or already used. Start again at /login.", 400],
  denied: ["Tesla sign-in was cancelled or refused. Start again at /login.", 400],
  not_configured: ["Tesla sign-in is not configured on this server.", 503],
  exchange_failed: ["Tesla did not accept the sign-in. Start again at /login.", 502],
  account_mismatch: ["That is a different Tesla account from the one this server uses. Nothing was changed.", 403],
};

const REDIRECT_NOT_CONFIGURED =
  "Tesla sign-in is not configured on this server: OAUTH_REDIRECT_BASE must be an https URL.";

async function handleLogin(env: Env, ownerId: string): Promise<Response> {
  const redirectUri = signInRedirectUri(env.OAUTH_REDIRECT_BASE);
  if (!redirectUri) return signInPage(REDIRECT_NOT_CONFIGURED, 503);
  const clientId = env.TESLA_CLIENT_ID?.trim();
  if (!clientId) return signInPage(SIGN_IN_FAILURES.not_configured[0], 503);
  const owner = env.OWNER.get(env.OWNER.idFromName(ownerId));
  const state = await owner.beginSignIn(redirectUri);
  return new Response(null, { status: 302, headers: { Location: authorizeUrl({ clientId, redirectUri, state }) } });
}

async function handleCallback(url: URL, env: Env, ownerId: string): Promise<Response> {
  const redirectUri = signInRedirectUri(env.OAUTH_REDIRECT_BASE);
  if (!redirectUri) return signInPage(REDIRECT_NOT_CONFIGURED, 503);
  const param = (name: string) => {
    const value = url.searchParams.get(name);
    return value && /^[\x21-\x7e]{1,2048}$/.test(value) ? value : null;
  };
  const owner = env.OWNER.get(env.OWNER.idFromName(ownerId));
  const result = await owner.completeSignIn({
    state: param("state") ?? "",
    code: param("code"),
    error: url.searchParams.has("error") ? "error" : null,
    redirectUri,
  });
  if (result.ok) return signInPage(`Tesla sign-in updated, scopes: ${result.scope || "none reported"}`, 200);
  const [message, status] = SIGN_IN_FAILURES[result.reason];
  return signInPage(message, status);
}

async function handleMcp(request: Request, env: Env, authenticator: McpAuthenticator): Promise<Response> {
  const auth = await authenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;

  let forwarded = request;
  if (request.method === "POST") {
    const body = await readBoundedBody(request, MAX_MCP_BODY_BYTES);
    if (!body) {
      return Response.json(
        { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large." } },
        { status: 413 },
      );
    }
    forwarded = new Request(request, { body });
  }
  const owner = env.OWNER.get(env.OWNER.idFromName(auth.principal.ownerId));
  // Stateless Streamable HTTP: a fresh server per request, no session state.
  const handler = createMcpHandler(() => createMcpServer(env, owner), {
    legacy: "stateless",
    responseMode: "auto",
    maxRequestBodySize: MAX_MCP_BODY_BYTES,
  });
  const response = await handler.fetch(forwarded);
  await handler.close();
  return response;
}

/** /app/agenda: the owner's next appointments, behind the same cookie and
 * Face ID unlock as /app/mcp. */
async function handleAppAgenda(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  // {fresh: true}: the owner asked for it (refresh, opening Trajets), so the
  // script reads the calendars again instead of its short-lived copy.
  const raw = await readBoundedBody(request, 256);
  let fresh = false;
  try {
    fresh = raw !== null && JSON.parse(new TextDecoder().decode(raw) || "{}")?.fresh === true;
  } catch {
    fresh = false;
  }
  return fetchAgenda(env, fetch, fresh);
}

/** /app/watch: the Apple Watch code, behind the same cookie and Face ID
 * unlock as /app/mcp. */
async function handleAppWatch(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleWatchCode(request, env);
}

/** /app/home: the saved home address, behind the same cookie and Face ID
 * unlock as /app/mcp. */
async function handleAppHome(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleHome(request, env);
}

async function handleAppIcon(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleIcon(request, env);
}

/** /app/voix/<file>: the built-in voice's model, behind the app's cookie. */
async function handleAppVoix(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  return handleVoix(request);
}

async function handleAppPhoto(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handlePhoto(request, env);
}

/** /app/listen: speech to text for the voice commands, behind the same
 * cookie and Face ID unlock as /app/mcp. */
async function handleAppListen(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleListen(request, env);
}

/** /app/speak: the app's spoken answers, behind the same cookie and Face ID
 * unlock as /app/mcp. */
async function handleAppSpeak(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleSpeak(request, env);
}

/** /app/push: the phone's push subscription and the alert choices, behind
 * the same cookie and Face ID unlock as /app/mcp. */
async function handleAppPush(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handlePush(request, env);
}

/** /app/charges: the charging sessions and the electricity price, behind
 * the same cookie and Face ID unlock as /app/mcp. */
async function handleAppChargesRoute(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppCharges(request, env, fetch);
}

/** /app/route: driving times for the Trajet timeline, behind the same
 * cookie and Face ID unlock as /app/mcp. */
async function handleAppRouteRoute(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppRoute(request, env);
}

async function handleAppTripAgendaRoute(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppTripAgenda(request, env);
}

async function handleAppSuperchargersRoute(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppSuperchargers(request, env, fetch, undefined, (work) => ctx.waitUntil(work.catch(() => {})));
}

/** /app/battery: the battery card's figures, behind the same cookie and
 * Face ID unlock as /app/mcp. */
async function handleAppBatteryRoute(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppBattery(env);
}

async function handleAppBorneRoute(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppBorne(request, env);
}

async function handleAppCarnetRoute(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppCarnet(request, env);
}

async function handleAppBilanRoute(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  return handleAppBilan(request, env);
}

/** /watcher: the owner's watcher, with the same bearer token (or OAuth
 * token) as /mcp. */
async function handleWatcherRoute(request: Request, env: Env): Promise<Response> {
  const auth = await bearerTokenAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  return handleWatcher(request, env);
}

/** /notify: a notification asked for by the owner's watcher, with the same
 * bearer token (or OAuth token) as /mcp. */
async function handleNotifyRoute(request: Request, env: Env): Promise<Response> {
  const auth = await bearerTokenAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  return handleNotify(request, env);
}

/** /app/mcp: the app's session cookie, plus the unlock token the page got
 * from Face ID when it opened. */
async function handleAppMcp(request: Request, env: Env): Promise<Response> {
  const auth = await appCookieAuthenticator.authenticate(request, env);
  if (!auth.ok) return auth.response;
  // The app is locked until Face ID has been passed once since it opened.
  if (!(await unlockValid(request, env))) return Response.json({ error: "locked" }, { status: 403 });
  const body = await readBoundedBody(request, MAX_MCP_BODY_BYTES);
  if (!body) {
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large." } },
      { status: 413 },
    );
  }
  return handleMcp(new Request(request, { body }), env, appCookieAuthenticator);
}

export type RouteOptions = {
  /** Authenticates /mcp; tests substitute their own. */
  authenticator?: McpAuthenticator;
  /** The OwnerState browser sign-in updates (the single owner; tests pass their own). */
  signInOwnerId?: string;
};

/** The app's files are checked on every launch ("no-cache"); an ETag lets the
 * phone get a tiny 304 instead of the whole file when nothing changed. */
async function withEtag(request: Request, response: Response): Promise<Response> {
  const body = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  const etag = `"${[...digest.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}"`;
  const headers = new Headers(response.headers);
  headers.set("ETag", etag);
  const wanted = request.headers.get("If-None-Match") ?? "";
  if (wanted.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag)) {
    headers.delete("Content-Type");
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : body, { status: response.status, headers });
}

async function route(request: Request, env: Env, ctx: ExecutionContext, options: RouteOptions): Promise<Response> {
  const url = new URL(request.url);
  const read = request.method === "GET" || request.method === "HEAD";
  // Preflights are answered before any authentication.
  if (request.method === "OPTIONS" && corsPath(url.pathname)) return new Response(null, { status: 204 });
  if (url.pathname === MCP_PATH) return handleMcp(request, env, options.authenticator ?? bearerTokenAuthenticator);
  if (read && url.pathname === "/") return text(HOME_PAGE, 200, "text/html; charset=utf-8");
  if (read && url.pathname === "/healthz") return Response.json({ status: "ok", service: "tesla-mcp" });
  if (read && url.pathname === PUBLIC_KEY_PATH) {
    const response = text(env.TESLA_PUBLIC_KEY_PEM, 200, "application/x-pem-file");
    response.headers.set("Cache-Control", "public, max-age=3600");
    return response;
  }
  if (read && PROTECTED_RESOURCE_METADATA_PATHS.includes(url.pathname)) return protectedResourceMetadata(url.origin);
  // GET only: a HEAD (a link check, a prefetch) must not create or consume a sign-in.
  const signInOwnerId = options.signInOwnerId ?? OWNER_ID;
  if (request.method === "GET" && url.pathname === "/login") return handleLogin(env, signInOwnerId);
  if (request.method === "GET" && url.pathname === "/callback") return handleCallback(url, env, signInOwnerId);

  if (url.pathname === PARTNER_SETUP_PATH) return handlePartnerSetup(request, env);
  if (url.pathname === APP_SESSION_PATH) return handleAppSession(request, env);
  if (url.pathname === APP_MCP_PATH && request.method === "POST") return handleAppMcp(request, env);
  if (url.pathname === APP_AGENDA_PATH && request.method === "POST") return handleAppAgenda(request, env);
  if (url.pathname === APP_HOME_PATH && request.method === "POST") return handleAppHome(request, env);
  if (url.pathname === APP_WATCH_PATH && request.method === "POST") return handleAppWatch(request, env);
  if (url.pathname === APP_PHOTO_PATH && request.method === "POST") return handleAppPhoto(request, env);
  if (url.pathname.startsWith(APP_VOIX_PREFIX) && request.method === "POST") return handleAppVoix(request, env);
  if (url.pathname === APP_LISTEN_PATH && request.method === "POST") return handleAppListen(request, env);
  if (url.pathname === APP_SPEAK_PATH && request.method === "POST") return handleAppSpeak(request, env);
  if (url.pathname === APP_CHARGES_PATH && request.method === "POST") return handleAppChargesRoute(request, env);
  if (url.pathname === APP_BATTERY_PATH && request.method === "POST") return handleAppBatteryRoute(request, env);
  if (url.pathname === APP_ROUTE_PATH && request.method === "POST") return handleAppRouteRoute(request, env);
  if (url.pathname === APP_TRIP_AGENDA_PATH && request.method === "POST") return handleAppTripAgendaRoute(request, env);
  // The .ics file: the one-time link from the POST is its only key.
  if (url.pathname === APP_TRIP_AGENDA_PATH && request.method === "GET") return handleTripAgendaFile(url, env);
  if (url.pathname === APP_SUPERCHARGERS_PATH && request.method === "POST")
    return handleAppSuperchargersRoute(request, env, ctx);
  if (url.pathname === APP_BILAN_PATH && request.method === "POST") return handleAppBilanRoute(request, env);
  if (url.pathname === APP_CARNET_PATH && request.method === "POST") return handleAppCarnetRoute(request, env);
  if (url.pathname === APP_BORNE_PATH && request.method === "POST") return handleAppBorneRoute(request, env);
  if (url.pathname === WATCHER_PATH && request.method === "POST") return handleWatcherRoute(request, env);
  if (url.pathname === APP_ICON_PATH && request.method === "POST") return handleAppIcon(request, env);
  if (url.pathname === APP_PUSH_PATH && request.method === "POST") return handleAppPush(request, env);
  if (url.pathname === NOTIFY_PATH && request.method === "POST") return handleNotifyRoute(request, env);
  if (url.pathname === WATCH_PATH && request.method === "POST") return handleWatchVoice(request, env);
  if (url.pathname === WIDGET_PATH && request.method === "POST") return handleWatchWidget(request, env);
  if (url.pathname.startsWith(WEBAUTHN_PREFIX)) {
    const auth = await appCookieAuthenticator.authenticate(request, env);
    if (!auth.ok) return auth.response;
    return handleWebAuthn(request, env);
  }
  if (read && (url.pathname === "/app/icon-180.png" || url.pathname === "/app/icon-512.png")) {
    const icon = await customIcon(env);
    if (icon) return icon;
  }
  if (read && isAppPath(url.pathname)) {
    const app = appResponse(url.pathname);
    const named = url.pathname === "/app" || url.pathname === "/app/" || url.pathname === "/app/manifest.webmanifest";
    if (app) return withEtag(request, named ? await withIconVersion(app, env) : app);
  }

  const oauthPath =
    url.pathname === AUTHORIZATION_SERVER_METADATA_PATH ||
    url.pathname === AUTHORIZE_PATH ||
    url.pathname === TOKEN_PATH ||
    url.pathname === REGISTER_PATH ||
    isAdminClientsPath(url.pathname);
  if (oauthPath) {
    const server = authorizationServer(url, env);
    if (!server) return text("Not found\n", 404);
    if (url.pathname === AUTHORIZE_PATH) return handleAuthorize(request, env, server);
    if (isAdminClientsPath(url.pathname)) return handleAdminClients(request, env, server);
    return server.fetch(request, env, ctx);
  }
  return text("Not found\n", 404);
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  options: RouteOptions = {},
): Promise<Response> {
  const response = await route(request, env, ctx, options);
  const pathname = new URL(request.url).pathname;
  const secured = secure(response, isAppPath(pathname) && response.ok ? APP_CSP : undefined);
  return corsPath(pathname) ? withCors(secured) : secured;
}
