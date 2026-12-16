"use client";

// Live vehicle detection inside the main CPK UI.
//
// Video plays on the main thread (always smooth); inference runs in a Web
// Worker through a serialized queue. Each cycle runs the detector once and
// classifies at most ONE vehicle (round-robin), caching labels on the
// track. Boxes stay on screen until the next detection replaces them
// (7s TTL) instead of expiring between slow cycles — together these fix
// the old demo's "no boxes / 0 fps" failure. Status (model loading,
// inference, fps, detections, last error) is always visible; failures are
// never silent.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  faCamera,
  faFileVideo,
  faPlay,
  faStop,
  faTowerBroadcast,
  faVideo,
} from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { cn } from "@/lib/utils";
import { upsertLiveCapture } from "@/lib/live-captures";
import type { WorkerDetection, WorkerPrediction } from "./live-worker";

type SourceKind = "test" | "file" | "webcam" | "stream";

interface Track {
  id: number;
  box: [number, number, number, number];
  cls: string;
  score: number;
  lastSeen: number;
  prediction: WorkerPrediction | null;
  classifiedAt: number;
}

interface Capture {
  trackId: number;
  thumb: string;
  time: string;
  cls: string;
  prediction: WorkerPrediction | null;
}

const TRACK_TTL_MS = 7000;
const RECLASSIFY_MS = 15000;

const SOURCE_TABS: { kind: SourceKind; label: string; icon: typeof faVideo }[] = [
  { kind: "file", label: "Video file", icon: faFileVideo },
  { kind: "test", label: "Test camera", icon: faVideo },
  { kind: "webcam", label: "Webcam", icon: faCamera },
  { kind: "stream", label: "Stream (RTSP/VLC)", icon: faTowerBroadcast },
];

function iou(a: Track["box"], b: Track["box"]): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return union > 0 ? inter / union : 0;
}

function labelLines(track: Track): [string, string] {
  const p = track.prediction;
  if (!p) return [`${track.cls} ${Math.round(track.score * 100)}%`, "pehchan ho rahi hai…"];
  const main = p.model.accepted
    ? `${p.model.label} ${Math.round(p.model.prob * 100)}%`
    : `${track.cls} · model unknown`;
  const parts = [
    p.type.accepted ? p.type.label : null,
    p.colour.accepted ? p.colour.label : null,
  ].filter(Boolean);
  return [main, parts.length > 0 ? parts.join(" · ") : "type/colour unknown"];
}

export function LiveDetectionPanel() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const tracksRef = useRef<Track[]>([]);
  const nextTrackId = useRef(1);
  const runningRef = useRef(false);
  const requestId = useRef(0);
  const pendingRef = useRef(new Map<number, (msg: Record<string, unknown>) => void>());
  const objectUrlRef = useRef<string | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const hlsRef = useRef<{ destroy: () => void } | null>(null);
  const sourceRef = useRef<SourceKind>("file");
  const sessionRef = useRef(Date.now().toString(36));

  const [source, setSource] = useState<SourceKind>("file");
  const [streamUrl, setStreamUrl] = useState("http://localhost:8888/cam/index.m3u8");
  const [running, setRunning] = useState(false);
  const [detectorReady, setDetectorReady] = useState(false);
  const [classifierReady, setClassifierReady] = useState(false);
  const [loadPct, setLoadPct] = useState<{ detector: number; classifier: number }>({ detector: 0, classifier: 0 });
  const [status, setStatus] = useState("Detection band hai. Video chuno, phir “Detection start karo” dabao.");
  const [lastError, setLastError] = useState<string | null>(null);
  const [fps, setFps] = useState(0);
  const [cycleMs, setCycleMs] = useState(0);
  const [detectionCount, setDetectionCount] = useState(0);
  const [captures, setCaptures] = useState<Capture[]>([]);

  useEffect(() => {
    sourceRef.current = source;
  }, [source]);

  const sendToWorker = useCallback((message: Record<string, unknown>, transfer?: Transferable[]) => {
    return new Promise<Record<string, unknown>>((resolve) => {
      const id = ++requestId.current;
      pendingRef.current.set(id, resolve);
      workerRef.current?.postMessage({ ...message, id }, transfer ?? []);
    });
  }, []);

  const ensureWorker = useCallback(() => {
    if (workerRef.current) return workerRef.current;
    const worker = new Worker(new URL("./live-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      const msg = event.data;
      if (msg.type === "progress") {
        const pct = Math.round((Number(msg.loaded) / Number(msg.total)) * 100);
        setLoadPct((prev) => ({ ...prev, [String(msg.stage)]: pct }));
        setStatus(`${msg.stage === "detector" ? "Detector" : "Classifier"} model load ho raha hai… ${pct}%`);
      } else if (msg.type === "ready" && msg.stage === "detector") {
        setDetectorReady(true);
        setStatus("Detector tayyar hai — boxes ana shuru ho jayenge. Classifier background mein load ho raha hai.");
      } else if (msg.type === "ready" && msg.stage === "classifier") {
        setClassifierReady(true);
        setStatus("Dono models tayyar hain — live detection chal rahi hai.");
      } else if (msg.type === "error") {
        setLastError(String(msg.message));
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id !== null) {
          pendingRef.current.get(id)?.(msg);
          pendingRef.current.delete(id);
        }
      } else {
        const id = typeof msg.id === "number" ? msg.id : null;
        if (id !== null) {
          pendingRef.current.get(id)?.(msg);
          pendingRef.current.delete(id);
        }
      }
    };
    worker.onerror = (event) => {
      setLastError(event.message || "Worker error");
    };
    workerRef.current = worker;
    worker.postMessage({ type: "init" });
    return worker;
  }, []);

  const captureThumb = useCallback((box: Track["box"]): string => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return "";
    const canvas = document.createElement("canvas");
    canvas.width = 192;
    canvas.height = 128;
    const g = canvas.getContext("2d");
    if (!g) return "";
    g.drawImage(
      video,
      box[0] * video.videoWidth,
      box[1] * video.videoHeight,
      (box[2] - box[0]) * video.videoWidth,
      (box[3] - box[1]) * video.videoHeight,
      0, 0, 192, 128,
    );
    return canvas.toDataURL("image/jpeg", 0.7);
  }, []);

  const runLoop = useCallback(async () => {
    let emaCycle = 0;
    while (runningRef.current) {
      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth || video.paused) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      const cycleStart = performance.now();
      try {
        const bitmap = await createImageBitmap(video);
        const result = await sendToWorker({ type: "detect", bitmap }, [bitmap]);
        if (!runningRef.current) break;
        if (result.type === "error") {
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        const detections = result.detections as WorkerDetection[];
        const now = performance.now();
        const tracks = tracksRef.current.filter((t) => now - t.lastSeen < TRACK_TTL_MS);
        const newCaptures: Capture[] = [];
        for (const det of detections) {
          let best: Track | null = null;
          let bestIou = 0.25;
          for (const track of tracks) {
            const value = iou(track.box, det.box);
            if (value > bestIou) {
              bestIou = value;
              best = track;
            }
          }
          if (best) {
            best.box = det.box;
            best.cls = det.cls;
            best.score = det.score;
            best.lastSeen = now;
          } else {
            const track: Track = {
              id: nextTrackId.current++,
              box: det.box,
              cls: det.cls,
              score: det.score,
              lastSeen: now,
              prediction: null,
              classifiedAt: 0,
            };
            tracks.push(track);
            const capture: Capture = {
              trackId: track.id,
              thumb: captureThumb(det.box),
              time: new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Karachi" }),
              cls: det.cls,
              prediction: null,
            };
            newCaptures.push(capture);
            // Persist so this vehicle also shows on the Detections page.
            upsertLiveCapture({
              id: `${sessionRef.current}-${track.id}`,
              thumb: capture.thumb,
              capturedAt: new Date().toISOString(),
              cls: det.cls,
              score: det.score,
              source: sourceRef.current,
              make: null,
              model: null,
              modelProb: null,
              type: null,
              colour: null,
            });
          }
        }
        tracksRef.current = tracks;
        setDetectionCount(detections.length);
        if (newCaptures.length > 0) {
          setCaptures((prev) => [...newCaptures, ...prev].slice(0, 30));
        }

        // Classify at most ONE vehicle per cycle (round-robin: the one
        // waiting longest), so a cycle stays ~detector + 1 classifier run.
        const candidate = tracks
          .filter((t) => now - t.classifiedAt > RECLASSIFY_MS)
          .sort((a, b) => a.classifiedAt - b.classifiedAt)[0];
        if (candidate && classifierReadyRef.current) {
          const predResult = await sendToWorker({ type: "classify", box: candidate.box });
          if (predResult.type === "prediction") {
            candidate.prediction = predResult.prediction as WorkerPrediction;
            candidate.classifiedAt = performance.now();
            setCaptures((prev) =>
              prev.map((c) =>
                c.trackId === candidate.id ? { ...c, prediction: candidate.prediction } : c,
              ),
            );
            // Update the persisted capture with labels for Detections page.
            const p = candidate.prediction;
            if (p) {
              upsertLiveCapture({
                id: `${sessionRef.current}-${candidate.id}`,
                thumb: captureThumb(candidate.box),
                capturedAt: new Date().toISOString(),
                cls: candidate.cls,
                score: candidate.score,
                source: sourceRef.current,
                make: p.make.accepted ? p.make.label : null,
                model: p.model.accepted ? p.model.label : null,
                modelProb: p.model.accepted ? p.model.prob : null,
                type: p.type.accepted ? p.type.label : null,
                colour: p.colour.accepted ? p.colour.label : null,
              });
            }
          }
        }
      } catch (err) {
        setLastError(err instanceof Error ? err.message : String(err));
        await new Promise((r) => setTimeout(r, 500));
      }
      const cycle = performance.now() - cycleStart;
      emaCycle = emaCycle === 0 ? cycle : emaCycle * 0.6 + cycle * 0.4;
      setCycleMs(Math.round(emaCycle));
      setFps(Math.round((1000 / Math.max(emaCycle, 1)) * 10) / 10);
    }
  }, [captureThumb, sendToWorker]);

  const classifierReadyRef = useRef(false);
  useEffect(() => {
    classifierReadyRef.current = classifierReady;
  }, [classifierReady]);

  // Overlay drawing: decoupled from inference, redrawn every animation
  // frame from the latest tracks so boxes never flicker out between cycles.
  useEffect(() => {
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (!video || !canvas) return;
      const rect = video.getBoundingClientRect();
      if (canvas.width !== Math.round(rect.width) || canvas.height !== Math.round(rect.height)) {
        canvas.width = Math.round(rect.width);
        canvas.height = Math.round(rect.height);
      }
      const g = canvas.getContext("2d");
      if (!g) return;
      g.clearRect(0, 0, canvas.width, canvas.height);
      if (!video.videoWidth) return;
      // object-contain letterboxing
      const scale = Math.min(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
      const dw = video.videoWidth * scale;
      const dh = video.videoHeight * scale;
      const ox = (canvas.width - dw) / 2;
      const oy = (canvas.height - dh) / 2;
      const now = performance.now();
      for (const track of tracksRef.current) {
        const age = now - track.lastSeen;
        if (age > TRACK_TTL_MS) continue;
        const x = ox + track.box[0] * dw;
        const y = oy + track.box[1] * dh;
        const w = (track.box[2] - track.box[0]) * dw;
        const h = (track.box[3] - track.box[1]) * dh;
        g.globalAlpha = age > TRACK_TTL_MS - 1500 ? 0.45 : 1;
        g.strokeStyle = "#dc2626";
        g.lineWidth = 2;
        g.strokeRect(x, y, w, h);
        const [line1, line2] = labelLines(track);
        g.font = "600 12px system-ui, sans-serif";
        const textW = Math.max(g.measureText(line1).width, g.measureText(line2).width) + 10;
        const labelY = Math.max(0, y - 34);
        g.fillStyle = "#1e3a8a";
        g.fillRect(x, labelY, textW, 34);
        g.fillStyle = "#ffffff";
        g.fillText(line1, x + 5, labelY + 14);
        g.font = "11px system-ui, sans-serif";
        g.fillText(line2, x + 5, labelY + 28);
        g.globalAlpha = 1;
      }
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  const stopSources = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
  }, []);

  const start = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    setLastError(null);
    ensureWorker();
    try {
      if (source === "webcam") {
        stopSources();
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        streamRef.current = stream;
        video.srcObject = stream;
        video.removeAttribute("src");
      } else if (source === "stream") {
        stopSources();
        video.srcObject = null;
        if (video.canPlayType("application/vnd.apple.mpegurl")) {
          video.src = streamUrl;
        } else {
          const Hls = (await import("hls.js")).default;
          if (!Hls.isSupported()) throw new Error("Is browser mein HLS support nahi hai.");
          const hls = new Hls({ lowLatencyMode: true });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (data.fatal) {
              setLastError(
                `Stream nahi chal rahi (${data.type}). MediaMTX chal raha hai? URL sahi hai? Chrome popup aaya ho to Allow dabao.`,
              );
            }
          });
          hls.loadSource(streamUrl);
          hls.attachMedia(video);
          hlsRef.current = hls;
        }
      } else if (source === "test") {
        stopSources();
        video.srcObject = null;
        video.src = "/stream.mp4";
        video.loop = true;
      } else if (!video.src && !video.srcObject) {
        setLastError("Pehle video file chuno, phir Detection start karo.");
        return;
      }
      video.muted = true;
      await video.play();
    } catch (err) {
      setLastError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (!runningRef.current) {
      runningRef.current = true;
      setRunning(true);
      setStatus(detectorReady ? "Live detection chal rahi hai." : "Models load ho rahe hain…");
      void runLoop();
    }
  }, [detectorReady, ensureWorker, runLoop, source, stopSources, streamUrl]);

  const stop = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
    tracksRef.current = [];
    setDetectionCount(0);
    setFps(0);
    videoRef.current?.pause();
    setStatus("Detection band kar di hai.");
  }, []);

  useEffect(() => {
    return () => {
      runningRef.current = false;
      stopSources();
      workerRef.current?.terminate();
    };
  }, [stopSources]);

  const onFile = (file: File | undefined) => {
    const video = videoRef.current;
    if (!file || !video) return;
    stopSources();
    const url = URL.createObjectURL(file);
    objectUrlRef.current = url;
    video.srcObject = null;
    video.src = url;
    video.loop = true;
    video.muted = true;
    void video.play().catch(() => undefined);
    setStatus(`Video tayyar hai: ${file.name}. Ab “Detection start karo” dabao.`);
  };

  return (
    <Card className="shrink-0">
      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-base font-semibold text-fg">Live detection</h2>
          <span className="text-xs text-muted">
            Video chalao — gaariyon par box aur make/model/type/colour live aayega. Sure na ho to unknown.
          </span>
          <div className="ml-auto flex flex-wrap gap-2" role="tablist" aria-label="Video source">
            {SOURCE_TABS.map((tab) => (
              <button
                key={tab.kind}
                type="button"
                role="tab"
                aria-selected={source === tab.kind}
                onClick={() => setSource(tab.kind)}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors",
                  source === tab.kind
                    ? "border-accent bg-accent text-white"
                    : "border-line bg-surface text-fg hover:bg-subtle",
                )}
              >
                <FontAwesomeIcon icon={tab.icon} />
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {source === "file" && (
            <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-line bg-surface px-3.5 text-sm font-medium text-fg hover:bg-subtle">
              <FontAwesomeIcon icon={faFileVideo} />
              Apni video chuno
              <input
                type="file"
                accept="video/*"
                className="sr-only"
                aria-label="Video file chuno"
                onChange={(e) => onFile(e.target.files?.[0])}
              />
            </label>
          )}
          {source === "stream" && (
            <input
              value={streamUrl}
              onChange={(e) => setStreamUrl(e.target.value)}
              aria-label="HLS stream URL"
              className="h-9 w-full max-w-md rounded-md border border-line bg-surface px-3 text-sm text-fg"
              placeholder="http://localhost:8888/cam/index.m3u8"
            />
          )}
          {running ? (
            <Button variant="danger" icon={faStop} onClick={stop}>
              Detection band karo
            </Button>
          ) : (
            <Button icon={faPlay} onClick={() => void start()}>
              Detection start karo
            </Button>
          )}
          <p className="text-xs text-muted" aria-live="polite">
            {status}
          </p>
        </div>

        <div className="relative overflow-hidden rounded-md bg-feed">
          <video ref={videoRef} className="aspect-video w-full object-contain" playsInline muted />
          <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 h-full w-full" />
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted" aria-live="polite">
          <span>
            Detector:{" "}
            <strong className="text-fg">{detectorReady ? "tayyar" : `${loadPct.detector}% load`}</strong>
          </span>
          <span>
            Classifier:{" "}
            <strong className="text-fg">{classifierReady ? "tayyar" : `${loadPct.classifier}% load`}</strong>
          </span>
          <span>
            Detection speed: <strong className="text-fg">{fps.toFixed(1)} fps</strong>
            {cycleMs > 0 ? ` (cycle ${cycleMs} ms)` : ""}
          </span>
          <span>
            Gaariyan is frame mein: <strong className="text-fg">{detectionCount}</strong>
          </span>
          {lastError && (
            <span className="font-medium text-danger-strong">Error: {lastError}</span>
          )}
        </div>

        {captures.length > 0 && (
          <div>
            <h3 className="mb-2 text-sm font-semibold text-fg">Captures ({captures.length})</h3>
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              {captures.map((capture) => {
                const p = capture.prediction;
                return (
                  <li key={capture.trackId} className="overflow-hidden rounded-md border border-line bg-surface">
                    {capture.thumb ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={capture.thumb} alt={`${capture.cls} capture`} className="aspect-[3/2] w-full object-cover" />
                    ) : (
                      <div className="aspect-[3/2] w-full bg-subtle" />
                    )}
                    <div className="p-2 text-xs">
                      <p className="font-semibold text-fg">
                        {p?.model.accepted ? p.model.label : `${capture.cls} · model unknown`}
                      </p>
                      <p className="text-muted">
                        {p
                          ? `${p.type.accepted ? p.type.label : "type unknown"} · ${p.colour.accepted ? p.colour.label : "colour unknown"}`
                          : "pehchan ho rahi hai…"}
                      </p>
                      <p className="text-muted">
                        {capture.time}
                        {p?.model.accepted ? ` · ${Math.round(p.model.prob * 100)}% confidence` : ""}
                      </p>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <details className="rounded-md border border-line bg-subtle p-3 text-sm text-fg">
          <summary className="cursor-pointer font-medium">RTSP camera / VLC stream kaise lagayein (Roman Urdu guide)</summary>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted">
            <li>Browser RTSP direct nahi chala sakta — pehle RTSP ko HLS mein badalna parta hai.</li>
            <li>
              Apne PC par <strong className="text-fg">MediaMTX</strong> (free) chalao. <code>mediamtx.yml</code> mein camera ke liye:
              <pre className="mt-1 overflow-x-auto rounded bg-surface p-2 text-xs text-fg">{`paths:\n  cam:\n    source: rtsp://user:password@192.168.1.10:554/stream1`}</pre>
            </li>
            <li>
              VLC se video stream karni hai to VLC → Media → Stream → destination <strong className="text-fg">RTSP</strong>, address{" "}
              <code>rtsp://localhost:8554/cam</code> rakho (MediaMTX chal raha ho).
            </li>
            <li>
              Upar <strong className="text-fg">Stream (RTSP/VLC)</strong> tab mein ye URL lagao:{" "}
              <code>http://localhost:8888/cam/index.m3u8</code> phir “Detection start karo” dabao.
            </li>
            <li>Chrome “local network access” popup dikhaye to <strong className="text-fg">Allow</strong> dabana hai.</li>
          </ol>
        </details>
      </div>
    </Card>
  );
}
