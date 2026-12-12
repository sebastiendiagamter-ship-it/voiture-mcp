// /watcher: what the owner's own watcher (a separate Worker that runs on a
// schedule and calls the MCP tools) needs from this server beyond the tools,
// behind the same bearer token as /mcp. POST {} answers whether the owner
// wants the departure prepared (the « departure » alert choice in the app)
// and the appointments of the coming days; {"charge": {end, kwh, fast}}
// also records a finished charging session for the app's cost card;
// {"sample": {at, level, rangeKm, odometerKm, charging, sentry}} records a
// battery reading (with "position": {lat, lng}, also kept as the car's last
// position seen, for the widget); {"evening": true} also answers tomorrow's
// appointments and kilometres and whether the car stands at home (for the
// reminder to plug it in); {"bilan": true} also answers last month's summary
// (for the note on the 1st); {"trip": true} also answers the next
// appointment and the drive to it, {"round": true} today's round (src/app/
// trip.ts); {"recap": true} also answers the last week's recap. This
// server still never acts on its own: the watcher decides and calls the tools.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { type AgendaEvent, fetchAgenda } from "./agenda";
import { logSample, validSample } from "./battery";
import { lastMonth, monthBilan } from "./bilan";
import { addTrackPoint } from "./carnet";
import { logCharge, validSession } from "./charges";
import { readPrefs } from "./push";
import { weekRecap } from "./recap";
import { nextTrip, todayRound } from "./trip";
import { carAtHome, savePosition, tomorrowPlan, validPosition } from "./widget";

export const WATCHER_PATH = "/watcher";

export async function handleWatcher(request: Request, env: Env): Promise<Response> {
  const raw = await readBoundedBody(request, 8_192);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: {
    charge?: unknown;
    sample?: unknown;
    recap?: unknown;
    evening?: unknown;
    bilan?: unknown;
    trip?: unknown;
    round?: unknown;
  } = {};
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
    if (position) {
      await savePosition(env, position, sample[0] * 60_000);
      // And in the driving log.
      await addTrackPoint(env, [sample[0], position.lat, position.lng, sample[3], sample[1]]);
    }
  }
  const prefs = await readPrefs(env);
  const agenda = (await (await fetchAgenda(env)).json()) as { events?: unknown[] };
  const recap = body.recap === true ? await weekRecap(env) : undefined;
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const evening =
    body.evening === true
      ? {
          tomorrow: await tomorrowPlan(env, fetch, wait).catch(() => null),
          atHome: await carAtHome(env, fetch, wait).catch(() => null),
        }
      : undefined;
  const bilan = body.bilan === true ? await monthBilan(env, lastMonth()) : undefined;
  const known = (agenda.events ?? []) as AgendaEvent[];
  // Only the kinds of appointment (work, personal) some help is on for.
  const kinds = { pro: prefs.leave || prefs.nav, perso: prefs.leave_perso || prefs.nav_perso };
  const askRound = (personal: boolean) =>
    (personal ? prefs.tournee_perso : prefs.tournee)
      ? todayRound(env, fetch, wait, Date.now(), known, personal).catch(() => null)
      : null;
  const trip =
    body.trip !== true
      ? undefined
      : kinds.pro || kinds.perso
        ? await nextTrip(env, fetch, wait, Date.now(), known, kinds).catch(() => null)
        : null;
  const round = body.round === true ? await askRound(false) : undefined;
  const roundPerso = body.round === true ? await askRound(true) : undefined;
  return Response.json({
    logged,
    departure: prefs.departure,
    nav: prefs.nav,
    navPerso: prefs.nav_perso,
    events: agenda.events ?? [],
    ...(recap !== undefined && { recap }),
    ...(evening !== undefined && evening),
    ...(bilan !== undefined && { bilan }),
    ...(trip !== undefined && { trip }),
    ...(round !== undefined && { round }),
    ...(roundPerso !== undefined && { roundPerso }),
  });
}
