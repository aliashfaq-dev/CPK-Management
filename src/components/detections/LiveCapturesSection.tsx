"use client";

// Live captures made on the Live Camera page (stored in this browser),
// shown above the database detections so both logics connect: jo gaari
// Live Camera mein detect hui, woh yahan Detections mein bhi dikhti hai.

import { useCallback, useEffect, useState } from "react";
import { faTrash, faVideo } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import {
  clearLiveCaptures,
  formatKarachiTime,
  LIVE_CAPTURES_EVENT,
  loadLiveCaptures,
  type LiveCapture,
} from "@/lib/live-captures";

export function LiveCapturesSection() {
  const [captures, setCaptures] = useState<LiveCapture[]>([]);

  const refresh = useCallback(() => setCaptures(loadLiveCaptures()), []);

  useEffect(() => {
    refresh();
    window.addEventListener(LIVE_CAPTURES_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(LIVE_CAPTURES_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [refresh]);

  if (captures.length === 0) return null;

  return (
    <Card className="mb-4 p-5">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <FontAwesomeIcon icon={faVideo} className="text-accent" aria-hidden />
        <h2 className="text-sm font-semibold text-fg">
          Live captures ({captures.length})
        </h2>
        <span className="rounded-md border border-line px-2 py-0.5 text-xs text-muted">
          Live Camera se — is browser mein saved, database wali detections neeche hain
        </span>
        <Button
          variant="ghost"
          className="ml-auto"
          aria-label="Clear live captures"
          onClick={() => {
            clearLiveCaptures();
            refresh();
          }}
        >
          <FontAwesomeIcon icon={faTrash} aria-hidden /> Clear
        </Button>
      </div>
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {captures.map((capture) => (
          <li key={capture.id} className="overflow-hidden rounded-md border border-line bg-surface">
            {capture.thumb ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={capture.thumb}
                alt={`${capture.cls} live capture`}
                className="aspect-[3/2] w-full object-cover"
              />
            ) : null}
            <div className="p-2 text-xs">
              <p className="font-semibold text-fg">
                {capture.model
                  ? `${capture.model}${capture.modelProb ? ` ${Math.round(capture.modelProb * 100)}%` : ""}`
                  : `${capture.cls} · model unknown`}
              </p>
              <p className="text-muted">
                {[capture.type, capture.colour].filter(Boolean).join(" · ") || "type/colour unknown"}
              </p>
              <p className="text-muted">
                {formatKarachiTime(capture.capturedAt)} · {capture.source}
              </p>
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
