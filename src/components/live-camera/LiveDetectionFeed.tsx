"use client";

// Auto-starting live detection inside the existing camera card (the place
// Ali pointed at), driven by Settings: camera.streamUrl (video URL / HLS
// from an RTSP bridge) or the test video file saved in Settings. No start
// buttons on this page — open Live Camera and it plays + detects.
//
// Quality fixes from Ali's phone recording (20s cycle, junk/duplicate
// captures, model unknown):
// - frames downscaled to 640px before the worker (faster on phones)
// - a vehicle must be seen in 2 cycles before it becomes a capture
// - captures only for car/truck/bus (or classifier-typed rickshaw),
//   min size + score, deduped by box overlap + thumbnail hash, one
//   capture per vehicle, labels updated in place
// - classification votes across frames per track; largest cars first;
//   on slow devices classification runs every 3rd cycle so boxes keep up

import { useCallback, useEffect, useRef, useState } from "react";
import type { Camera } from "@/types";
import { upsertLiveCapture } from "@/lib/live-captures";
import { loadTestVideo } from "@/lib/test-video";
import labelsJson from "./labels.json";
import type { WorkerDetection, WorkerPrediction } from "./live-worker";

export interface FeedCapture {
  trackId: number;
  thumb: string;
  time: string;
  cls: string;
  label: string;
  sub: string;
}

interface Track {
  id: number;
  box: [number, number, number, number];
  cls: string;
  score: number;
  lastSeen: number;
  hits: number;
  captured: boolean;
  votes: { model: number[]; type: number[]; colour: number[] } | null;
  classifyCount: number;
  lastClassifyArea: number;
}

const TRACK_TTL_MS = 12000;
const CAPTURE_CLASSES = new Set(["car", "truck", "bus"]);

function iou(a: Track["box"], b: Track["box"]): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return union > 0 ? inter / union : 0;
}

function area(box: Track["box"]): number {
  return (box[2] - box[0]) * (box[3] - box[1]);
}

function votedLabel(probs: number[] | undefined, labels: string[], threshold: number) {
  if (!probs) return { label: "unknown", prob: 0, accepted: false };
  const total = probs.reduce((a, b) => a + b, 0) || 1;
  let best = 0;
  for (let i = 1; i < labels.length; i++) if ((probs[i] ?? 0) > (probs[best] ?? 0)) best = i;
  const prob = (probs[best] ?? 0) / total;
  return { label: prob >= threshold ? labels[best] : "unknown", prob, accepted: prob >= threshold };
}

function trackLabels(track: Track) {
  const t = labelsJson.thresholds;
  const model = votedLabel(track.votes?.model, labelsJson.labels.model, t.model);
  const type = votedLabel(track.votes?.type, labelsJson.labels.type, t.type);
  const colour = votedLabel(track.votes?.colour, labelsJson.labels.colour, t.colour);
  const isRickshaw = type.accepted && type.label === "rickshaw";
  const cls = isRickshaw ? "rickshaw" : track.cls;
  const main = isRickshaw
    ? `rickshaw ${Math.round(type.prob * 100)}%`
    : model.accepted
      ? `${model.label} ${Math.round(model.prob * 100)}%`
      : `${cls} · model unknown`;
  const parts = [type.accepted && !isRickshaw ? type.label : null, colour.accepted ? colour.label : null].filter(Boolean);
  return { model, type, colour, cls, main, sub: parts.length ? parts.join(" · ") : track.votes ? "type/colour unknown" : "pehchan ho rahi hai…" };
}

interface Props {
  camera: Camera;
  active: boolean;
  onCaptures: (captures: FeedCapture[]) => void;
  onStatus: (status: string) => void;
}

export function LiveDetectionFeed({ camera, active, onCaptures, onStatus }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const tracksRef = useRef<Track[]>([]);
  const capturesRef = useRef<FeedCapture[]>([]);
  const captureMetaRef = useRef<{ box: Track["box"]; hash: string; at: number }[]>([]);
  const nextId = useRef(1);
  const runningRef = useRef(false);
  const requestId = useRef(0);
  const pendingRef = useRef(new Map<number, (msg: Record<string, unknown>) => void>());
  const classifierReadyRef = useRef(false);
  const sessionRef = useRef(Date.now().toString(36));
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const send = useCallback((message: Record<string, unknown>, transfer?: Transferable[]) => {
    return new Promise<Record<string, unknown>>((resolve) => {
      const id = ++requestId.current;
      pendingRef.current.set(id, resolve);
      workerRef.current?.postMessage({ ...message, id }, transfer ?? []);
    });
  }, []);

  const thumbAndHash = useCallback((box: Track["box"]) => {
    const video = videoRef.current;
    if (!video?.videoWidth) return { thumb: "", hash: "" };
    const canvas = document.createElement("canvas");
    canvas.width = 192;
    canvas.height = 128;
    const g = canvas.getContext("2d");
    if (!g) return { thumb: "", hash: "" };
    g.drawImage(video, box[0] * video.videoWidth, box[1] * video.videoHeight,
      (box[2] - box[0]) * video.videoWidth, (box[3] - box[1]) * video.videoHeight, 0, 0, 192, 128);
    const small = document.createElement("canvas");
    small.width = 8; small.height = 8;
    const sg = small.getContext("2d");
    let hash = "";
    if (sg) {
      sg.drawImage(canvas, 0, 0, 8, 8);
      const d = sg.getImageData(0, 0, 8, 8).data;
      const grey: number[] = [];
      for (let i = 0; i < 64; i++) grey.push((d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3);
      const avg = grey.reduce((a, b) => a + b, 0) / 64;
      hash = grey.map((v) => (v > avg ? "1" : "0")).join("");
    }
    return { thumb: canvas.toDataURL("image/jpeg", 0.7), hash };
  }, []);

  const publishCapture = useCallback((track: Track, thumb: string) => {
    const l = trackLabels(track);
    const capture: FeedCapture = {
      trackId: track.id,
      thumb,
      time: new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Karachi" }),
      cls: l.cls,
      label: l.main,
      sub: l.sub,
    };
    const existing = capturesRef.current.findIndex((c) => c.trackId === track.id);
    capturesRef.current = existing >= 0
      ? capturesRef.current.map((c) => (c.trackId === track.id ? { ...capture, thumb: thumb || c.thumb, time: c.time } : c))
      : [capture, ...capturesRef.current].slice(0, 30);
    onCaptures([...capturesRef.current]);
    upsertLiveCapture({
      id: `${sessionRef.current}-${track.id}`,
      thumb: capturesRef.current.find((c) => c.trackId === track.id)?.thumb ?? thumb,
      capturedAt: new Date().toISOString(),
      cls: l.cls,
      score: track.score,
      source: camera.id,
      make: l.model.accepted ? (labelsJson.labels.model_to_make as Record<string, string>)[l.model.label] ?? null : null,
      model: l.model.accepted ? l.model.label : null,
      modelProb: l.model.accepted ? l.model.prob : null,
      type: l.type.accepted ? l.type.label : null,
      colour: l.colour.accepted ? l.colour.label : null,
    });
  }, [camera.id, onCaptures]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    let hls: { destroy: () => void } | null = null;
    const video = videoRef.current;
    if (!video) return;

    const worker = new Worker(new URL("./live-worker.ts", import.meta.url), { type: "module" });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      const msg = event.data;
      if (msg.type === "progress") {
        onStatus(`${msg.stage === "detector" ? "Detector" : "Classifier"} load ho raha hai… ${Math.round((Number(msg.loaded) / Number(msg.total)) * 100)}%`);
      } else if (msg.type === "ready" && msg.stage === "detector") {
        setReady(true);
        onStatus("Live detection chal rahi hai.");
      } else if (msg.type === "ready" && msg.stage === "classifier") {
        classifierReadyRef.current = true;
      } else {
        if (msg.type === "error") setError(String(msg.message));
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id !== null) { pendingRef.current.get(id)?.(msg); pendingRef.current.delete(id); }
      }
    };
    worker.onerror = (e) => setError(e.message || "Worker error");
    worker.postMessage({ type: "init" });

    const startSource = async () => {
      const url = camera.streamUrl?.trim();
      try {
        if (url && /\.m3u8($|\?)/i.test(url) && !video.canPlayType("application/vnd.apple.mpegurl")) {
          const Hls = (await import("hls.js")).default;
          if (!Hls.isSupported()) throw new Error("Is browser mein HLS support nahi hai.");
          const instance = new Hls({ lowLatencyMode: true });
          instance.on(Hls.Events.ERROR, (_e, data) => {
            if (data.fatal) setError("Stream nahi chal rahi — Settings mein URL check karo, MediaMTX chal raha hai?");
          });
          instance.loadSource(url);
          instance.attachMedia(video);
          hls = instance;
        } else if (url) {
          video.src = url;
          video.loop = true;
        } else {
          const file = await loadTestVideo();
          if (cancelled) return;
          if (file) {
            objectUrl = URL.createObjectURL(file);
            video.src = objectUrl;
          } else {
            video.src = "/stream.mp4";
          }
          video.loop = true;
        }
        video.muted = true;
        await video.play();
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void startSource();

    runningRef.current = true;
    const loop = async () => {
      let cycle = 0;
      let ema = 0;
      while (runningRef.current && !cancelled) {
        if (!video.videoWidth || video.readyState < 2 || video.paused) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        const t0 = performance.now();
        try {
          const scale = Math.min(1, 640 / video.videoWidth);
          const bitmap = await createImageBitmap(video, {
            resizeWidth: Math.round(video.videoWidth * scale),
            resizeHeight: Math.round(video.videoHeight * scale),
          });
          const result = await send({ type: "detect", bitmap }, [bitmap]);
          if (!runningRef.current || cancelled) break;
          if (result.type !== "error") {
            const detections = result.detections as WorkerDetection[];
            const now = performance.now();
            const tracks = tracksRef.current.filter((t) => now - t.lastSeen < TRACK_TTL_MS);
            for (const det of detections) {
              let best: Track | null = null;
              let bestIou = 0.2;
              for (const track of tracks) {
                const v = iou(track.box, det.box);
                if (v > bestIou) { bestIou = v; best = track; }
              }
              if (best) {
                best.box = det.box; best.cls = det.cls; best.score = det.score;
                best.lastSeen = now; best.hits += 1;
              } else {
                tracks.push({ id: nextId.current++, box: det.box, cls: det.cls, score: det.score,
                  lastSeen: now, hits: 1, captured: false, votes: null, classifyCount: 0, lastClassifyArea: 0 });
              }
            }
            tracksRef.current = tracks;

            // One capture per confirmed vehicle; dedupe vs recent captures.
            for (const track of tracks) {
              if (track.captured || track.hits < 2) continue;
              const l = trackLabels(track);
              if (!CAPTURE_CLASSES.has(track.cls) && l.cls !== "rickshaw") continue;
              if (track.score < 0.45 || area(track.box) < 0.004) continue;
              const { thumb, hash } = thumbAndHash(track.box);
              const dup = captureMetaRef.current.some((m) =>
                now - m.at < 60000 && (iou(m.box, track.box) > 0.3 ||
                  (hash && m.hash && [...hash].filter((c, i) => c !== m.hash[i]).length <= 6)));
              track.captured = true;
              if (dup) continue;
              captureMetaRef.current = [{ box: track.box, hash, at: now }, ...captureMetaRef.current].slice(0, 40);
              publishCapture(track, thumb);
            }

            // Classify: largest cars first, vote across frames (max 3 votes
            // or when the vehicle got much bigger = better crop).
            cycle += 1;
            const slow = ema > 4000;
            if (classifierReadyRef.current && (!slow || cycle % 3 === 0)) {
              const candidate = tracks
                .filter((t) => CAPTURE_CLASSES.has(t.cls) || t.cls === "motorcycle")
                .filter((t) => t.classifyCount < 3 && area(t.box) > t.lastClassifyArea * 1.25)
                .sort((a, b) => area(b.box) - area(a.box))[0];
              if (candidate) {
                const pred = await send({ type: "classify", box: candidate.box });
                if (pred.type === "prediction") {
                  const p = pred.prediction as WorkerPrediction;
                  if (!candidate.votes) candidate.votes = { model: [...p.probs.model], type: [...p.probs.type], colour: [...p.probs.colour] };
                  else {
                    p.probs.model.forEach((v, i) => { candidate.votes!.model[i] = (candidate.votes!.model[i] ?? 0) + v; });
                    p.probs.type.forEach((v, i) => { candidate.votes!.type[i] = (candidate.votes!.type[i] ?? 0) + v; });
                    p.probs.colour.forEach((v, i) => { candidate.votes!.colour[i] = (candidate.votes!.colour[i] ?? 0) + v; });
                  }
                  candidate.classifyCount += 1;
                  candidate.lastClassifyArea = area(candidate.box);
                  if (candidate.captured) publishCapture(candidate, thumbAndHash(candidate.box).thumb);
                }
              }
            }
            onStatus(`Live detection chal rahi hai · ${detections.length} gaariyan · cycle ${Math.round(ema || performance.now() - t0)} ms`);
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
          await new Promise((r) => setTimeout(r, 500));
        }
        const took = performance.now() - t0;
        ema = ema === 0 ? took : ema * 0.6 + took * 0.4;
      }
    };
    void loop();

    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const canvas = canvasRef.current;
      if (!canvas || !video.videoWidth) return;
      const rect = video.getBoundingClientRect();
      if (canvas.width !== Math.round(rect.width) || canvas.height !== Math.round(rect.height)) {
        canvas.width = Math.round(rect.width);
        canvas.height = Math.round(rect.height);
      }
      const g = canvas.getContext("2d");
      if (!g) return;
      g.clearRect(0, 0, canvas.width, canvas.height);
      // object-cover mapping (camera card fills its area)
      const scale = Math.max(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
      const dw = video.videoWidth * scale;
      const dh = video.videoHeight * scale;
      const ox = (canvas.width - dw) / 2;
      const oy = (canvas.height - dh) / 2;
      const now = performance.now();
      for (const track of tracksRef.current) {
        if (now - track.lastSeen > TRACK_TTL_MS || track.hits < 1) continue;
        const x = ox + track.box[0] * dw;
        const y = oy + track.box[1] * dh;
        const w = (track.box[2] - track.box[0]) * dw;
        const h = (track.box[3] - track.box[1]) * dh;
        g.strokeStyle = "#dc2626";
        g.lineWidth = 2;
        g.strokeRect(x, y, w, h);
        const l = trackLabels(track);
        g.font = "600 11px system-ui, sans-serif";
        const textW = Math.max(g.measureText(l.main).width, g.measureText(l.sub).width) + 10;
        const labelY = Math.max(0, y - 32);
        g.fillStyle = "#1e3a8a";
        g.fillRect(x, labelY, textW, 32);
        g.fillStyle = "#ffffff";
        g.fillText(l.main, x + 5, labelY + 13);
        g.font = "10px system-ui, sans-serif";
        g.fillText(l.sub, x + 5, labelY + 26);
      }
    };
    raf = requestAnimationFrame(draw);

    return () => {
      cancelled = true;
      runningRef.current = false;
      cancelAnimationFrame(raf);
      hls?.destroy();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      worker.terminate();
      workerRef.current = null;
      classifierReadyRef.current = false;
      tracksRef.current = [];
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, camera.id, camera.streamUrl]);

  return (
    <div className="relative h-full w-full overflow-hidden bg-feed text-white">
      <video ref={videoRef} muted playsInline loop className="absolute inset-0 h-full w-full object-cover" />
      <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />
      <span className="absolute left-2 top-2 rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-medium">{camera.id}</span>
      <span className="absolute right-2 top-2 rounded bg-danger px-1.5 py-0.5 text-[10px] font-medium">
        {ready ? "LIVE · detection on" : "LIVE · model load ho raha hai"}
      </span>
      {error && (
        <span className="absolute bottom-2 left-2 right-2 rounded bg-danger px-2 py-1 text-[11px] font-medium">{error}</span>
      )}
    </div>
  );
}
