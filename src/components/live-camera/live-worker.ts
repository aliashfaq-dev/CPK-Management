// Live detection inference worker.
//
// All ONNX inference runs here, off the main thread, so video playback and
// the dashboard UI never freeze. Requests are processed through a single
// serialized queue: detector and classifier runs never overlap (parallel
// runs on one WASM runtime corrupt each other and were a root cause of the
// old demo showing no boxes / 0 fps).
//
// Detector: RF-DETR Nano by Roboflow (Apache-2.0), COCO-pretrained, int8
// ONNX. Input [1,3,384,384] ImageNet norm. 384 is deliberate: at 320 the
// detections on CCTV frames collapse.
// Classifier: ResNet18 (last block fine-tuned) + model/type/colour heads,
// int8 ONNX, input [1,3,224,224]. No AGPL/YOLO components.
//
// Models ship as <1MB chunks + manifest and are downloaded 16-way parallel
// (the old sequential download of 447 chunks delayed the first box by up to
// a minute).

import * as ort from "onnxruntime-web/wasm";
import labelsJson from "./labels.json";

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const DETECTOR_SIZE = 384;
const CLASSIFIER_SIZE = 224;

// No bicycle: COCO bicycle fired constantly on car parts in Ali's phone
// test and produced junk captures. Rickshaw has no COCO class; it comes
// from the classifier type head (labels include "rickshaw").
const VEHICLE_CLASSES: Record<number, string> = {
  3: "car",
  4: "motorcycle",
  6: "bus",
  8: "truck",
};
const CLASS_THRESHOLDS: Record<string, number> = {
  car: 0.32,
  truck: 0.32,
  bus: 0.35,
  motorcycle: 0.45,
};

export interface WorkerDetection {
  /** Normalized box x1,y1,x2,y2 in 0..1 frame coordinates. */
  box: [number, number, number, number];
  cls: string;
  score: number;
}

export interface HeadResult {
  label: string;
  prob: number;
  accepted: boolean;
}

export interface WorkerPrediction {
  make: HeadResult;
  model: HeadResult;
  type: HeadResult;
  colour: HeadResult;
  /** Raw head probabilities so the UI can vote across frames per track. */
  probs: { model: number[]; type: number[]; colour: number[] };
  ms: number;
}

type InMessage =
  | { type: "init" }
  | { type: "detect"; id: number; bitmap: ImageBitmap }
  | { type: "classify"; id: number; box: [number, number, number, number] };

const ctx = self as unknown as {
  postMessage: (message: unknown) => void;
  onmessage: ((event: MessageEvent<InMessage>) => void) | null;
};

function post(message: unknown) {
  ctx.postMessage(message);
}

ort.env.wasm.wasmPaths = "/ort/";
ort.env.wasm.proxy = false;
const isolated =
  typeof crossOriginIsolated !== "undefined" && crossOriginIsolated;
ort.env.wasm.numThreads = isolated
  ? Math.min(4, navigator.hardwareConcurrency || 1)
  : 1;

type Session = Awaited<ReturnType<typeof ort.InferenceSession.create>>;

let detectorSession: Session | null = null;
let classifierSession: Session | null = null;
let lastBitmap: ImageBitmap | null = null;

async function downloadModel(
  stage: "detector" | "classifier",
  manifestUrl: string,
  chunkBase: string,
): Promise<Uint8Array> {
  const manRes = await fetch(manifestUrl);
  if (!manRes.ok) throw new Error(`${stage} manifest failed (${manRes.status})`);
  const manifest = (await manRes.json()) as { total: number; chunks: string[] };
  const parts: Uint8Array[] = new Array(manifest.chunks.length);
  let loaded = 0;
  let next = 0;
  const CONCURRENCY = 16;
  async function lane() {
    while (next < manifest.chunks.length) {
      const index = next++;
      const res = await fetch(`${chunkBase}${manifest.chunks[index]}`);
      if (!res.ok) throw new Error(`${stage} download failed (${res.status})`);
      const part = new Uint8Array(await res.arrayBuffer());
      parts[index] = part;
      loaded += part.byteLength;
      post({ type: "progress", stage, loaded, total: manifest.total });
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, manifest.chunks.length) }, lane),
  );
  const bytes = new Uint8Array(manifest.total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

async function init() {
  // Detector first so boxes can start; classifier loads right after in the
  // same serialized queue and labels fill in when it is ready.
  const detectorBytes = await downloadModel(
    "detector",
    "/detector/manifest.json",
    "/detector/chunks/",
  );
  detectorSession = await ort.InferenceSession.create(detectorBytes.buffer as ArrayBuffer, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
  post({ type: "ready", stage: "detector" });

  const classifierBytes = await downloadModel(
    "classifier",
    "/model/manifest.json",
    "/model/chunks/",
  );
  classifierSession = await ort.InferenceSession.create(classifierBytes.buffer as ArrayBuffer, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
  post({ type: "ready", stage: "classifier" });
}

function frameToTensor(
  bitmap: ImageBitmap,
  size: number,
  crop?: { sx: number; sy: number; sw: number; sh: number },
): Float32Array {
  const canvas = new OffscreenCanvas(size, size);
  const g = canvas.getContext("2d", { willReadFrequently: true });
  if (!g) throw new Error("OffscreenCanvas is not available in this browser.");
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  if (crop) {
    // Letterbox the FULL padded vehicle box (preserve aspect). The old
    // square centre-crop cut the sides off wide cars, which is a big
    // reason model came back "unknown" on close-up vehicles.
    g.fillStyle = "rgb(114,114,114)";
    g.fillRect(0, 0, size, size);
    const scale = Math.min(size / crop.sw, size / crop.sh);
    const dw = crop.sw * scale;
    const dh = crop.sh * scale;
    g.drawImage(bitmap, crop.sx, crop.sy, crop.sw, crop.sh, (size - dw) / 2, (size - dh) / 2, dw, dh);
  } else {
    g.drawImage(bitmap, 0, 0, size, size);
  }
  const { data } = g.getImageData(0, 0, size, size);
  const plane = size * size;
  const input = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    input[i] = (data[i * 4] / 255 - MEAN[0]) / STD[0];
    input[plane + i] = (data[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
    input[2 * plane + i] = (data[i * 4 + 2] / 255 - MEAN[2]) / STD[2];
  }
  return input;
}

function iou(a: WorkerDetection["box"], b: WorkerDetection["box"]): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union =
    (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return union > 0 ? inter / union : 0;
}

async function detect(id: number, bitmap: ImageBitmap) {
  if (!detectorSession) throw new Error("Detector is not loaded yet.");
  const t0 = performance.now();
  const input = frameToTensor(bitmap, DETECTOR_SIZE);
  const out = await detectorSession.run({
    pixel_values: new ort.Tensor("float32", input, [1, 3, DETECTOR_SIZE, DETECTOR_SIZE]),
  });
  const boxes = out.pred_boxes.data as Float32Array;
  const logits = out.logits.data as Float32Array;
  const dets: WorkerDetection[] = [];
  for (let i = 0; i < 300; i++) {
    let bestCls = -1;
    let bestScore = 0;
    for (const idStr of Object.keys(VEHICLE_CLASSES)) {
      const clsId = Number(idStr);
      const score = 1 / (1 + Math.exp(-logits[i * 91 + clsId]));
      if (score > bestScore) {
        bestScore = score;
        bestCls = clsId;
      }
    }
    if (bestCls < 0 || bestScore < (CLASS_THRESHOLDS[VEHICLE_CLASSES[bestCls]] ?? 0.4)) continue;
    const cx = boxes[i * 4];
    const cy = boxes[i * 4 + 1];
    const w = boxes[i * 4 + 2];
    const h = boxes[i * 4 + 3];
    const box: WorkerDetection["box"] = [
      Math.max(0, cx - w / 2),
      Math.max(0, cy - h / 2),
      Math.min(1, cx + w / 2),
      Math.min(1, cy + h / 2),
    ];
    if ((box[2] - box[0]) * bitmap.width < 10 || (box[3] - box[1]) * bitmap.height < 9) continue;
    dets.push({ box, cls: VEHICLE_CLASSES[bestCls], score: bestScore });
  }
  dets.sort((a, b) => b.score - a.score);
  const kept: WorkerDetection[] = [];
  for (const d of dets) {
    if (kept.every((k) => iou(d.box, k.box) < 0.45)) kept.push(d);
  }
  // Keep the frame for the classify step that follows in the same cycle.
  lastBitmap?.close();
  lastBitmap = bitmap;
  post({
    type: "detections",
    id,
    detections: kept.slice(0, 24),
    ms: performance.now() - t0,
  });
}

function headResult(probs: ArrayLike<number>, labels: string[], threshold: number): HeadResult {
  let best = 0;
  for (let i = 1; i < labels.length; i++) {
    if ((probs[i] ?? 0) > (probs[best] ?? 0)) best = i;
  }
  const prob = probs[best] ?? 0;
  const accepted = prob >= threshold;
  return { label: accepted ? labels[best] : "unknown", prob, accepted };
}

async function classify(id: number, box: [number, number, number, number]) {
  if (!classifierSession) throw new Error("Classifier is not loaded yet.");
  if (!lastBitmap) throw new Error("No frame available to classify.");
  const t0 = performance.now();
  const W = lastBitmap.width;
  const H = lastBitmap.height;
  const x1 = box[0] * W;
  const y1 = box[1] * H;
  const x2 = box[2] * W;
  const y2 = box[3] * H;
  const mx = (x2 - x1) * 0.12;
  const my = (y2 - y1) * 0.12;
  const cx1 = Math.max(0, x1 - mx);
  const cy1 = Math.max(0, y1 - my);
  const cx2 = Math.min(W, x2 + mx);
  const cy2 = Math.min(H, y2 + my);
  const input = frameToTensor(lastBitmap, CLASSIFIER_SIZE, {
    sx: cx1,
    sy: cy1,
    sw: Math.max(1, cx2 - cx1),
    sh: Math.max(1, cy2 - cy1),
  });
  const out = await classifierSession.run({
    data: new ort.Tensor("float32", input, [1, 3, CLASSIFIER_SIZE, CLASSIFIER_SIZE]),
  });
  const thresholds = labelsJson.thresholds;
  const model = headResult(out.model_probs.data as Float32Array, labelsJson.labels.model, thresholds.model);
  const make: HeadResult = model.accepted
    ? { ...model, label: (labelsJson.labels.model_to_make as Record<string, string>)[model.label] ?? "unknown" }
    : { ...model, label: "unknown" };
  const prediction: WorkerPrediction = {
    make,
    model,
    type: headResult(out.type_probs.data as Float32Array, labelsJson.labels.type, thresholds.type),
    colour: headResult(out.colour_probs.data as Float32Array, labelsJson.labels.colour, thresholds.colour),
    probs: {
      model: Array.from(out.model_probs.data as Float32Array),
      type: Array.from(out.type_probs.data as Float32Array),
      colour: Array.from(out.colour_probs.data as Float32Array),
    },
    ms: performance.now() - t0,
  };
  post({ type: "prediction", id, prediction });
}

// Serialized queue: one inference at a time, ever.
let queue: Promise<void> = Promise.resolve();

ctx.onmessage = (event) => {
  const message = event.data;
  queue = queue.then(async () => {
    try {
      if (message.type === "init") await init();
      else if (message.type === "detect") await detect(message.id, message.bitmap);
      else if (message.type === "classify") await classify(message.id, message.box);
    } catch (err) {
      post({
        type: "error",
        id: "id" in message ? message.id : null,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });
};
