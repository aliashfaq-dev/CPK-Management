"use client";

import { useState } from "react";
import { faPen, faPlus } from "@fortawesome/free-solid-svg-icons";
import type { Camera, CameraStatus } from "@/types";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useLocalStorage } from "@/hooks/useLocalStorage";
import { SettingsSection } from "./SettingsSection";
import { clearTestVideo, saveTestVideo } from "@/lib/test-video";

const RESOLUTIONS = ["1280×720", "1920×1080", "2560×1440"].map((value) => ({ value, label: value }));
const STATUSES: Array<{ value: CameraStatus; label: string }> = [
  { value: "online", label: "Online" },
  { value: "warning", label: "Warning" },
  { value: "offline", label: "Offline" },
];

type Draft = Pick<Camera, "name" | "location" | "resolution" | "status"> & { streamUrl: string };
const EMPTY_DRAFT: Draft = { name: "", location: "", resolution: "1920×1080", status: "online", streamUrl: "" };

export function CameraSettings({ initialCameras }: { initialCameras: Camera[] }) {
  const [cameras, setCameras] = useLocalStorage<Camera[]>("vts:cameras", initialCameras);
  const [editingId, setEditingId] = useState<string | "new" | null>(null);
  const [testVideoMsg, setTestVideoMsg] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);

  const openNew = () => {
    setDraft(EMPTY_DRAFT);
    setEditingId("new");
  };

  const openEdit = (camera: Camera) => {
    setDraft({ name: camera.name, location: camera.location, resolution: camera.resolution, status: camera.status, streamUrl: camera.streamUrl ?? "" });
    setEditingId(camera.id);
  };

  const save = () => {
    if (!draft.name.trim() || !draft.location.trim()) return;
    const clean = { ...draft, streamUrl: draft.streamUrl.trim() || undefined };
    if (editingId === "new") {
      const nextNumber = cameras.reduce((max, c) => Math.max(max, Number(c.id.replace(/\D/g, ""))), 0) + 1;
      setCameras((current) => [
        ...current,
        {
          ...clean,
          id: `CAM-${String(nextNumber).padStart(2, "0")}`,
          lastActivity: new Date().toISOString(),
          fps: 25,
          detectionsToday: 0,
        },
      ]);
    } else {
      setCameras((current) => current.map((c) => (c.id === editingId ? { ...c, ...clean } : c)));
    }
    setEditingId(null);
  };

  return (
    <SettingsSection title="Cameras" description="Add, edit, and review the cameras connected to the system.">
      <div className="flex justify-end">
        <Button variant="primary" icon={faPlus} onClick={openNew}>
          Add camera
        </Button>
      </div>

      <div className="rounded-lg border border-line bg-subtle p-4 text-sm">
        <p className="font-medium text-fg">Live camera source yahan set karo</p>
        <p className="mt-1 text-muted">
          Har camera ko Edit karke <strong className="text-fg">Video URL / HLS stream</strong> lagao — Live Camera page par wohi clip
          khud chalegi aur detection khud start hogi, wahan koi start button nahi hai. RTSP camera hai to pehle MediaMTX se
          HLS banao (guide neeche), phir HLS URL yahan lagao. Testing ke liye video file bhi yahin se set kar sakte ho.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-line bg-surface px-3.5 text-sm font-medium text-fg hover:bg-subtle">
            Test video file chuno
            <input
              type="file"
              accept="video/*"
              className="sr-only"
              aria-label="Test video file chuno"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void saveTestVideo(file).then(() =>
                  setTestVideoMsg(`Test video set ho gayi: ${file.name}. Ab Live Camera page kholo — khud chalegi.`),
                );
              }}
            />
          </label>
          <Button size="sm" onClick={() => void clearTestVideo().then(() => setTestVideoMsg("Test video hata di hai."))}>
            Test video hatao
          </Button>
          {testVideoMsg && <span className="text-xs text-muted" aria-live="polite">{testVideoMsg}</span>}
        </div>
        <details className="mt-3">
          <summary className="cursor-pointer font-medium text-fg">RTSP camera / VLC stream kaise lagayein (Roman Urdu guide)</summary>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted">
            <li>Browser RTSP direct nahi chala sakta — pehle RTSP ko HLS mein badalna parta hai.</li>
            <li>Apne PC par <strong className="text-fg">MediaMTX</strong> (free) chalao, <code>mediamtx.yml</code> mein: <code>paths: cam: source: rtsp://user:password@192.168.1.10:554/stream1</code></li>
            <li>VLC se stream karni hai to VLC → Media → Stream → destination RTSP, address <code>rtsp://localhost:8554/cam</code> (MediaMTX chal raha ho).</li>
            <li>Phir camera Edit karke Video URL mein <code>http://localhost:8888/cam/index.m3u8</code> lagao aur Live Camera page kholo.</li>
            <li>Chrome “local network access” popup dikhaye to <strong className="text-fg">Allow</strong> dabana hai.</li>
          </ol>
        </details>
      </div>

      <div className="overflow-x-auto rounded-lg border border-line">
        <table className="w-full min-w-[560px] text-left text-sm">
          <thead>
            <tr className="border-b border-line bg-subtle text-xs text-muted">
              {["Camera", "Location", "Resolution", "Status", ""].map((label, index) => (
                <th key={index} scope="col" className="px-4 py-3 font-medium">
                  {label || <span className="sr-only">Actions</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {cameras.map((camera) => (
              <tr key={camera.id}>
                <td className="px-4 py-3">
                  <span className="font-medium">{camera.name}</span> <span className="text-xs text-muted">{camera.id}</span>
                </td>
                <td className="px-4 py-3 text-muted">{camera.location}{camera.streamUrl ? <span className="block max-w-[220px] truncate text-xs">{camera.streamUrl}</span> : null}</td>
                <td className="px-4 py-3 text-muted">{camera.resolution}</td>
                <td className="px-4 py-3">
                  <StatusBadge status={camera.status} />
                </td>
                <td className="px-4 py-3 text-right">
                  <Button variant="ghost" size="sm" icon={faPen} aria-label={`Edit ${camera.name}`} onClick={() => openEdit(camera)}>
                    Edit
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal
        open={editingId !== null}
        onClose={() => setEditingId(null)}
        title={editingId === "new" ? "Add camera" : "Edit camera"}
        footer={
          <>
            <Button onClick={() => setEditingId(null)}>Cancel</Button>
            <Button variant="primary" onClick={save} disabled={!draft.name.trim() || !draft.location.trim()}>
              Save camera
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Input label="Camera name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <Input label="Location" value={draft.location} onChange={(e) => setDraft({ ...draft, location: e.target.value })} />
          <Select label="Resolution" value={draft.resolution} onChange={(e) => setDraft({ ...draft, resolution: e.target.value })} options={RESOLUTIONS} />
          <Input
            label="Video URL / HLS stream (RTSP bridge)"
            value={draft.streamUrl}
            onChange={(e) => setDraft({ ...draft, streamUrl: e.target.value })}
            placeholder="https://…/video.mp4 ya http://localhost:8888/cam/index.m3u8"
          />
          <Select label="Status" value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as CameraStatus })} options={STATUSES} />
        </div>
      </Modal>
    </SettingsSection>
  );
}
