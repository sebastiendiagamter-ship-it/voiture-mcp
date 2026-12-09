// The Monday recap: what the last week (Monday to Monday, Paris time) came
// to — kilometres, energy charged and what it cost, battery lost while
// parked. The owner's watcher asks for it on Monday morning through /watcher
// and sends it as a notification; this server only does the sums.

import type { Env } from "../env";
import { distance, idleLoss, readSamples } from "./battery";
import { chargeTotals, readFastPrice, readSessions, readTariff } from "./charges";

const PARIS_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Paris",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
});
const PARIS_OFFSET = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", timeZoneName: "shortOffset" });
const SHORT_DAY = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "numeric", month: "short" });

/** Paris offset from UTC at `ms`, in minutes (60 in winter, 120 in summer). */
function offsetMinutes(ms: number): number {
  const name = PARIS_OFFSET.formatToParts(new Date(ms)).find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(name);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) : 0;
}

/** Midnight in Paris at the start of the Monday of the week holding `ms`. */
export function mondayMidnight(ms: number): number {
  const parts = Object.fromEntries(PARIS_DATE.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  const back = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(String(parts.weekday));
  const utc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) - back);
  return utc - offsetMinutes(utc) * 60_000;
}

const number = (value: number, digits = 0) => value.toLocaleString("fr-FR", { maximumFractionDigits: digits });
const euros = (value: number) => value.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });

/** The recap of the week before the one holding `now`, or null when the car
 * neither drove nor charged and nothing was recorded. */
export async function weekRecap(env: Env, now = Date.now()): Promise<{ title: string; body: string } | null> {
  const to = mondayMidnight(now);
  const from = mondayMidnight(to - 3 * 86_400_000);
  const [samples, sessions, tariff, fastPrice] = await Promise.all([
    readSamples(env),
    readSessions(env),
    readTariff(env),
    readFastPrice(env),
  ]);
  const km = distance(samples, from, to);
  const charged = chargeTotals(sessions, tariff, fastPrice, from, to);
  const idle = idleLoss(samples, from, to);
  const parts: string[] = [];
  if (km !== null) parts.push(`${number(km)} km`);
  if (charged.home > 0.05) {
    const detail = [
      charged.homeCost !== null ? euros(charged.homeCost) : null,
      tariff && "offpeakHours" in tariff
        ? `${Math.round((charged.offpeak / charged.home) * 100)} % en heures creuses`
        : null,
    ].filter(Boolean);
    parts.push(`${number(charged.home, 1)} kWh à la maison${detail.length ? ` (${detail.join(", ")})` : ""}`);
  }
  if (charged.fast > 0.05) {
    parts.push(
      `${number(charged.fast, 1)} kWh au Superchargeur${charged.fastCost !== null ? ` (${euros(charged.fastCost)})` : ""}`,
    );
  }
  if (idle.perDay !== null) parts.push(`perte au repos ${number(idle.perDay, 1)} % par jour`);
  if (!parts.length || (km === 0 && charged.home <= 0.05 && charged.fast <= 0.05 && idle.perDay === null)) return null;
  const last = to - 86_400_000;
  return {
    title: `Récap du ${SHORT_DAY.format(new Date(from))} au ${SHORT_DAY.format(new Date(last))}`,
    body: `${parts.join(" · ")}.`,
  };
}
