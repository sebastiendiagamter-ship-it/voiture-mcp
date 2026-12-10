// /watcher: what the owner's own watcher (a separate Worker that runs on a
// schedule and calls the MCP tools) needs from this server beyond the tools,
// behind the same bearer token as /mcp. POST {} answers whether the owner
// wants the departure prepared (the « departure » alert choice in the app)
// and the appointments of the coming days; {"charge": {end, kwh, fast}}
// also records a finished charging session for the app's cost card;
// {"sample": {at, level, rangeKm, odometerKm, charging, sentry}} records a
// battery reading (with "position": {lat, lng}, also kept as the car's last
// position seen, for the widget); {"recap": true} also answers the last week's recap. This
// server still never acts on its own: the watcher decides and calls the tools.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { fetchAgenda } from "./agenda";
import { logSample, validSample } from "./battery";
import { logCharge, validSession } from "./charges";
import { readPrefs } from "./push";
import { weekRecap } from "./recap";
import { savePosition, validPosition } from "./widget";

export const WATCHER_PATH = "/watcher";

export async function handleWatcher(request: Request, env: Env): Promise<Response> {
  const raw = await readBoundedBody(request, 8_192);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { charge?: unknown; sample?: unknown; recap?: unknown } = {};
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
  if (body.sample !== undefined) {
    const sample = validSample(body.sample);
    if (!sample) return Response.json({ error: "bad_sample" }, { status: 400 });
    await logSample(env, sample);
    const position = validPosition((body.sample as { position?: unknown }).position);
    if (position) await savePosition(env, position, sample[0] * 60_000);
  }
  const prefs = await readPrefs(env);
  const agenda = (await (await fetchAgenda(env)).json()) as { events?: unknown[] };
  const recap = body.recap === true ? await weekRecap(env) : undefined;
  return Response.json({
    logged,
    departure: prefs.departure,
    events: agenda.events ?? [],
    ...(recap !== undefined && { recap }),
  });
}
