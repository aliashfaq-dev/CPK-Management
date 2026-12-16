// Live captures from the Live Camera page, persisted in this browser so
// they also appear on the Detections page. This is local-only storage
// (no DB write): the demo auth protects nothing, so captures must not be
// sent to a server until real auth exists.

export interface LiveCapture {
  id: string;
  thumb: string;
  /** ISO timestamp; displayed in Asia/Karachi. */
  capturedAt: string;
  cls: string;
  score: number;
  source: string;
  make: string | null;
  model: string | null;
  modelProb: number | null;
  type: string | null;
  colour: string | null;
}

const KEY = "vts:live-captures";
const MAX = 60;
export const LIVE_CAPTURES_EVENT = "vts:live-captures-changed";

export function loadLiveCaptures(): LiveCapture[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LiveCapture[]) : [];
  } catch {
    return [];
  }
}

function save(captures: LiveCapture[]): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(captures.slice(0, MAX)));
    window.dispatchEvent(new Event(LIVE_CAPTURES_EVENT));
  } catch {
    // Storage full (thumbnails) — drop oldest and retry once.
    try {
      window.localStorage.setItem(KEY, JSON.stringify(captures.slice(0, 20)));
      window.dispatchEvent(new Event(LIVE_CAPTURES_EVENT));
    } catch {
      /* give up silently; captures still show on Live Camera page */
    }
  }
}

export function upsertLiveCapture(capture: LiveCapture): void {
  const existing = loadLiveCaptures().filter((c) => c.id !== capture.id);
  save([capture, ...existing]);
}

export function clearLiveCaptures(): void {
  try {
    window.localStorage.removeItem(KEY);
    window.dispatchEvent(new Event(LIVE_CAPTURES_EVENT));
  } catch {
    /* ignore */
  }
}

export function formatKarachiTime(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Karachi",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(new Date(iso));
}
