// Downloads the live-detection model chunks (RF-DETR Nano detector +
// CPK classifier, int8 ONNX) into public/ at install time. The binary
// chunks are not committed to git; they are fetched from the existing
// public demo deployment that already hosts them. Existing files are kept.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = process.env.CPK_MODEL_BASE_URL || "https://cpk-vehicle-demo.vercel.app";

async function fetchModel(name) {
  const dir = join(root, "public", name);
  const manifestPath = join(dir, "manifest.json");
  if (existsSync(manifestPath)) {
    console.log(`[fetch-models] public/${name} already present, skipping`);
    return;
  }
  const manRes = await fetch(`${BASE}/${name}/manifest.json`);
  if (!manRes.ok) throw new Error(`[fetch-models] ${name} manifest ${manRes.status}`);
  const manifest = await manRes.json();
  mkdirSync(join(dir, "chunks"), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
  let next = 0;
  async function lane() {
    while (next < manifest.chunks.length) {
      const chunk = manifest.chunks[next++];
      const res = await fetch(`${BASE}/${name}/chunks/${chunk}`);
      if (!res.ok) throw new Error(`[fetch-models] ${name}/${chunk} ${res.status}`);
      writeFileSync(join(dir, "chunks", chunk), Buffer.from(await res.arrayBuffer()));
    }
  }
  await Promise.all(Array.from({ length: 16 }, lane));
  console.log(`[fetch-models] public/${name}: ${manifest.chunks.length} chunks downloaded`);
}

await fetchModel("detector");
await fetchModel("model");
