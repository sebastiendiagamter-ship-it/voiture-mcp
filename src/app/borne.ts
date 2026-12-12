// /app/borne: what is known about a charger the owner touched on the map,
// for the charger's sheet in the app:
// - the station itself in OpenStreetMap (power, number of stalls, opening
//   hours, payment) when it is mapped there;
// - within 300 m: toilets, coffee (cafés, bakeries, coffee machines) and
//   something to eat or drink (fast food, restaurants, shops, petrol station
//   shops), nearest first, with their opening hours when known;
// - photos taken within 300 m, from Wikimedia Commons (with their author
//   and licence, to credit them).
// Kept 7 days for each place (OAUTH_KV). Read only: nothing is sent to the car.
//
// POST {lat, lng} → {station, toilets, coffee, food, photos}.

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { USER_AGENT } from "./route";
import { kmBetween } from "./widget";

export const APP_BORNE_PATH = "/app/borne";
const OVERPASS = "https://overpass-api.de/api/interpreter";
const COMMONS = "https://commons.wikimedia.org/w/api.php";
const AROUND_M = 300;
const KEEP_S = 7 * 86_400;

type Coords = { lat: number; lng: number };
export type Place = { name: string; kind: string; meters: number; hours: string | null };
export type Photo = { thumb: string; page: string; author: string; licence: string };
export type Borne = {
  station: {
    name: string | null;
    operator: string | null;
    powerKw: number | null;
    stalls: number | null;
    hours: string | null;
    payment: string | null;
  } | null;
  toilets: Place[];
  coffee: Place[];
  food: Place[];
  photos: Photo[];
};

type Element = { lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> };

/** What a place is, in French, and which list it goes to (null: none). */
export function kindOf(tags: Record<string, string>): { list: "toilets" | "coffee" | "food"; kind: string } | null {
  const amenity = tags.amenity;
  const shop = tags.shop;
  if (amenity === "toilets")
    return { list: "toilets", kind: tags.access === "customers" ? "Toilettes (clients)" : "Toilettes" };
  if (amenity === "cafe") return { list: "coffee", kind: "Café" };
  if (shop === "bakery") return { list: "coffee", kind: "Boulangerie" };
  if (amenity === "vending_machine" && /coffee|drinks|food/.test(tags.vending ?? ""))
    return { list: "coffee", kind: "Distributeur" };
  if (amenity === "fast_food") return { list: "food", kind: "Restauration rapide" };
  if (amenity === "restaurant") return { list: "food", kind: "Restaurant" };
  if (shop === "supermarket") return { list: "food", kind: "Supermarché" };
  if (shop === "convenience") return { list: "food", kind: "Supérette" };
  if (amenity === "fuel") return { list: "food", kind: "Station-service" };
  return null;
}

const KW = (value: string | undefined): number | null => {
  const match = /(\d+(?:[.,]\d+)?)\s*kW/i.exec(value ?? "");
  return match ? Number((match[1] as string).replace(",", ".")) : null;
};

/** The station and the places around it, from OpenStreetMap. */
export function readOverpass(elements: Element[], at: Coords): Omit<Borne, "photos"> {
  const lists: Pick<Borne, "toilets" | "coffee" | "food"> = { toilets: [], coffee: [], food: [] };
  let station: Borne["station"] = null;
  let stationMeters = Number.POSITIVE_INFINITY;
  for (const element of elements) {
    const point = element.center ?? (element.lat !== undefined ? { lat: element.lat, lon: element.lon ?? 0 } : null);
    if (!point) continue;
    const tags = element.tags ?? {};
    const meters = Math.round(kmBetween(at, { lat: point.lat, lng: point.lon }) * 1000);
    if (tags.amenity === "charging_station") {
      if (meters < stationMeters && meters <= 150) {
        stationMeters = meters;
        const power =
          KW(tags["socket:tesla_supercharger:output"]) ??
          KW(tags["socket:type2_combo:output"]) ??
          KW(tags["charging_station:output"]);
        station = {
          name: tags.name ?? null,
          operator: tags.operator ?? tags.brand ?? null,
          powerKw: power,
          stalls: tags.capacity && /^\d+$/.test(tags.capacity) ? Number(tags.capacity) : null,
          hours: tags.opening_hours === "24/7" ? "24 h/24, 7 j/7" : (tags.opening_hours ?? null),
          payment: tags["payment:credit_cards"] === "yes" ? "Carte bancaire acceptée" : null,
        };
      }
      continue;
    }
    // Toilets inside a petrol station or a fast food place count too.
    if (tags.toilets === "yes" && tags.amenity !== "toilets")
      lists.toilets.push({
        name: tags.name ?? "Toilettes",
        kind: "Toilettes sur place",
        meters,
        hours: tags.opening_hours ?? null,
      });
    const what = kindOf(tags);
    if (!what) continue;
    lists[what.list].push({ name: tags.name ?? what.kind, kind: what.kind, meters, hours: tags.opening_hours ?? null });
  }
  for (const list of Object.values(lists)) list.sort((a, b) => a.meters - b.meters);
  return {
    station,
    toilets: lists.toilets.slice(0, 4),
    coffee: lists.coffee.slice(0, 5),
    food: lists.food.slice(0, 6),
  };
}

const plain = (html: string | undefined) =>
  (html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ")
    .trim();

async function commonsPhotos(at: Coords, fetcher: typeof fetch): Promise<Photo[]> {
  const url = new URL(COMMONS);
  url.search = new URLSearchParams({
    action: "query",
    format: "json",
    generator: "geosearch",
    ggscoord: `${at.lat}|${at.lng}`,
    ggsradius: String(AROUND_M),
    ggsnamespace: "6",
    ggslimit: "6",
    prop: "imageinfo",
    iiprop: "url|extmetadata",
    iiurlwidth: "640",
  }).toString();
  const response = await fetcher(url, { headers: { "User-Agent": USER_AGENT } });
  if (!response.ok) return [];
  const answer = (await response.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          imageinfo?: {
            thumburl?: string;
            descriptionurl?: string;
            extmetadata?: Record<string, { value?: string }>;
          }[];
        }
      >;
    };
  };
  const photos: Photo[] = [];
  for (const page of Object.values(answer.query?.pages ?? {})) {
    const info = page.imageinfo?.[0];
    const thumb = info?.thumburl;
    if (!thumb || !/^https:\/\/upload\.wikimedia\.org\//.test(thumb) || !/\.(jpe?g|png|webp)$/i.test(thumb)) continue;
    photos.push({
      thumb,
      page: info.descriptionurl ?? "https://commons.wikimedia.org/",
      author: plain(info.extmetadata?.Artist?.value).slice(0, 80) || "Wikimedia Commons",
      licence: plain(info.extmetadata?.LicenseShortName?.value).slice(0, 40),
    });
  }
  return photos.slice(0, 4);
}

export async function handleAppBorne(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  const raw = await readBoundedBody(request, 256);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { lat?: unknown; lng?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  const { lat, lng } = body;
  if (typeof lat !== "number" || typeof lng !== "number" || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return Response.json({ error: "bad_point" }, { status: 400 });
  const at = { lat, lng };
  const key = `borne:v1:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const kept = (await env.OAUTH_KV.get(key, "json")) as Borne | null;
  if (kept) return Response.json(kept);
  const around = `(around:${AROUND_M},${lat},${lng})`;
  const query = `[out:json][timeout:20];(nwr["amenity"~"^(charging_station|toilets|cafe|fast_food|restaurant|fuel|vending_machine)$"]${around};nwr["shop"~"^(bakery|supermarket|convenience)$"]${around};nwr["toilets"="yes"]${around};);out center 80;`;
  let places: Omit<Borne, "photos">;
  try {
    const response = await fetcher(OVERPASS, {
      method: "POST",
      headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ data: query }).toString(),
    });
    if (!response.ok) throw new Error(String(response.status));
    places = readOverpass(((await response.json()) as { elements?: Element[] }).elements ?? [], at);
  } catch {
    return Response.json({ error: "unavailable" }, { status: 502 });
  }
  const photos = await commonsPhotos(at, fetcher).catch(() => []);
  const borne: Borne = { ...places, photos };
  await env.OAUTH_KV.put(key, JSON.stringify(borne), { expirationTtl: KEEP_S });
  return Response.json(borne);
}
