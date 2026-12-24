// Copies MapLibre GL JS (the vector map's renderer, pinned npm package) into
// public/carte/maplibre-<version>/, served as static assets: the page's CSP
// only runs scripts and workers from the app itself. Run by wrangler before
// each deploy (wrangler.jsonc "build"), after the voice's assets.
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const from = join(root, "node_modules", "maplibre-gl", "dist");
const { version } = JSON.parse(readFileSync(join(root, "node_modules", "maplibre-gl", "package.json"), "utf8"));
const out = join(root, "public", "carte");
rmSync(out, { recursive: true, force: true });
const dir = join(out, `maplibre-${version}`);
mkdirSync(dir, { recursive: true });
// The main module loads its worker next to itself (maplibre-gl-worker.mjs).
for (const file of ["maplibre-gl.mjs", "maplibre-gl-shared.mjs", "maplibre-gl-worker.mjs"])
  copyFileSync(join(from, file), join(dir, file));
console.log(`map assets: maplibre-${version}`);
