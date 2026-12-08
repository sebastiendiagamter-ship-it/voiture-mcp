// /setup/partner: registers TESLA_PARTNER_DOMAIN with Tesla as this app's
// partner domain (POST /api/1/partner_accounts), once per region, from the
// browser. Gated like /authorize: OAUTH_ADMIN_PASSPHRASE, a one-time CSRF
// token bound to the request, and the per-IP wrong-passphrase limit.
// The partner token never leaves the Worker; only Tesla's status and a short,
// escaped excerpt of its reply are shown.

import { readBoundedBody } from "../body";
import { secretsEqual } from "../bytes";
import type { Env } from "../env";
import { escapeHtml, htmlPage } from "../html";
import { defaultFetch, fetchUpstream, readBoundedText } from "../tesla/http";
import {
  consumeApprovalToken,
  failureWindow,
  issueApprovalToken,
  PASSPHRASE_FAILURE_LIMIT,
  recordFailure,
} from "./authorize";

export const PARTNER_SETUP_PATH = "/setup/partner";

const MAX_FORM_BYTES = 4096;
const MAX_TESLA_REPLY_BYTES = 16_384;
const TIMEOUT_MS = 15_000;
const PARTNER_SCOPES = "openid vehicle_device_data vehicle_cmds vehicle_charging_cmds";
const DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function page(body: string, status = 200): Response {
  return htmlPage("Enregistrement Tesla", body, status);
}

function form(domain: string, token: string, notice?: string, status = 200): Response {
  return page(
    `<h1>Enregistrer le domaine auprès de Tesla</h1>
${notice ? `<p><strong>${escapeHtml(notice)}</strong></p>\n` : ""}<p>Domaine à enregistrer : <code>${escapeHtml(domain)}</code></p>
<p>À faire une seule fois, après avoir créé l'application sur developer.tesla.com.</p>
<form method="post" action="${PARTNER_SETUP_PATH}">
<input type="hidden" name="csrf_token" value="${escapeHtml(token)}">
<label>Phrase secrète <input type="password" name="passphrase" autocomplete="current-password" required autofocus></label>
<button type="submit">Enregistrer</button>
</form>`,
    status,
  );
}

function excerpt(text: string): string {
  return escapeHtml(text.slice(0, 600));
}

export async function handlePartnerSetup(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, POST" } });
  }
  const passphrase = env.OAUTH_ADMIN_PASSPHRASE;
  const clientId = env.TESLA_CLIENT_ID?.trim();
  const clientSecret = env.TESLA_CLIENT_SECRET?.trim();
  const domain = (env.TESLA_PARTNER_DOMAIN ?? "").trim().toLowerCase();
  if (!passphrase || !clientId || !clientSecret) {
    return page(
      "<h1>Configuration incomplète</h1><p>Il manque OAUTH_ADMIN_PASSPHRASE, TESLA_CLIENT_ID ou TESLA_CLIENT_SECRET.</p>",
      503,
    );
  }
  if (!DOMAIN_PATTERN.test(domain)) {
    return page(
      "<h1>Configuration incomplète</h1><p>TESLA_PARTNER_DOMAIN n'est pas un nom de domaine valide.</p>",
      503,
    );
  }
  const url = new URL(request.url);
  if (request.method === "GET") return form(domain, await issueApprovalToken(env, url));

  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const now = Math.floor(Date.now() / 1000);
  const window = await failureWindow(env, ip, now);
  if (window && window.count >= PASSPHRASE_FAILURE_LIMIT) {
    return page("<h1>Trop d'essais</h1><p>Réessayez dans 15 minutes.</p>", 429);
  }
  const body = await readBoundedBody(request, MAX_FORM_BYTES);
  const fields = body ? new URLSearchParams(new TextDecoder().decode(body)) : null;
  if (!fields || !(await consumeApprovalToken(env, url, fields.get("csrf_token") ?? ""))) {
    return page("<h1>Formulaire expiré</h1><p>Rechargez la page et recommencez.</p>", 403);
  }
  if (!(await secretsEqual(fields.get("passphrase") ?? "", passphrase))) {
    await recordFailure(env, ip, now);
    return form(domain, await issueApprovalToken(env, url), "Phrase secrète incorrecte.", 403);
  }

  const base = env.TESLA_FLEET_BASE_URL.replace(/\/+$/, "");
  const tokenResponse = await fetchUpstream(
    defaultFetch,
    env.TESLA_AUTH_TOKEN_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: PARTNER_SCOPES,
        audience: base,
      }).toString(),
    },
    TIMEOUT_MS,
  );
  const tokenText = await readBoundedText(tokenResponse, MAX_TESLA_REPLY_BYTES);
  let partnerToken: string | undefined;
  try {
    partnerToken = (JSON.parse(tokenText) as { access_token?: string }).access_token;
  } catch {
    partnerToken = undefined;
  }
  if (!tokenResponse.ok || !partnerToken) {
    // Tesla's error reply for a failed client_credentials grant carries no token.
    return page(
      `<h1>Échec : jeton partenaire refusé (${tokenResponse.status})</h1><p>Vérifiez TESLA_CLIENT_ID et TESLA_CLIENT_SECRET.</p><pre>${excerpt(tokenResponse.ok ? "" : tokenText)}</pre>`,
      502,
    );
  }

  const registerResponse = await fetchUpstream(
    defaultFetch,
    `${base}/api/1/partner_accounts`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${partnerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ domain }),
    },
    TIMEOUT_MS,
  );
  const registerText = await readBoundedText(registerResponse, MAX_TESLA_REPLY_BYTES);
  if (!registerResponse.ok) {
    return page(
      `<h1>Échec de l'enregistrement (${registerResponse.status})</h1><p>Si Tesla ne trouve pas la clé publique, attendez une minute et réessayez.</p><pre>${excerpt(registerText)}</pre>`,
      502,
    );
  }
  return page(
    `<h1>C'est fait ✅</h1><p>Le domaine <code>${escapeHtml(domain)}</code> est enregistré auprès de Tesla.</p>
<p>Étape suivante : ouvrez <code>https://tesla.com/_ak/${escapeHtml(domain)}</code> sur votre téléphone pour ajouter la clé virtuelle à la voiture.</p>`,
  );
}
