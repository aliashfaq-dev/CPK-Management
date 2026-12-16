// Copies the ONNX Runtime Web WASM backend next to the app so it is served
// from the same origin (public/ort/) instead of a CDN. Runs on postinstall,
// so a fresh `npm install` (local or on Vercel) always produces these files.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "node_modules", "onnxruntime-web", "dist");
const dstDir = join(root, "public", "ort");
const files = ["ort-wasm-simd-threaded.wasm", "ort-wasm-simd-threaded.mjs"];

if (!existsSync(srcDir)) {
  console.warn("[copy-ort-wasm] onnxruntime-web not installed yet, skipping");
  process.exit(0);
}
mkdirSync(dstDir, { recursive: true });
for (const f of files) {
  copyFileSync(join(srcDir, f), join(dstDir, f));
  console.log(`[copy-ort-wasm] public/ort/${f}`);
}
