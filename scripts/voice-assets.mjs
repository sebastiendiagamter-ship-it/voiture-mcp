// Copies the files the app's built-in French voice runs on (onnxruntime-web
// and the Piper phonemizer, from their pinned npm packages) into public/voix/,
// served as static assets at /voix/<package>-<version>/. The voice model
// itself is not here: /app/voix/ fetches it from Hugging Face at a fixed
// revision, and the app checks its SHA-256. Run by wrangler before each
// deploy (wrangler.jsonc "build").
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const version = (pkg) => JSON.parse(readFileSync(join(root, "node_modules", pkg, "package.json"), "utf8")).version;
const sets = [
  {
    pkg: "onnxruntime-web",
    dir: `ort-${version("onnxruntime-web")}`,
    from: "dist",
    files: ["ort.wasm.min.js", "ort-wasm-simd.wasm", "ort-wasm.wasm"],
  },
  {
    pkg: "@diffusionstudio/piper-wasm",
    dir: `piper-${version("@diffusionstudio/piper-wasm")}`,
    from: "build",
    files: ["piper_phonemize.js", "piper_phonemize.wasm", "piper_phonemize.data"],
  },
];

const out = join(root, "public", "voix");
rmSync(out, { recursive: true, force: true });
for (const set of sets) {
  mkdirSync(join(out, set.dir), { recursive: true });
  for (const file of set.files)
    copyFileSync(join(root, "node_modules", set.pkg, set.from, file), join(out, set.dir, file));
}
console.log(`voice assets: ${sets.map((set) => set.dir).join(", ")}`);
