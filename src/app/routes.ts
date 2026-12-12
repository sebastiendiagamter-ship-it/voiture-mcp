// /app: a small home-screen web app (iPhone "Add to Home Screen") for the
// owner. It is static: the page asks for MCP_BEARER_TOKEN once, keeps it in
// that device's localStorage, and calls this server's own /mcp endpoint, so
// every command goes through the same auth, confirm gate, dangerous-command
// gate, and audit log as any other MCP client.

import { bytesFromBase64 } from "../bytes";
import SCRIPT from "./client.js.txt";
import { FONTS_WOFF2_B64 } from "./fonts";
import { ICON_180_PNG_B64, ICON_512_PNG_B64 } from "./icons";
import PAGE from "./index.html";
import { SERVICE_WORKER } from "./push";
import { VOICE_SCRIPT } from "./voice-parser";

export const APP_PATH = "/app";

/** Same-origin script, fonts and fetch only; inline styles for the single page; the
 * owner's car photo as a blob: URL; OpenStreetMap tiles for the Localisation map. */
export const APP_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src 'self' blob: https://tile.openstreetmap.org https://upload.wikimedia.org; font-src 'self'; media-src blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const MANIFEST = JSON.stringify({
  name: "Ma voiture",
  short_name: "Ma voiture",
  start_url: "/app",
  scope: "/app",
  display: "standalone",
  background_color: "#060608",
  theme_color: "#060608",
  lang: "fr",
  icons: [
    { src: "/app/icon-180.png", sizes: "180x180", type: "image/png" },
    { src: "/app/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  ],
});

export function isAppPath(pathname: string): boolean {
  return pathname === APP_PATH || pathname.startsWith(`${APP_PATH}/`);
}

function asset(body: BodyInit, contentType: string, cacheSeconds: number): Response {
  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : "no-cache",
    },
  });
}

/** The app's files, or null for any other path under /app. GET and HEAD only. */
export function appResponse(pathname: string): Response | null {
  switch (pathname) {
    case APP_PATH:
    case `${APP_PATH}/`:
      return asset(PAGE, "text/html; charset=utf-8", 0);
    case `${APP_PATH}/app.js`:
      return asset(SCRIPT, "text/javascript; charset=utf-8", 0);
    case `${APP_PATH}/sw.js`: {
      // Registered with scope /app so it also covers the start URL.
      const response = asset(SERVICE_WORKER, "text/javascript; charset=utf-8", 0);
      response.headers.set("Service-Worker-Allowed", APP_PATH);
      return response;
    }
    case `${APP_PATH}/voice.js`:
      return asset(VOICE_SCRIPT, "text/javascript; charset=utf-8", 0);
    case `${APP_PATH}/manifest.webmanifest`:
      return asset(MANIFEST, "application/manifest+json", 0);
    case `${APP_PATH}/icon-180.png`:
      return asset(bytesFromBase64(ICON_180_PNG_B64, 65_536), "image/png", 0);
    case `${APP_PATH}/icon-512.png`:
      return asset(bytesFromBase64(ICON_512_PNG_B64, 65_536), "image/png", 0);
    default: {
      const file = pathname.startsWith(FONT_PREFIX) ? pathname.slice(FONT_PREFIX.length) : "";
      const font = Object.hasOwn(FONTS_WOFF2_B64, file) ? FONTS_WOFF2_B64[file] : undefined;
      return font ? asset(bytesFromBase64(font, 65_536), "font/woff2", 604_800) : null;
    }
  }
}

const FONT_PREFIX = `${APP_PATH}/fonts/`;
