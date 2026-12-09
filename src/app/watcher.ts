// /watcher: what the owner's own watcher (a separate Worker that runs on a
// schedule and calls the MCP tools) needs from this server beyond the tools,
// behind the same bearer token as /mcp. POST {} answers whether the owner
// wants the departure prepared (the « departure » alert choice in the app)
// and the appointments of the coming days; {"charge": {end, kwh, fast}}
// also records a finished charging session for the app's cost card. This
// server still never acts on its own: the watcher decides and calls the tools.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { fetchAgenda } from "./agenda";
import { logCharge, validSession } from "./charges";
import { readPrefs } from "./push";

export const WATCHER_PATH = "/watcher";

export async function handleWatcher(request: Request, env: Env): Promise<Response> {
  const raw = await readBoundedBody(request, 8_192);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { charge?: unknown } = {};
  try {
    if (raw.byteLength) body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  let logged = false;
  if (body.charge !== undefined) {
    const session = validSession(body.charge);
    if (!session) return Response.json({ error: "bad_charge" }, { status: 400 });
    await logCharge(env, session);
    logged = true;
  }
  const prefs = await readPrefs(env);
  const agenda = (await (await fetchAgenda(env)).json()) as { events?: unknown[] };
  return Response.json({ logged, departure: prefs.departure, events: agenda.events ?? [] });
}
