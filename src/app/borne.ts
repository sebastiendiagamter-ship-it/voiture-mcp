// /app/borne: what is known about a charger the owner touched on the map,
// for the charger's sheet in the app:
// - the station itself in OpenStreetMap (power, number of stalls, opening
//   hours, payment) when it is mapped there;
// - within 300 m: toilets, coffee (cafés, bakeries, coffee machines) and
//   something to eat or drink (fast food, restaurants, shops, petrol station
//   shops), nearest first, with their opening hours when known;
// - its address (Nominatim);
// - photos of the place: street-level photos taken within 80 m (Panoramax,
//   panoramas included, with where the charger is in them) and photos taken
//   within 300 m (Wikimedia Commons), each with its author and licence.
// Kept 7 days for each place (OAUTH_KV). Read only: nothing is sent to the car.
//
// POST {lat, lng} → {address, around, station, toilets, coffee, food, photos}.
// POST {lat, lng, photo: n, full?: true} → the bytes of photo n (full: the
// full-size panorama) (the app's CSP only lets
// it show images from itself, and photo hosts vary).

import { readBoundedBody } from "../body";
import type { Env } from "../env";
import { USER_AGENT } from "./route";
import { kmBetween } from "./widget";

export const APP_BORNE_PATH = "/app/borne";
// Overpass servers often turn away requests from shared cloud addresses: all
// are asked at once and the first good answer wins. When none answers,
// Nominatim (OpenStreetMap's search) is asked for each kind of place instead.
export const OVERPASS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];
const NOMINATIM_KINDS = ["toilets", "cafe", "bakery", "fast food", "restaurant", "supermarket"];
const COMMONS = "https://commons.wikimedia.org/w/api.php";
const PANORAMAX = "https://api.panoramax.xyz/api/search";
const AROUND_M = 300;
const STREET_M = 120;
const PHOTO_MAX_BYTES = 4_000_000;
const FULL_MAX_BYTES = 15_000_000;
const KEEP_S = 7 * 86_400;

type Coords = { lat: number; lng: number };
export type Place = { name: string; kind: string; meters: number; hours: string | null };
export type Photo = {
  src: string;
  /** The full-size panorama, for the app's 360° viewer. */
  full?: string;
  page: string;
  author: string;
  licence: string;
  source: "Panoramax" | "Wikimedia Commons";
  date: string | null;
  /** A 360° panorama: x (0 to 1) is where the charger is across the image. */
  pano: boolean;
  x: number;
  meters: number | null;
};
export type Borne = {
  address: string | null;
  /** False when OpenStreetMap could not be reached: the lists are then empty, not "nothing". */
  around: boolean;
  station: {
    name: string | null;
    operator: string | null;
    network: string | null;
    powerKw: number | null;
    stalls: number | null;
    hours: string | null;
    payment: string | null;
    fee: string | null;
    parking: string | null;
    covered: boolean | null;
    address: string | null;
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
export function readOverpass(elements: Element[], at: Coords): Omit<Borne, "photos" | "address" | "around"> {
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
        const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ");
        const town = [tags["addr:postcode"], tags["addr:city"]].filter(Boolean).join(" ");
        station = {
          name: tags.name ?? null,
          operator: tags.operator ?? tags.brand ?? null,
          network: tags.network && tags.network !== tags.operator ? tags.network : null,
          fee: tags.fee === "no" ? "Gratuite" : (tags.charge ?? null),
          parking: tags["parking:fee"] === "no" ? "Gratuit" : tags["parking:fee"] === "yes" ? "Payant" : null,
          covered: tags.covered === "yes" ? true : tags.covered === "no" ? false : null,
          address: street || town ? [street, town].filter(Boolean).join(", ") : null,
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

const RAD = Math.PI / 180;
/** Compass bearing (degrees) from a to b. */
export function bearing(a: Coords, b: Coords): number {
  const y = Math.sin((b.lng - a.lng) * RAD) * Math.cos(b.lat * RAD);
  const x =
    Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) -
    Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos((b.lng - a.lng) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

type PanoFeature = {
  geometry?: { coordinates?: [number, number] };
  assets?: { sd?: { href?: string }; hd?: { href?: string } };
  providers?: { name?: string }[];
  links?: { rel?: string; href?: string }[];
  properties?: Record<string, unknown> & {
    license?: string;
    datetime?: string;
    "view:azimuth"?: number;
    "pers:interior_orientation"?: { field_of_view?: number };
  };
};

/** Street-level photos from Panoramax, turned towards the charger. */
export function readPanoramax(features: PanoFeature[], at: Coords): Photo[] {
  const photos: Photo[] = [];
  for (const feature of features) {
    const src = feature.assets?.sd?.href;
    const [lng, lat] = feature.geometry?.coordinates ?? [];
    if (!src || !/^https:\/\//.test(src) || typeof lat !== "number" || typeof lng !== "number") continue;
    const props = feature.properties ?? {};
    const azimuth = typeof props["view:azimuth"] === "number" ? props["view:azimuth"] : null;
    const fov = props["pers:interior_orientation"]?.field_of_view ?? null;
    const pano = typeof fov === "number" && fov >= 300;
    const towards = bearing({ lat, lng }, at);
    const turn = azimuth === null ? 0 : ((towards - azimuth + 540) % 360) - 180;
    const meters = Math.round(kmBetween({ lat, lng }, at) * 1000);
    // A flat photo looking away from the charger shows nothing of it.
    if (!pano && azimuth !== null && typeof fov === "number" && meters > 15 && Math.abs(turn) > fov / 2 + 15) continue;
    const via = feature.links?.find((link) => link.rel === "via")?.href;
    const full = feature.assets?.hd?.href;
    photos.push({
      src,
      ...(pano && full && /^https:\/\//.test(full) ? { full } : {}),
      page: via && /^https:\/\//.test(via) ? via : "https://panoramax.fr/",
      author: (feature.providers?.[0]?.name ?? "Panoramax").slice(0, 60),
      licence: String(props.license ?? "").slice(0, 40),
      source: "Panoramax",
      date: typeof props.datetime === "string" ? props.datetime.slice(0, 10) : null,
      pano,
      x: pano ? (((0.5 + turn / 360) % 1) + 1) % 1 : 0.5,
      meters,
    });
  }
  return photos;
}

async function panoramaxPhotos(at: Coords, fetcher: typeof fetch): Promise<Photo[]> {
  const url = new URL(PANORAMAX);
  url.search = new URLSearchParams({
    place_position: `${at.lng},${at.lat}`,
    place_distance: `0-${STREET_M}`,
    limit: "12",
  }).toString();
  const response = await fetcher(url, { headers: { "User-Agent": USER_AGENT } });
  if (!response.ok) return [];
  const answer = (await response.json()) as { features?: PanoFeature[] };
  const photos = readPanoramax(answer.features ?? [], at);
  // 360° panoramas first (they can be looked around in the app), nearest
  // first, then the newest; no two from the same few metres.
  photos.sort(
    (a, b) =>
      Number(b.pano) - Number(a.pano) ||
      (a.meters ?? 0) - (b.meters ?? 0) ||
      (b.date ?? "").localeCompare(a.date ?? ""),
  );
  const kept: Photo[] = [];
  for (const photo of photos) {
    if (kept.length >= 4) break;
    if (kept.some((other) => other.date === photo.date && Math.abs((other.meters ?? 0) - (photo.meters ?? 0)) < 8))
      continue;
    kept.push(photo);
  }
  return kept;
}

async function addressAt(at: Coords, fetcher: typeof fetch): Promise<string | null> {
  const url = new URL("https://nominatim.openstreetmap.org/reverse");
  url.search = new URLSearchParams({
    format: "jsonv2",
    zoom: "18",
    lat: at.lat.toFixed(6),
    lon: at.lng.toFixed(6),
  }).toString();
  const response = await fetcher(url, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "fr" } });
  if (!response.ok) return null;
  const address = ((await response.json()) as { address?: Record<string, string> }).address ?? {};
  const street = [address.house_number, address.road].filter(Boolean).join(" ");
  const town = [address.postcode, address.city ?? address.town ?? address.village ?? address.municipality]
    .filter(Boolean)
    .join(" ");
  const line = [street, town].filter(Boolean).join(", ");
  return line ? line.slice(0, 120) : null;
}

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
    iiprop: "url|extmetadata|timestamp",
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
            timestamp?: string;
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
    const taken = plain(info.extmetadata?.DateTimeOriginal?.value).match(/\d{4}-\d{2}-\d{2}/)?.[0];
    photos.push({
      src: thumb,
      page: info.descriptionurl ?? "https://commons.wikimedia.org/",
      author: plain(info.extmetadata?.Artist?.value).slice(0, 80) || "Wikimedia Commons",
      licence: plain(info.extmetadata?.LicenseShortName?.value).slice(0, 40),
      source: "Wikimedia Commons",
      date: taken ?? null,
      pano: false,
      x: 0.5,
      meters: null,
    });
  }
  return photos.slice(0, 3);
}

export async function handleAppBorne(
  request: Request,
  env: Env,
  fetcher: typeof fetch = fetch,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Response> {
  const raw = await readBoundedBody(request, 256);
  if (raw === null) return Response.json({ error: "too_large" }, { status: 413 });
  let body: { lat?: unknown; lng?: unknown; photo?: unknown; full?: unknown };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return Response.json({ error: "bad_json" }, { status: 400 });
  }
  const { lat, lng } = body;
  if (typeof lat !== "number" || typeof lng !== "number" || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return Response.json({ error: "bad_point" }, { status: 400 });
  const at = { lat, lng };
  const key = `borne:v3:${lat.toFixed(4)},${lng.toFixed(4)}`;
  const kept = (await env.OAUTH_KV.get(key, "json")) as Borne | null;
  if (body.photo !== undefined) {
    // Only a photo this place's sheet lists can be fetched.
    const photo = typeof body.photo === "number" && Number.isInteger(body.photo) ? kept?.photos[body.photo] : undefined;
    if (!photo) return Response.json({ error: "no_photo" }, { status: 404 });
    if (body.full === true && photo.full) return photoBytes(photo.full, fetcher, FULL_MAX_BYTES);
    return photoBytes(photo.src, fetcher);
  }
  if (kept) return Response.json(kept);
  const around = `(around:${AROUND_M},${lat},${lng})`;
  const query = `[out:json][timeout:20];(nwr["amenity"~"^(charging_station|toilets|cafe|fast_food|restaurant|fuel|vending_machine)$"]${around};nwr["shop"~"^(bakery|supermarket|convenience)$"]${around};nwr["toilets"="yes"]${around};);out center 80;`;
  const [places, street, commons, address] = await Promise.all([
    overpassPlaces(query, at, fetcher, wait),
    panoramaxPhotos(at, fetcher).catch(() => []),
    commonsPhotos(at, fetcher).catch(() => []),
    addressAt(at, fetcher).catch(() => null),
  ]);
  const borne: Borne = {
    address: places?.station?.address ?? address,
    around: places !== null,
    ...(places ?? { station: null, toilets: [], coffee: [], food: [] }),
    photos: [...street, ...commons],
  };
  // Without OpenStreetMap, try again in an hour rather than in a week.
  await env.OAUTH_KV.put(key, JSON.stringify(borne), { expirationTtl: places ? KEEP_S : 3600 });
  return Response.json(borne);
}

async function overpassPlaces(
  query: string,
  at: Coords,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<Omit<Borne, "photos" | "address" | "around"> | null> {
  const ask = async (server: string) => {
    const response = await fetcher(server, {
      method: "POST",
      headers: { "User-Agent": USER_AGENT, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ data: query }).toString(),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) throw new Error(String(response.status));
    const answer = (await response.json()) as { elements?: Element[] };
    if (!answer.elements) throw new Error("no elements");
    return readOverpass(answer.elements, at);
  };
  try {
    return await Promise.any(OVERPASS.map(ask));
  } catch {
    return nominatimPlaces(at, fetcher, wait).catch(() => null);
  }
}

/** The same places from Nominatim, one kind at a time (one request a second,
 * as its usage policy asks), within about 300 m. */
async function nominatimPlaces(
  at: Coords,
  fetcher: typeof fetch,
  wait: (ms: number) => Promise<void>,
): Promise<Omit<Borne, "photos" | "address" | "around"> | null> {
  const dLat = AROUND_M / 111_000;
  const dLng = AROUND_M / (111_000 * Math.cos((at.lat * Math.PI) / 180));
  const elements: Element[] = [];
  let answered = 0;
  for (const [i, kind] of NOMINATIM_KINDS.entries()) {
    if (i) await wait(1100);
    const url = new URL("https://nominatim.openstreetmap.org/search");
    url.search = new URLSearchParams({
      format: "jsonv2",
      q: kind,
      viewbox: `${at.lng - dLng},${at.lat + dLat},${at.lng + dLng},${at.lat - dLat}`,
      bounded: "1",
      extratags: "1",
      limit: "10",
    }).toString();
    const response = await fetcher(url, { headers: { "User-Agent": USER_AGENT, "Accept-Language": "fr" } }).catch(
      () => null,
    );
    if (!response?.ok) continue;
    answered += 1;
    const found = (await response.json()) as {
      lat?: string;
      lon?: string;
      name?: string;
      category?: string;
      type?: string;
      extratags?: Record<string, string> | null;
    }[];
    for (const place of Array.isArray(found) ? found : []) {
      if (!place.category || !place.type) continue;
      const tags: Record<string, string> = { ...(place.extratags ?? {}), [place.category]: place.type };
      if (place.name) tags.name = place.name;
      elements.push({ lat: Number(place.lat), lon: Number(place.lon), tags });
    }
  }
  return answered ? readOverpass(elements, at) : null;
}

async function photoBytes(src: string, fetcher: typeof fetch, max = PHOTO_MAX_BYTES): Promise<Response> {
  const response = await fetcher(src, { headers: { "User-Agent": USER_AGENT } }).catch(() => null);
  const type = response?.headers.get("Content-Type") ?? "";
  if (!response?.ok || !/^image\/(jpeg|png|webp)$/.test(type.split(";")[0] ?? ""))
    return Response.json({ error: "unavailable" }, { status: 502 });
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > max) return Response.json({ error: "too_large" }, { status: 502 });
  return new Response(bytes, {
    headers: { "Content-Type": type.split(";")[0] as string, "Cache-Control": "private, max-age=604800" },
  });
}
