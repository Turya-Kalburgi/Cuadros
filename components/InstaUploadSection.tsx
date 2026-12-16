"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  InstaColorGrade,
  InstaUploadJobMeta,
  InstaYtTimelineMeta,
  LibraryClip,
} from "@/lib/types";

const GRADES: Array<{ value: InstaColorGrade; label: string; hint: string }> = [
  { value: "natural", label: "No Color Grade", hint: "Pure original clip colors" },
  { value: "match-reel", label: "Auto Color Grade", hint: "Light natural polish matching reel tone" },
  { value: "cinematic-warm", label: "Cinematic Warm", hint: "Subtle warm tone" },
  { value: "crisp-editorial", label: "Crisp Editorial", hint: "Clean contrast & detail" },
  { value: "moody-film", label: "Moody Film", hint: "Soft cool filmic tone" },
  { value: "vibrant-clean", label: "Vibrant Clean", hint: "Light color & clarity boost" },
];

const STAGES = [
  { key: "downloading", label: "Fetching reel" },
  { key: "detecting-song", label: "Detecting song & title" },
  { key: "matching", label: "Matching your clips" },
  { key: "rendering", label: "Color grading & rendering" },
] as const;

const STAGE_ORDER: Record<string, number> = {
  downloading: 0,
  "detecting-song": 1,
  matching: 2,
  rendering: 3,
  ready: 4,
  error: -1,
};

function fmtDur(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
}

function fmtClockInput(sec: number): string {
  const clamped = Math.max(0, sec);
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  const sStr = Number.isInteger(Math.round(s * 10) / 10)
    ? String(Math.round(s)).padStart(2, "0")
    : (Math.round(s * 10) / 10).toFixed(1).padStart(4, "0");
  return `${m}:${sStr}`;
}

function parseClockInput(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(?:\.\d+)?$/.test(s)) return parseFloat(s);
  const parts = s.split(":").map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

export default function InstaUploadSection() {
  const [clips, setClips] = useState<LibraryClip[]>([]);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [selectedOrder, setSelectedOrder] = useState<string[]>([]);
  const [useSelectedSequence, setUseSelectedSequence] = useState(false);
  const [fixedClipDuration, setFixedClipDuration] = useState<number | null>(null);
  const [titleTiming, setTitleTiming] = useState<"till-end" | "sync-captions">("till-end");
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stagedVideoRefs = useRef<Record<string, HTMLVideoElement | null>>({});
  const stagedStopAtRef = useRef<Record<string, number | null>>({});
  const stagedPreviewingRef = useRef(false);
  const [stagedFiles, setStagedFiles] = useState<
    Array<{
      id: string;
      file: File;
      previewUrl: string;
      selected: boolean;
      start: number;
      startText: string;
      duration: number | null; // null = Full clip
      fullDuration: number;
      extraSlices: Array<{ id: string; start: number; duration: number }>;
    }>
  >([]);

  const [reelUrl, setReelUrl] = useState("");
  const [youtubeLinksText, setYoutubeLinksText] = useState("");
  const [titleMode, setTitleMode] = useState<"as-in-reel" | "custom">("as-in-reel");
  const [titleOverride, setTitleOverride] = useState("");
  const [useMatchFootage, setUseMatchFootage] = useState(true);
  const [useExactReelSong, setUseExactReelSong] = useState(true);
  const [colorGrade, setColorGrade] = useState<InstaColorGrade>("match-reel");
  const [extractingId, setExtractingId] = useState<string | null>(null);
  const [analyzingLibrary, setAnalyzingLibrary] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<InstaUploadJobMeta | null>(null);
  const [history, setHistory] = useState<InstaUploadJobMeta[]>([]);

  // YouTube timeline picker state
  const [timelines, setTimelines] = useState<Record<string, InstaYtTimelineMeta>>({});
  const [activeYtIdx, setActiveYtIdx] = useState(0);
  const ytVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewStopAtRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);
  const [playerTime, setPlayerTime] = useState(0);
  const [draftStart, setDraftStart] = useState(0);
  const [draftDuration, setDraftDuration] = useState(4);
  const [startInput, setStartInput] = useState("0:00");
  const [endInput, setEndInput] = useState("0:04");
  const [queuedByUrl, setQueuedByUrl] = useState<
    Record<string, Array<{ id: string; start: number; end: number }>>
  >({});
  const [savingClips, setSavingClips] = useState(false);
  const [ytStatusNote, setYtStatusNote] = useState<string | null>(null);
  const [bunnyStatus, setBunnyStatus] = useState<{ configured: boolean; zone: string | null } | null>(null);
  const [syncingBunny, setSyncingBunny] = useState(false);
  const [bunnyNote, setBunnyNote] = useState<string | null>(null);
  const [batchJobIds, setBatchJobIds] = useState<string[]>([]);
  const [avoidRepeatAcrossBatch, setAvoidRepeatAcrossBatch] = useState(true);
  const [editingClip, setEditingClip] = useState<LibraryClip | null>(null);
  const [editStart, setEditStart] = useState(0);
  const [editDuration, setEditDuration] = useState(3);
  const [editVideoTime, setEditVideoTime] = useState(0);
  const [savingTrim, setSavingTrim] = useState(false);
  const [openClipMenuId, setOpenClipMenuId] = useState<string | null>(null);
  const [retitlingJobId, setRetitlingJobId] = useState<string | null>(null);
  const [retitleInput, setRetitleInput] = useState("");
  const [retitleDuration, setRetitleDuration] = useState<"full" | number>("full");
  const [savingRetitle, setSavingRetitle] = useState(false);
  const [editingShotsJobId, setEditingShotsJobId] = useState<string | null>(null);
  const [swappingShotKey, setSwappingShotKey] = useState<string | null>(null);
  const [editingAudioJobId, setEditingAudioJobId] = useState<string | null>(null);
  const [audioQueryInput, setAudioQueryInput] = useState("");
  const [audioStartInput, setAudioStartInput] = useState("0");
  const [savingAudio, setSavingAudio] = useState(false);
  const [visualPickerTarget, setVisualPickerTarget] = useState<{
    jobId: string;
    shotIndex: number;
  } | null>(null);
  const [visualPickerSearch, setVisualPickerSearch] = useState("");
  const [pickerDuration, setPickerDuration] = useState(2);
  const [pickerClipIn, setPickerClipIn] = useState(0);
  const [pickerDimension, setPickerDimension] = useState<"fit" | "fill" | "square" | "4x5">("fit");
  const [pickerClipId, setPickerClipId] = useState("");
  const [pickerVideoTime, setPickerVideoTime] = useState(0);
  const [draggingShotIndex, setDraggingShotIndex] = useState<number | null>(null);
  const pickerVideoRef = useRef<HTMLVideoElement | null>(null);
  const pickerStopAtRef = useRef<number | null>(null);
  const editVideoRef = useRef<HTMLVideoElement | null>(null);
  const draftHydratedRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let tabBatchIds: string[] = [];
    let tabJobId: string | null = null;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      try {
        const raw = localStorage.getItem("cuadros:insta-upload:draft:v1");
        if (raw) {
          const d = JSON.parse(raw) as Partial<{
            titleMode: "as-in-reel" | "custom";
            titleOverride: string;
            useMatchFootage: boolean;
            useExactReelSong: boolean;
            colorGrade: InstaColorGrade;
          }>;
          if (d.titleMode === "custom" || d.titleMode === "as-in-reel") setTitleMode(d.titleMode);
          if (typeof d.titleOverride === "string") setTitleOverride(d.titleOverride);
          if (typeof d.useMatchFootage === "boolean") setUseMatchFootage(d.useMatchFootage);
          if (typeof d.useExactReelSong === "boolean") setUseExactReelSong(d.useExactReelSong);
          if (d.colorGrade) setColorGrade(d.colorGrade);
        }
        const tabRaw = sessionStorage.getItem("cuadros:insta-upload:tab:v1");
        if (tabRaw) {
          const t = JSON.parse(tabRaw) as Partial<{
            reelUrl: string;
            selectedIds: string[];
            batchJobIds: string[];
            activeJobId: string | null;
          }>;
          if (typeof t.reelUrl === "string") setReelUrl(t.reelUrl);
          if (Array.isArray(t.selectedIds)) setSelectedIds(new Set(t.selectedIds));
          if (Array.isArray(t.batchJobIds)) {
            tabBatchIds = t.batchJobIds;
            setBatchJobIds(t.batchJobIds);
          }
          if (typeof t.activeJobId === "string") tabJobId = t.activeJobId;
        }
      } catch {
        /* ignore corrupt draft */
      }
      draftHydratedRef.current = true;
    });
    fetch("/api/insta/library", { cache: "no-store" })
      .then((r) => r.json())
      .then((data: { clips?: LibraryClip[] }) => {
        if (!cancelled) setClips(data.clips ?? []);
      })
      .catch(() => undefined);
    fetch("/api/insta/jobs", { cache: "no-store" })
      .then((r) => r.json())
      .then((data: { jobs?: InstaUploadJobMeta[] }) => {
        if (cancelled) return;
        const jobs = data.jobs ?? [];
        setHistory(jobs);
        const running = jobs.filter((j) => j.status !== "ready" && j.status !== "error");
        if (tabBatchIds.length === 0 && running.length > 1) {
          setBatchJobIds(running.map((j) => j.id));
        } else if (tabJobId) {
          const found = jobs.find((j) => j.id === tabJobId);
          if (found) setJob(found);
        } else if (tabBatchIds.length === 0 && running.length === 1) {
          setJob(running[0]);
        }
      })
      .catch(() => undefined);
    fetch("/api/bunny/status")
      .then((r) => r.json())
      .then((data: { configured?: boolean; zone?: string | null }) => {
        if (!cancelled) {
          setBunnyStatus({ configured: Boolean(data.configured), zone: data.zone ?? null });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const res = await fetch("/api/insta/jobs", { cache: "no-store" });
      const data = (await res.json()) as { jobs?: InstaUploadJobMeta[] };
      setHistory(data.jobs ?? []);
    } catch {
      /* ignore */
    }
  }, []);

  const activeJob = job && job.status !== "ready" && job.status !== "error" ? job : null;

  const reelUrls = Array.from(
    new Set(
      reelUrl
        .trim()
        .split(/[\s,]+/)
        .map((t) => t.trim())
        .filter((t) => /^https?:\/\/\S+$/i.test(t)),
    ),
  );

  const youtubeUrls = Array.from(
    new Set(
      youtubeLinksText
        .trim()
        .split(/[\s,]+/)
        .filter((t) => /^https?:\/\/\S+$/i.test(t)),
    ),
  ).slice(0, 8);

  const activeYtUrl = youtubeUrls[activeYtIdx] ?? null;
  const activeTimeline = activeYtUrl ? timelines[activeYtUrl] ?? null : null;
  const queuedClips = activeYtUrl ? queuedByUrl[activeYtUrl] ?? [] : [];

  useEffect(() => {
    if (!draftHydratedRef.current) return;
    try {
      localStorage.setItem(
        "cuadros:insta-upload:draft:v1",
        JSON.stringify({
          titleMode,
          titleOverride,
          useMatchFootage,
          useExactReelSong,
          colorGrade,
        }),
      );
      sessionStorage.setItem(
        "cuadros:insta-upload:tab:v1",
        JSON.stringify({
          reelUrl,
          selectedIds: Array.from(selectedIds),
          batchJobIds,
          activeJobId: job?.id ?? null,
        }),
      );
    } catch {
      /* ignore quota errors */
    }
  }, [
    titleMode,
    titleOverride,
    useMatchFootage,
    useExactReelSong,
    colorGrade,
    reelUrl,
    selectedIds,
    batchJobIds,
    job?.id,
  ]);
  const pollingTimeline =
    activeTimeline && activeTimeline.status !== "ready" && activeTimeline.status !== "error"
      ? activeTimeline
      : null;

  useEffect(() => {
    if (!pollingTimeline || !activeYtUrl) return;
    const tid = pollingTimeline.id;
    const urlKey = activeYtUrl;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/insta/youtube/timeline/${tid}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { timeline?: InstaYtTimelineMeta };
        if (data.timeline) {
          setTimelines((prev) => ({ ...prev, [urlKey]: data.timeline! }));
        }
      } catch {
        /* keep polling */
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [pollingTimeline, activeYtUrl]);

  const loadTimelineFor = async (idx: number) => {
    const url = youtubeUrls[idx];
    if (!url) return;
    setActiveYtIdx(idx);
    setDraftStart(0);
    setPlayerTime(0);
    setYtStatusNote(null);
    if (timelines[url] && timelines[url].status !== "error") return;
    setError(null);
    try {
      const res = await fetch("/api/insta/youtube/timeline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = (await res.json()) as { timeline?: InstaYtTimelineMeta; error?: string };
      if (!res.ok || !data.timeline) {
        throw new Error(data.error ?? "Failed to start YouTube timeline.");
      }
      setTimelines((prev) => ({ ...prev, [url]: data.timeline! }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load timeline.");
    }
  };

  const applyRange = (startSec: number, durSec: number, seek = true) => {
    const maxDur = activeTimeline?.durationSeconds ?? 99999;
    const s = Math.max(0, Math.min(Math.round(startSec * 10) / 10, Math.max(0, maxDur - 0.5)));
    const d = Math.max(0.5, Math.min(60, Math.round(durSec * 10) / 10, maxDur - s));
    setDraftStart(s);
    setDraftDuration(d);
    setStartInput(fmtClockInput(s));
    setEndInput(fmtClockInput(s + d));
    if (seek) {
      setPlayerTime(s);
      if (ytVideoRef.current) {
        isScrubbingRef.current = true;
        ytVideoRef.current.currentTime = s;
      }
    }
  };

  const seekTimelineTo = (sec: number) => {
    previewStopAtRef.current = null;
    applyRange(sec, draftDuration, true);
  };

  const previewDraftClip = () => {
    const v = ytVideoRef.current;
    if (!v || !activeTimeline) return;
    const endAt = Math.min(activeTimeline.durationSeconds, draftStart + draftDuration);
    previewStopAtRef.current = endAt;
    v.currentTime = draftStart;
    void v.play().catch(() => undefined);
  };

  const commitStartInput = () => {
    const parsed = parseClockInput(startInput);
    if (parsed !== null) applyRange(parsed, draftDuration, true);
    else setStartInput(fmtClockInput(draftStart));
  };

  const commitEndInput = () => {
    const parsed = parseClockInput(endInput);
    if (parsed !== null && parsed > draftStart + 0.4) {
      applyRange(draftStart, parsed - draftStart, true);
    } else {
      setEndInput(fmtClockInput(draftStart + draftDuration));
    }
  };

  const syncLibraryToBunny = async () => {
    setSyncingBunny(true);
    setBunnyNote(null);
    setError(null);
    try {
      const res = await fetch("/api/insta/library/bunny-sync", { method: "POST" });
      const data = (await res.json()) as {
        uploaded?: number;
        skipped?: number;
        failed?: number;
        clips?: LibraryClip[];
        zone?: string | null;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || "Bunny sync failed.");
      if (data.clips) setClips(data.clips);
      setBunnyNote(
        `Synced to Bunny (${data.zone ?? "storage"}): ${data.uploaded ?? 0} uploaded & freed locally, ${data.skipped ?? 0} already in Bunny${data.failed ? `, ${data.failed} failed` : ""}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sync clips to Bunny.");
    } finally {
      setSyncingBunny(false);
    }
  };

  const addQueuedClip = () => {
    if (!activeTimeline || activeTimeline.status !== "ready" || !activeYtUrl) return;
    const start = Math.max(0, Math.min(draftStart, Math.max(0, activeTimeline.durationSeconds - 1)));
    const end = Math.min(activeTimeline.durationSeconds, start + Math.max(1, draftDuration));
    if (end <= start) return;
    setQueuedByUrl((prev) => ({
      ...prev,
      [activeYtUrl]: [
        ...(prev[activeYtUrl] ?? []),
        { id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, start, end },
      ],
    }));
  };

  const saveSelectedTimelineClips = async () => {
    if (!activeTimeline || activeTimeline.status !== "ready" || !activeYtUrl || queuedClips.length === 0) return;
    setError(null);
    setSavingClips(true);
    setYtStatusNote(null);
    try {
      const selections = queuedClips.map((q) => ({ start: q.start, end: q.end }));
      const res = await fetch("/api/insta/youtube/save-clips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timelineId: activeTimeline.id, selections }),
      });
      const data = (await res.json()) as { clips?: LibraryClip[]; error?: string };
      if (!res.ok || !data.clips) {
        throw new Error(data.error ?? "Could not save selected clips.");
      }
      setClips((prev) => [...data.clips!, ...prev]);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const c of data.clips!) next.add(c.id);
        return next;
      });
      setQueuedByUrl((prev) => ({ ...prev, [activeYtUrl]: [] }));
      setYtStatusNote(
        `Saved ${data.clips.length} clip${data.clips.length === 1 ? "" : "s"} to your Insta Upload Library!`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save selected clips.");
    } finally {
      setSavingClips(false);
    }
  };

  const usableClips = useMemo(() => {
    if (selectedIds.size === 0) return clips;
    const byId = new Map(clips.map((c) => [c.id, c]));
    const ordered = selectedOrder
      .filter((id) => selectedIds.has(id))
      .map((id) => byId.get(id))
      .filter((c): c is LibraryClip => Boolean(c));
    const seen = new Set(ordered.map((c) => c.id));
    for (const c of clips) {
      if (selectedIds.has(c.id) && !seen.has(c.id)) ordered.push(c);
    }
    return ordered;
  }, [clips, selectedIds, selectedOrder]);

  const hasSources = usableClips.length > 0 || youtubeUrls.length > 0;

  const launchSingleReelJob = useCallback(
    async (targetReelUrl: string): Promise<InstaUploadJobMeta> => {
      const resolvedAudioMode =
        useMatchFootage && useExactReelSong
          ? "both"
          : useMatchFootage
            ? "match-footage"
            : "exact-reel-audio";

      const res = await fetch("/api/insta/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reelUrl: targetReelUrl,
          clipIds: usableClips.map((c) => c.id),
          youtubeUrls: usableClips.length > 0 ? [] : youtubeUrls,
          colorGrade,
          audioMode: resolvedAudioMode,
          titleMode,
          titleOverride: titleMode === "custom" ? titleOverride.trim() || undefined : undefined,
          useSelectedSequence: selectedIds.size > 0 && useSelectedSequence,
          fixedClipDuration: fixedClipDuration ?? undefined,
          titleTiming,
        }),
      });
      const data = (await res.json()) as { job?: InstaUploadJobMeta; error?: string };
      if (!res.ok || !data.job) {
        throw new Error(data.error ?? "Could not start Insta Upload job.");
      }
      return data.job;
    },
    [
      useMatchFootage,
      useExactReelSong,
      usableClips,
      youtubeUrls,
      colorGrade,
      titleMode,
      titleOverride,
      selectedIds.size,
      useSelectedSequence,
      fixedClipDuration,
      titleTiming,
    ],
  );

  const batchJobs = batchJobIds
    .map((id) => history.find((h) => h.id === id))
    .filter((j): j is InstaUploadJobMeta => Boolean(j));
  const activeBatchRunning = batchJobs.some((j) => j.status !== "ready" && j.status !== "error");

  useEffect(() => {
    if (!activeBatchRunning) return;
    const timer = setInterval(() => {
      void loadHistory();
    }, 2000);
    return () => clearInterval(timer);
  }, [activeBatchRunning, loadHistory]);

  useEffect(() => {
    if (!openClipMenuId) return;
    const close = () => setOpenClipMenuId(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [openClipMenuId]);

  useEffect(() => {
    if (!activeJob) return;
    const id = activeJob.id;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/insta/jobs/${id}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { job?: InstaUploadJobMeta };
        if (data.job) {
          setJob(data.job);
          if (data.job.status === "ready" || data.job.status === "error") {
            void loadHistory();
          }
        }
      } catch {
        /* keep polling */
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [activeJob, loadHistory]);

  const stageVideoFiles = (files: FileList | File[] | null) => {
    if (!files) return;
    const allowed = /\.(mp4|mov|m4v|webm|mkv)$/i;
    const incoming = Array.from(files).filter((f) => allowed.test(f.name) || f.type.startsWith("video/"));
    if (incoming.length === 0) return;
    setStagedFiles((prev) => [
      ...prev,
      ...incoming.map((file) => ({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        previewUrl: URL.createObjectURL(file),
        selected: true,
        start: 0,
        startText: "0:00",
        duration: null,
        fullDuration: 0,
        extraSlices: [],
      })),
    ]);
  };

  const readDroppedVideos = async (dataTransfer: DataTransfer): Promise<File[]> => {
    const out: File[] = [];
    const allowed = /\.(mp4|mov|m4v|webm|mkv)$/i;
    const walkEntry = async (entry: FileSystemEntry): Promise<void> => {
      if (entry.isFile) {
        await new Promise<void>((resolve) => {
          (entry as FileSystemFileEntry).file(
            (f) => {
              if (allowed.test(f.name) || f.type.startsWith("video/")) out.push(f);
              resolve();
            },
            () => resolve(),
          );
        });
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        await new Promise<void>((resolve) => {
          const readBatch = () => {
            reader.readEntries(
              async (entries) => {
                if (entries.length === 0) {
                  resolve();
                  return;
                }
                for (const sub of entries) await walkEntry(sub);
                readBatch();
              },
              () => resolve(),
            );
          };
          readBatch();
        });
      }
    };

    const items = Array.from(dataTransfer.items ?? []);
    const entries = items
      .map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
      .filter((e): e is FileSystemEntry => Boolean(e));

    if (entries.length > 0) {
      for (const e of entries) await walkEntry(e);
      return out;
    }
    return Array.from(dataTransfer.files).filter((f) => allowed.test(f.name) || f.type.startsWith("video/"));
  };

  const uploadOneStagedSlice = (
    file: File,
    start: number,
    duration: number | null,
    onProgress: (ratio: number) => void,
  ): Promise<LibraryClip> =>
    new Promise<LibraryClip>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/insta/library");
      xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (duration !== null && duration > 0.4) {
        xhr.setRequestHeader("x-clip-start", String(start));
        xhr.setRequestHeader("x-clip-end", String(start + duration));
      }
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && e.total > 0) {
          onProgress(e.loaded / e.total);
        }
      };
      xhr.onload = () => {
        try {
          const body = JSON.parse(xhr.responseText) as { clip?: LibraryClip; error?: string };
          if (xhr.status >= 200 && xhr.status < 300 && body.clip) resolve(body.clip);
          else reject(new Error(body.error ?? `Upload failed (${xhr.status})`));
        } catch {
          reject(new Error(`Upload failed (${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error("Network error during upload."));
      xhr.send(file);
    });

  const getSlicesForItem = (item: (typeof stagedFiles)[number]) =>
    (item.extraSlices?.length ?? 0) > 0
      ? (item.extraSlices ?? []).map((s) => ({ start: s.start, duration: s.duration as number | null }))
      : [{ start: item.start, duration: item.duration }];

  const addSliceToStagedItem = (stagedId: string) => {
    setStagedFiles((prev) =>
      prev.map((s) => {
        if (s.id !== stagedId) return s;
        const dur =
          s.duration !== null && s.duration >= 0.5
            ? s.duration
            : Math.min(3, Math.max(1, s.fullDuration || 3));
        const clampedStart = Math.max(
          0,
          Math.min(s.start, Math.max(0, (s.fullDuration || s.start + dur) - 0.5)),
        );
        return {
          ...s,
          duration: dur,
          extraSlices: [
            ...(s.extraSlices ?? []),
            {
              id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              start: clampedStart,
              duration: dur,
            },
          ],
        };
      }),
    );
  };

  const removeSliceFromStagedItem = (stagedId: string, sliceId: string) => {
    setStagedFiles((prev) =>
      prev.map((s) =>
        s.id === stagedId
          ? { ...s, extraSlices: (s.extraSlices ?? []).filter((sl) => sl.id !== sliceId) }
          : s,
      ),
    );
  };

  const uploadSingleStagedClip = async (stagedId: string) => {
    const item = stagedFiles.find((s) => s.id === stagedId);
    if (!item) return;
    const slices = getSlicesForItem(item);
    setError(null);
    setUploading(true);
    setUploadPct(0);
    try {
      for (let i = 0; i < slices.length; i++) {
        const sl = slices[i];
        setUploadNote(
          slices.length > 1
            ? `Uploading slice ${i + 1}/${slices.length}: ${item.file.name}`
            : `Uploading ${item.file.name}…`,
        );
        const uploaded = await uploadOneStagedSlice(item.file, sl.start, sl.duration, (ratio) => {
          setUploadPct(Math.round(((i + ratio) / slices.length) * 100));
        });
        setClips((prev) => [uploaded, ...prev]);
        setSelectedIds((prev) => new Set(prev).add(uploaded.id));
      }
      URL.revokeObjectURL(item.previewUrl);
      setStagedFiles((prev) => prev.filter((s) => s.id !== stagedId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
      setUploadPct(0);
      setUploadNote(null);
    }
  };

  const removeStagedClip = (stagedId: string) => {
    const target = stagedFiles.find((s) => s.id === stagedId);
    if (target) URL.revokeObjectURL(target.previewUrl);
    setStagedFiles((prev) => prev.filter((s) => s.id !== stagedId));
  };

  const uploadStagedClips = async () => {
    const chosen = stagedFiles.filter((s) => s.selected);
    if (chosen.length === 0) return;
    const totalSlices = chosen.reduce((acc, it) => acc + getSlicesForItem(it).length, 0);
    setError(null);
    setUploading(true);
    setUploadPct(0);
    let doneCount = 0;
    try {
      for (const item of chosen) {
        const slices = getSlicesForItem(item);
        for (let sIdx = 0; sIdx < slices.length; sIdx++) {
          const sl = slices[sIdx];
          setUploadNote(
            `Uploading ${doneCount + 1}/${totalSlices}: ${item.file.name}${slices.length > 1 ? ` (slice ${sIdx + 1}/${slices.length})` : ""}`,
          );
          const uploaded = await uploadOneStagedSlice(item.file, sl.start, sl.duration, (ratio) => {
            setUploadPct(Math.round(((doneCount + ratio) / Math.max(1, totalSlices)) * 100));
          });
          doneCount += 1;
          setClips((prev) => [uploaded, ...prev]);
          setSelectedIds((prev) => new Set(prev).add(uploaded.id));
        }
        URL.revokeObjectURL(item.previewUrl);
        setStagedFiles((prev) => prev.filter((s) => s.id !== item.id));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
      setUploadPct(0);
      setUploadNote(null);
    }
  };

  const deleteClip = async (clipId: string) => {
    setError(null);
    const prevClips = clips;
    setClips((prev) => prev.filter((c) => c.id !== clipId));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(clipId);
      return next;
    });
    if (editingClip?.id === clipId) {
      setEditingClip(null);
    }
    try {
      const res = await fetch(`/api/insta/library/${clipId}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? `Could not delete clip (${res.status}).`);
      }
    } catch (err) {
      setClips(prevClips);
      setError(err instanceof Error ? err.message : "Could not delete clip.");
    }
  };

  const deleteSelectedClips = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setError(null);
    const prevClips = clips;
    setClips((prev) => prev.filter((c) => !selectedIds.has(c.id)));
    setSelectedIds(new Set());
    if (editingClip && ids.includes(editingClip.id)) {
      setEditingClip(null);
    }
    try {
      await Promise.all(
        ids.map(async (id) => {
          const res = await fetch(`/api/insta/library/${id}`, { method: "DELETE" });
          if (!res.ok) throw new Error(`Failed to delete clip (${res.status}).`);
        }),
      );
    } catch (err) {
      setClips(prevClips);
      setError(err instanceof Error ? err.message : "Could not delete selected clips.");
    }
  };

  const openClipEditor = (clip: LibraryClip) => {
    setEditingClip(clip);
    setEditStart(0);
    setEditVideoTime(0);
    setEditDuration(Math.min(3, Math.max(1, Number(clip.durationSeconds.toFixed(1)))));
  };

  const saveEditedClip = async (replaceOriginal: boolean) => {
    if (!editingClip) return;
    setError(null);
    setSavingTrim(true);
    try {
      const end = Math.min(editingClip.durationSeconds, editStart + Math.max(0.5, editDuration));
      const res = await fetch(`/api/insta/library/${editingClip.id}/trim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ start: editStart, end, replaceOriginal }),
      });
      const data = (await res.json()) as {
        clip?: LibraryClip;
        replacedOriginal?: boolean;
        error?: string;
      };
      if (!res.ok || !data.clip) {
        throw new Error(data.error ?? "Could not trim clip.");
      }
      const savedClip = data.clip;
      setClips((prev) => {
        const filtered = data.replacedOriginal
          ? prev.filter((c) => c.id !== editingClip.id)
          : prev;
        return [savedClip, ...filtered];
      });
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (data.replacedOriginal) next.delete(editingClip.id);
        next.add(savedClip.id);
        return next;
      });
      setEditingClip(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save trimmed clip.");
    } finally {
      setSavingTrim(false);
    }
  };

  const submitRetitle = async (jobId: string) => {
    const clean = retitleInput.trim();
    if (!clean) return;
    setError(null);
    setSavingRetitle(true);
    try {
      const res = await fetch(`/api/insta/jobs/${jobId}/retitle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newTitle: clean, titleDuration: retitleDuration }),
      });
      const data = (await res.json()) as { job?: InstaUploadJobMeta; error?: string };
      if (!res.ok || !data.job) {
        throw new Error(data.error ?? "Could not update title.");
      }
      setHistory((prev) => prev.map((h) => (h.id === jobId ? data.job! : h)));
      setJob((prev) => (prev?.id === jobId ? data.job! : prev));
      setRetitlingJobId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update title.");
    } finally {
      setSavingRetitle(false);
    }
  };

  const openVisualPicker = (jobId: string, shot: InstaUploadJobMeta["shots"][number]) => {
    setVisualPickerTarget({ jobId, shotIndex: shot.index });
    setVisualPickerSearch("");
    setPickerDuration(shot.durationSeconds);
    setPickerClipIn(shot.clipIn);
    setPickerDimension(shot.dimension ?? "fit");
    setPickerClipId(shot.clipId ?? "");
  };

  const swapJobShot = async (
    jobId: string,
    shotIndex: number,
    clipId: string,
    clipIn?: number,
    dimension?: "fit" | "fill" | "square" | "4x5",
    durationSeconds?: number,
  ) => {
    if (!clipId) return;
    const key = `${jobId}:${shotIndex}`;
    setError(null);
    setSwappingShotKey(key);
    try {
      const res = await fetch(`/api/insta/jobs/${jobId}/edit-shot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shotIndex, clipId, clipIn, durationSeconds, dimension }),
      });
      const data = (await res.json()) as { job?: InstaUploadJobMeta; error?: string };
      if (!res.ok || !data.job) {
        throw new Error(data.error ?? "Could not swap shot clip.");
      }
      setHistory((prev) => prev.map((h) => (h.id === jobId ? data.job! : h)));
      setJob((prev) => (prev?.id === jobId ? data.job! : prev));
      setVisualPickerTarget(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not swap shot clip.");
    } finally {
      setSwappingShotKey(null);
    }
  };

  const reorderJobShots = async (
    jobId: string,
    action: "remove" | "move" | "shuffle" | "reorder",
    shotIndex?: number,
    direction?: -1 | 1,
    toIndex?: number,
  ) => {
    const key = `${jobId}:${action}:${shotIndex ?? "all"}`;
    setError(null);
    setSwappingShotKey(key);
    try {
      const res = await fetch(`/api/insta/jobs/${jobId}/reorder-shots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, shotIndex, direction, toIndex }),
      });
      const data = (await res.json()) as { job?: InstaUploadJobMeta; error?: string };
      if (!res.ok || !data.job) {
        throw new Error(data.error ?? "Could not update reel shots.");
      }
      setHistory((prev) => prev.map((h) => (h.id === jobId ? data.job! : h)));
      setJob((prev) => (prev?.id === jobId ? data.job! : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update reel shots.");
    } finally {
      setSwappingShotKey(null);
    }
  };

  const submitEditAudio = async (jobId: string, useOriginalReelAudio = false) => {
    const raw = audioQueryInput.trim();
    if (!useOriginalReelAudio && !raw) return;
    setError(null);
    setSavingAudio(true);
    try {
      const isUrl = /^https?:\/\//i.test(raw);
      const startSeconds = Math.max(0, Number(audioStartInput) || 0);
      const res = await fetch(`/api/insta/jobs/${jobId}/edit-audio`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          useOriginalReelAudio
            ? { useOriginalReelAudio: true }
            : isUrl
              ? { youtubeUrl: raw, startSeconds }
              : { songQuery: raw, startSeconds },
        ),
      });
      const data = (await res.json()) as { job?: InstaUploadJobMeta; error?: string };
      if (!res.ok || !data.job) {
        throw new Error(data.error ?? "Could not update reel song.");
      }
      setHistory((prev) => prev.map((h) => (h.id === jobId ? data.job! : h)));
      setJob((prev) => (prev?.id === jobId ? data.job! : prev));
      setEditingAudioJobId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update reel song.");
    } finally {
      setSavingAudio(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setSelectedOrder((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const startJob = async () => {
    setError(null);
    if (reelUrls.length === 0) {
      setError("Paste at least one Instagram inspiration reel link first.");
      return;
    }
    if (!hasSources) {
      setError("Add clips to your Insta Upload Library or paste YouTube video links first.");
      return;
    }

    setSubmitting(true);
    try {
      if (reelUrls.length > 1) {
        const resolvedAudioMode =
          useMatchFootage && useExactReelSong
            ? "both"
            : useMatchFootage
              ? "match-footage"
              : "exact-reel-audio";
        const res = await fetch("/api/insta/jobs/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reelUrls,
            clipIds: usableClips.map((c) => c.id),
            youtubeUrls: usableClips.length > 0 ? [] : youtubeUrls,
            colorGrade,
            audioMode: resolvedAudioMode,
            titleMode,
            titleOverride: titleMode === "custom" ? titleOverride.trim() || undefined : undefined,
            avoidRepeatAcrossBatch,
          }),
        });
        const data = (await res.json()) as { jobs?: InstaUploadJobMeta[]; error?: string };
        if (!res.ok || !data.jobs?.length) {
          throw new Error(data.error ?? "Could not start batch Insta Upload jobs.");
        }
        setJob(null);
        setHistory((prev) => [...data.jobs!, ...prev.filter((p) => !data.jobs!.some((j) => j.id === p.id))]);
        setBatchJobIds(data.jobs.map((j) => j.id));
      } else {
        setBatchJobIds([]);
        const firstJob = await launchSingleReelJob(reelUrls[0]);
        setJob(firstJob);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start Insta Upload job.");
    } finally {
      setSubmitting(false);
    }
  };

  const extractGoodClips = async (opts: { clipId?: string; timelineId?: string }) => {
    const key = opts.clipId ?? opts.timelineId ?? "extract";
    setError(null);
    setExtractingId(key);
    setYtStatusNote(null);
    try {
      const res = await fetch("/api/insta/library/extract", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...opts, maxClips: 10, clipDuration: 4 }),
      });
      const data = (await res.json()) as { clips?: LibraryClip[]; error?: string };
      if (!res.ok || !data.clips) {
        throw new Error(data.error ?? "Could not extract good clips.");
      }
      setClips((prev) => [...data.clips!, ...prev]);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const c of data.clips!) next.add(c.id);
        return next;
      });
      setYtStatusNote(
        `Extracted ${data.clips.length} clean highlight clip${data.clips.length === 1 ? "" : "s"} into your Insta Library!`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not extract good clips.");
    } finally {
      setExtractingId(null);
    }
  };

  const analyzeLibraryClips = async () => {
    setError(null);
    setAnalyzingLibrary(true);
    try {
      const res = await fetch("/api/insta/library/analyze", { method: "POST" });
      const data = (await res.json()) as { clips?: LibraryClip[]; error?: string };
      if (!res.ok || !data.clips) {
        throw new Error(data.error ?? "Could not analyze clips.");
      }
      setClips(data.clips);
      const topIds = data.clips.filter((c) => (c.qualityScore ?? 0) >= 70).map((c) => c.id);
      if (topIds.length > 0) setSelectedIds(new Set(topIds));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not analyze clips.");
    } finally {
      setAnalyzingLibrary(false);
    }
  };

  const selectTopClips = () => {
    const topIds = clips.filter((c) => (c.qualityScore ?? 0) >= 75).map((c) => c.id);
    setSelectedIds(new Set(topIds));
  };

  const deleteJob = async (id: string) => {
    await fetch(`/api/insta/jobs/${id}`, { method: "DELETE" });
    setHistory((prev) => prev.filter((j) => j.id !== id));
    if (job?.id === id) setJob(null);
  };

  const refreshSection = async () => {
    try {
      sessionStorage.removeItem("cuadros:insta-upload:tab:v1");
    } catch {
      /* ignore */
    }
    setReelUrl("");
    setYoutubeLinksText("");
    setTitleOverride("");
    setBatchJobIds([]);
    setJob(null);
    setError(null);
    setSelectedIds(new Set());
    try {
      const [libRes, jobsRes] = await Promise.all([
        fetch("/api/insta/library", { cache: "no-store" }),
        fetch("/api/insta/jobs", { cache: "no-store" }),
      ]);
      const libData = (await libRes.json()) as { clips?: LibraryClip[] };
      const jobsData = (await jobsRes.json()) as { jobs?: InstaUploadJobMeta[] };
      if (libData.clips) setClips(libData.clips);
      if (jobsData.jobs) setHistory(jobsData.jobs);
    } catch {
      /* ignore */
    }
  };

  const activeStage = job ? STAGE_ORDER[job.status] ?? -1 : -1;

  return (
    <div className="space-y-6">
      {/* Header + Inspiration Reel Input */}
      <section className="rounded-2xl border border-[#292929] bg-[#191919] p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold text-[#F5F5F0] flex items-center gap-2">
              <span>📸 Insta Upload</span>
              <span className="rounded-full bg-[#FFC800]/15 px-2.5 py-0.5 text-[10px] font-mono text-[#FFC800]">
                EXACT REEL CLONER
              </span>
            </h2>
            <p className="text-xs text-[#929292] mt-1 max-w-2xl">
              Paste an inspiration reel link, keep your clips in this section&apos;s dedicated library, and cuadros will detect the song &amp; exact part, match your best clips, color grade them, and render an exact reel with the exact title.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void refreshSection()}
            title="Clear links & refresh library and reels"
            className="rounded-xl border border-[#292929] bg-[#101010] px-3 py-1.5 text-xs text-[#929292] hover:border-[#FFC800]/60 hover:text-[#F5F5F0]"
          >
            ↻ Refresh
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-7 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-medium text-[#929292]">
                Inspiration Reel Link(s) — paste 1 or multiple (one per line)
              </label>
              {reelUrls.length > 1 && (
                <span className="rounded-full border border-[#FFC800]/50 bg-[#FFC800]/10 px-2 py-0.5 text-[10px] font-semibold text-[#FFC800]">
                  {reelUrls.length} reels queued
                </span>
              )}
            </div>
            <textarea
              rows={3}
              value={reelUrl}
              onChange={(e) => setReelUrl(e.target.value)}
              placeholder={"https://www.instagram.com/reel/...\nhttps://www.instagram.com/reel/... (paste multiple to batch-create)"}
              className="w-full rounded-xl border border-[#292929] bg-[#101010] px-3.5 py-2.5 text-sm text-[#F5F5F0] placeholder:text-[#5C5C5C] focus:border-[#FFC800] focus:outline-none"
            />
          </div>
          <div className="lg:col-span-5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-medium text-[#929292]">Reel Title</label>
              <div className="flex rounded-full border border-[#292929] bg-[#101010] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setTitleMode("as-in-reel")}
                  className={`rounded-full px-2.5 py-0.5 transition-colors ${titleMode === "as-in-reel"
                    ? "bg-[#FFC800] text-black font-semibold"
                    : "text-[#929292] hover:text-[#F5F5F0]"
                    }`}
                >
                  As in Reel
                </button>
                <button
                  type="button"
                  onClick={() => setTitleMode("custom")}
                  className={`rounded-full px-2.5 py-0.5 transition-colors ${titleMode === "custom"
                    ? "bg-[#FFC800] text-black font-semibold"
                    : "text-[#929292] hover:text-[#F5F5F0]"
                    }`}
                >
                  Custom
                </button>
              </div>
            </div>
            {titleMode === "as-in-reel" ? (
              <div className="w-full rounded-xl border border-[#292929] bg-[#101010] px-3.5 py-2.5 text-xs text-[#929292]">
                Reads the exact title shown in the reel &amp; generates it as-is
              </div>
            ) : (
              <input
                type="text"
                value={titleOverride}
                onChange={(e) => setTitleOverride(e.target.value)}
                placeholder="Type your custom title…"
                className="w-full rounded-xl border border-[#292929] bg-[#101010] px-3.5 py-2.5 text-sm text-[#F5F5F0] placeholder:text-[#5C5C5C] focus:border-[#FFC800] focus:outline-none"
              />
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-[#929292]">
              YouTube Source Videos <span className="text-[#5C5C5C]">(optional — paste multiple 20-min links, one per line)</span>
            </label>
            {youtubeUrls.length > 0 && (
              <span className="text-[11px] font-mono text-[#FFC800]">
                {youtubeUrls.length} link{youtubeUrls.length === 1 ? "" : "s"} detected
              </span>
            )}
          </div>
          <textarea
            rows={2}
            value={youtubeLinksText}
            onChange={(e) => setYoutubeLinksText(e.target.value)}
            placeholder={"https://www.youtube.com/watch?v=...\nhttps://youtu.be/..."}
            className="w-full rounded-xl border border-[#292929] bg-[#101010] px-3.5 py-2 text-xs text-[#F5F5F0] placeholder:text-[#5C5C5C] focus:border-[#FFC800] focus:outline-none resize-y"
          />
          {youtubeUrls.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void loadTimelineFor(activeYtIdx < youtubeUrls.length ? activeYtIdx : 0)}
                className="rounded-lg border border-[#FFC800]/50 bg-[#FFC800]/10 px-3 py-1.5 text-xs font-medium text-[#FFC800] hover:bg-[#FFC800]/20"
              >
                Pick Clips from Timeline ({youtubeUrls.length} video{youtubeUrls.length === 1 ? "" : "s"})
              </button>
              <span className="text-[11px] text-[#929292]">
                Inspect each YouTube video one by one, pick clips into your library, then recreate reels.
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[#929292] mr-1">Song &amp; Energy (pick 1 or both):</span>
              <button
                type="button"
                onClick={() => {
                  if (useMatchFootage && !useExactReelSong) return;
                  setUseMatchFootage((v) => !v);
                }}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors border ${useMatchFootage
                  ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                  : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                  }`}
              >
                {useMatchFootage ? "✓ " : ""}🎵 Match My Footage
              </button>
              <button
                type="button"
                onClick={() => {
                  if (useExactReelSong && !useMatchFootage) return;
                  setUseExactReelSong((v) => !v);
                }}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors border ${useExactReelSong
                  ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                  : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                  }`}
              >
                {useExactReelSong ? "✓ " : ""}🎬 Exact Reel Song
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[#929292] mr-1">Color Grade:</span>
              {GRADES.map((g) => (
                <button
                  key={g.value}
                  type="button"
                  title={g.hint}
                  onClick={() => setColorGrade(g.value)}
                  className={`rounded-full px-3 py-1 text-xs font-medium transition-colors border ${colorGrade === g.value
                    ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                    : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                    }`}
                >
                  {g.label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[#929292] mr-1">Clip Duration:</span>
              {[null, 1.5, 2, 3, 4, 5].map((sec) => (
                <button
                  key={sec === null ? "auto" : sec}
                  type="button"
                  onClick={() => setFixedClipDuration(sec)}
                  className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors border ${fixedClipDuration === sec
                    ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                    : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                    }`}
                >
                  {sec === null ? "Match Reel" : `${sec}s each`}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[#929292] mr-1">Title Timing:</span>
              <button
                type="button"
                onClick={() => setTitleTiming("till-end")}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors border ${titleTiming === "till-end"
                  ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                  : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                  }`}
              >
                Till End
              </button>
              <button
                type="button"
                onClick={() => setTitleTiming("sync-captions")}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors border ${titleTiming === "sync-captions"
                  ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                  : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                  }`}
              >
                Changing Captions
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={submitting || Boolean(activeJob) || activeBatchRunning || !hasSources}
              onClick={() => void startJob()}
              className="rounded-xl bg-[#FFC800] px-5 py-2.5 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {submitting
                ? "Starting…"
                : activeBatchRunning
                  ? `Batch Running (${batchJobs.filter((j) => j.status === "ready").length}/${batchJobs.length} ready)…`
                  : activeJob
                    ? "Building Reel…"
                    : reelUrls.length > 1
                      ? `Create ${reelUrls.length} Exact Reels (${usableClips.length} clip${usableClips.length === 1 ? "" : "s"}${youtubeUrls.length > 0 ? ` + ${youtubeUrls.length} YT` : ""})`
                      : `Create Exact Reel (${usableClips.length} clip${usableClips.length === 1 ? "" : "s"}${youtubeUrls.length > 0 ? ` + ${youtubeUrls.length} YT` : ""})`}
            </button>
            {selectedIds.size > 0 && reelUrls.length <= 1 && (
              <label className="flex items-center gap-1.5 text-xs text-[#FFC800] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={useSelectedSequence}
                  onChange={(e) => setUseSelectedSequence(e.target.checked)}
                  className="accent-[#FFC800]"
                />
                Keep Selected Order (#1 → #{usableClips.length})
              </label>
            )}
            {selectedIds.size > 0 && reelUrls.length <= 1 && (
              <label className="flex items-center gap-1.5 text-xs text-[#FFC800] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={useSelectedSequence}
                  onChange={(e) => setUseSelectedSequence(e.target.checked)}
                  className="accent-[#FFC800]"
                />
                Keep Selected Order (#1 → #{usableClips.length})
              </label>
            )}
            {reelUrls.length > 1 && (
              <label className="flex items-center gap-1.5 text-xs text-[#929292] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={avoidRepeatAcrossBatch}
                  onChange={(e) => setAvoidRepeatAcrossBatch(e.target.checked)}
                  className="accent-[#FFC800]"
                />
                Avoid repeating clips across batch
              </label>
            )}
          </div>
        </div>

        {error && (
          <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2.5 text-xs text-red-300">
            {error}
          </div>
        )}
      </section>

      {/* Batch Reels Progress & Multi-Reel Output Grid */}
      {batchJobs.length > 0 && (
        <section className="rounded-2xl border border-[#292929] bg-[#191919] p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#F5F5F0]">
                Batch Reels ({batchJobs.filter((j) => j.status === "ready").length}/{batchJobs.length} ready)
              </h3>
              <p className="text-xs text-[#929292]">
                Each reel matches fresh clips from your Bunny library, grades them, and renders in queue.
              </p>
            </div>
            {!activeBatchRunning && (
              <button
                type="button"
                onClick={() => setBatchJobIds([])}
                className="rounded-lg border border-[#292929] px-3 py-1 text-xs text-[#929292] hover:text-[#F5F5F0]"
              >
                Clear Batch View
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {batchJobs.map((bj, idx) => (
              <div
                key={bj.id}
                className="rounded-xl border border-[#292929] bg-[#101010] p-3 space-y-2.5 flex flex-col"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[#F5F5F0] truncate">
                      {idx + 1}. {bj.exactTitle}
                    </div>
                    <div className="text-[10px] text-[#929292] truncate">{bj.detail}</div>
                  </div>
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-mono ${bj.status === "ready"
                      ? "bg-emerald-500/15 text-emerald-300"
                      : bj.status === "error"
                        ? "bg-red-500/15 text-red-300"
                        : "bg-[#FFC800]/15 text-[#FFC800]"
                      }`}
                  >
                    {bj.status === "ready" ? "READY" : bj.status === "error" ? "ERR" : `${bj.progress}%`}
                  </span>
                </div>

                {bj.status === "ready" && bj.result ? (
                  <>
                    <div className="aspect-[9/16] max-h-[320px] w-full overflow-hidden rounded-lg border border-[#292929] bg-black mx-auto">
                      <video
                        key={`${bj.id}-${bj.updatedAt}`}
                        src={`/api/insta/jobs/${bj.id}/video?v=${encodeURIComponent(bj.updatedAt)}`}
                        controls
                        playsInline
                        preload="metadata"
                        className="h-full w-full object-contain"
                      />
                    </div>
                    <div className="text-[10px] text-[#929292] truncate">
                      {bj.result.shotsCount} shots · {bj.result.clipsUsed.length} clips
                      {bj.detectedSong?.title ? ` · 🎵 ${bj.detectedSong.title}` : ""}
                    </div>
                    {retitlingJobId === bj.id ? (
                      <div className="space-y-1.5 pt-1">
                        <input
                          type="text"
                          value={retitleInput}
                          onChange={(e) => setRetitleInput(e.target.value)}
                          placeholder="Enter new reel title..."
                          className="w-full rounded-lg border border-[#FFC800]/60 bg-[#191919] px-2.5 py-1 text-xs text-[#F5F5F0] focus:outline-none"
                        />
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="text-[10px] text-[#929292] mr-0.5">Title Duration:</span>
                          {(["full", 3, 4, 6, 8] as const).map((opt) => (
                            <button
                              key={String(opt)}
                              type="button"
                              onClick={() => setRetitleDuration(opt)}
                              className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium transition ${
                                retitleDuration === opt
                                  ? "border-[#FFC800] bg-[#FFC800] text-black"
                                  : "border-[#292929] bg-[#191919] text-[#929292] hover:text-[#F5F5F0]"
                              }`}
                            >
                              {opt === "full" ? "Full Clip" : `${opt}s`}
                            </button>
                          ))}
                          <input
                            type="number"
                            min={1}
                            max={60}
                            step={0.5}
                            value={typeof retitleDuration === "number" ? retitleDuration : ""}
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              if (Number.isFinite(val) && val >= 1) {
                                setRetitleDuration(val);
                              }
                            }}
                            placeholder="s"
                            title="Custom title duration in seconds"
                            className="w-11 rounded-md border border-[#292929] bg-[#191919] px-1.5 py-0.5 text-[10px] text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
                          />
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={savingRetitle || !retitleInput.trim()}
                            onClick={() => void submitRetitle(bj.id)}
                            className="flex-1 rounded-lg bg-[#FFC800] px-2.5 py-1 text-[11px] font-semibold text-black hover:bg-[#FFD633] disabled:opacity-50"
                          >
                            {savingRetitle ? "Re-burning…" : "Save Title"}
                          </button>
                          <button
                            type="button"
                            disabled={savingRetitle}
                            onClick={() => setRetitlingJobId(null)}
                            className="rounded-lg border border-[#292929] px-2.5 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-auto flex items-center gap-1.5">
                        <a
                          href={`/api/insta/jobs/${bj.id}/video?download=1`}
                          download
                          className="flex-1 inline-flex items-center justify-center rounded-lg bg-[#FFC800] px-3 py-1.5 text-xs font-semibold text-black hover:bg-[#FFD633]"
                        >
                          Download MP4
                        </a>
                        <button
                          type="button"
                          onClick={() => {
                            setRetitlingJobId(bj.id);
                            setRetitleInput(bj.exactTitle);
                            setRetitleDuration("full");
                          }}
                          className="rounded-lg border border-[#292929] bg-[#191919] px-2 py-1.5 text-[11px] text-[#F5F5F0] hover:border-[#FFC800]/60"
                        >
                          Edit Title
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setEditingShotsJobId((prev) => (prev === bj.id ? null : bj.id))
                          }
                          className={`rounded-lg border px-2 py-1.5 text-[11px] ${
                            editingShotsJobId === bj.id
                              ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                              : "border-[#292929] bg-[#191919] text-[#F5F5F0] hover:border-[#FFC800]/60"
                          }`}
                        >
                          Edit Clips
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingAudioJobId((prev) => (prev === bj.id ? null : bj.id));
                            setAudioQueryInput(bj.detectedSong?.title ?? "");
                            setAudioStartInput(String(bj.detectedSong?.partStartSeconds ?? 0));
                          }}
                          className={`rounded-lg border px-2 py-1.5 text-[11px] ${
                            editingAudioJobId === bj.id
                              ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                              : "border-[#292929] bg-[#191919] text-[#F5F5F0] hover:border-[#FFC800]/60"
                          }`}
                        >
                          Edit Song
                        </button>
                      </div>
                    )}
                    {editingAudioJobId === bj.id && (
                      <div className="space-y-1.5 pt-2 border-t border-[#292929]">
                        <input
                          type="text"
                          value={audioQueryInput}
                          onChange={(e) => setAudioQueryInput(e.target.value)}
                          placeholder="Song name or YouTube URL..."
                          className="w-full rounded-lg border border-[#292929] bg-[#191919] px-2.5 py-1 text-[11px] text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
                        />
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={0}
                            step={0.5}
                            value={audioStartInput}
                            onChange={(e) => setAudioStartInput(e.target.value)}
                            title="Song start time (seconds)"
                            className="w-16 rounded-lg border border-[#292929] bg-[#191919] px-2 py-1 text-[11px] font-mono text-[#F5F5F0]"
                          />
                          <button
                            type="button"
                            disabled={savingAudio || !audioQueryInput.trim()}
                            onClick={() => void submitEditAudio(bj.id, false)}
                            className="flex-1 rounded-lg bg-[#FFC800] px-2 py-1 text-[11px] font-semibold text-black hover:bg-[#FFD633] disabled:opacity-50"
                          >
                            {savingAudio ? "Updating…" : "Apply Song"}
                          </button>
                          <button
                            type="button"
                            disabled={savingAudio}
                            onClick={() => void submitEditAudio(bj.id, true)}
                            className="rounded-lg border border-[#292929] px-2 py-1 text-[10px] text-[#929292] hover:text-[#F5F5F0] disabled:opacity-50"
                          >
                            Reel Audio
                          </button>
                        </div>
                      </div>
                    )}
                    {editingShotsJobId === bj.id && (
                      <div className="grid grid-cols-2 gap-2 pt-2 border-t border-[#292929] max-h-[260px] overflow-y-auto pr-1">
                        {bj.shots.map((shot) => {
                          const busy = swappingShotKey === `${bj.id}:${shot.index}`;
                          return (
                            <div
                              key={shot.index}
                              className="rounded-lg border border-[#292929] bg-[#191919] overflow-hidden flex flex-col"
                            >
                              <div className="aspect-video bg-black relative">
                                {shot.clipId ? (
                                  <img
                                    src={`/api/insta/library/${shot.clipId}?thumb=1`}
                                    alt={shot.clipName ?? `Shot ${shot.index + 1}`}
                                    className="h-full w-full object-contain"
                                  />
                                ) : (
                                  <div className="h-full w-full flex items-center justify-center text-[10px] text-[#5C5C5C]">
                                    No clip
                                  </div>
                                )}
                                <span className="absolute top-1 left-1 rounded bg-black/80 px-1 py-0.5 text-[9px] font-mono text-[#FFC800]">
                                  S{shot.index + 1} · {shot.durationSeconds.toFixed(1)}s
                                </span>
                              </div>
                              <div className="p-1.5 space-y-1 text-[10px]">
                                <div className="text-[#F5F5F0] truncate">
                                  {shot.clipName ?? "Unmatched"}
                                </div>
                                <div className="flex items-center gap-1">
                                  <select
                                    disabled={Boolean(swappingShotKey) || !shot.clipId}
                                    value={shot.dimension ?? "fit"}
                                    onChange={(e) =>
                                      shot.clipId &&
                                      void swapJobShot(
                                        bj.id,
                                        shot.index,
                                        shot.clipId,
                                        shot.clipIn,
                                        e.target.value as "fit" | "fill" | "square" | "4x5",
                                      )
                                    }
                                    title="Shot dimension"
                                    className="w-16 rounded border border-[#292929] bg-[#101010] px-1 py-0.5 text-[9px] text-[#F5F5F0] disabled:opacity-40"
                                  >
                                    <option value="fit">Fit</option>
                                    <option value="fill">9:16</option>
                                    <option value="square">1:1</option>
                                    <option value="4x5">4:5</option>
                                  </select>
                                  <button
                                    type="button"
                                    disabled={Boolean(swappingShotKey)}
                                    onClick={() => openVisualPicker(bj.id, shot)}
                                    className="flex-1 rounded border border-[#FFC800]/50 bg-[#FFC800]/10 px-1.5 py-0.5 text-[9px] font-medium text-[#FFC800] hover:bg-[#FFC800]/20 disabled:opacity-40"
                                  >
                                    {busy ? "…" : "Swap"}
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </>
                ) : bj.status === "error" ? (
                  <p className="text-[11px] text-red-300">{bj.error ?? "Failed"}</p>
                ) : (
                  <div className="h-1.5 w-full rounded-full bg-[#292929] overflow-hidden">
                    <div
                      className="h-full bg-[#FFC800] transition-all duration-300"
                      style={{ width: `${Math.max(4, bj.progress)}%` }}
                    />
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Active Job Progress + Output */}
      {job && (
        <section className="rounded-2xl border border-[#292929] bg-[#191919] p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-[#F5F5F0]">{job.exactTitle}</span>
                <span className="rounded-full bg-[#292929] px-2.5 py-0.5 text-[10px] font-mono text-[#FFC800]">
                  {job.status.toUpperCase()} · {job.progress}%
                </span>
              </div>
              <p className="text-xs text-[#929292] mt-0.5">{job.detail}</p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {STAGES.map((st, idx) => {
              const done = activeStage > idx || job.status === "ready";
              const current = activeStage === idx && job.status !== "ready";
              return (
                <div
                  key={st.key}
                  className={`rounded-xl border px-3 py-2 text-xs ${done
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                    : current
                      ? "border-[#FFC800]/50 bg-[#FFC800]/10 text-[#FFC800]"
                      : "border-[#292929] bg-[#101010] text-[#5C5C5C]"
                    }`}
                >
                  {done ? "✓ " : current ? "● " : ""}
                  {st.label}
                </div>
              );
            })}
          </div>

          {job.detectedSong && (
            <div className="rounded-xl border border-[#292929] bg-[#101010] p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-[11px] uppercase tracking-wider text-[#929292]">
                  Detected Song &amp; Exact Part
                </div>
                <div className="text-sm font-medium text-[#F5F5F0]">
                  {job.detectedSong.title
                    ? `${job.detectedSong.title}${job.detectedSong.artist ? ` — ${job.detectedSong.artist}` : ""}`
                    : "Exact Inspiration Reel Audio"}
                </div>
                <div className="text-xs text-[#929292]">
                  Part: {job.detectedSong.partStartSeconds.toFixed(1)}s –{" "}
                  {job.detectedSong.partEndSeconds.toFixed(1)}s · Source: {job.detectedSong.source}
                  {job.detectedSong.energy && ` · Energy: ${job.detectedSong.energy}`}
                  {job.detectedSong.theme && ` · Theme: ${job.detectedSong.theme}`}
                </div>
              </div>
              {job.detectedSong.matchedYoutubeUrl && (
                <a
                  href={job.detectedSong.matchedYoutubeUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-lg border border-[#292929] px-3 py-1.5 text-xs text-[#FFC800] hover:border-[#FFC800]"
                >
                  YouTube Match ↗
                </a>
              )}
            </div>
          )}

          {job.status === "ready" && job.result && (
            <div className="space-y-6">
              <div className="flex flex-col items-center gap-3">
                <video
                  key={`${job.id}-${job.updatedAt}`}
                  controls
                  playsInline
                  src={`/api/insta/jobs/${job.id}/video?v=${encodeURIComponent(job.updatedAt)}`}
                  className="w-full max-w-[300px] aspect-[9/16] rounded-2xl border border-[#292929] bg-black object-contain"
                />
                {retitlingJobId === job.id ? (
                  <div className="w-full max-w-[300px] space-y-2">
                    <input
                      type="text"
                      value={retitleInput}
                      onChange={(e) => setRetitleInput(e.target.value)}
                      placeholder="Enter new reel title..."
                      className="w-full rounded-xl border border-[#FFC800]/60 bg-[#101010] px-3 py-2 text-xs text-[#F5F5F0] focus:outline-none"
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-[#929292]">Duration:</span>
                      {(["full", 3, 4, 6, 8] as const).map((opt) => (
                        <button
                          key={String(opt)}
                          type="button"
                          onClick={() => setRetitleDuration(opt)}
                          className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                            retitleDuration === opt
                              ? "border-[#FFC800] bg-[#FFC800] text-black"
                              : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                          }`}
                        >
                          {opt === "full" ? "Full Clip" : `${opt}s`}
                        </button>
                      ))}
                      <input
                        type="number"
                        min={1}
                        max={60}
                        step={0.5}
                        value={typeof retitleDuration === "number" ? retitleDuration : ""}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          if (Number.isFinite(val) && val >= 1) {
                            setRetitleDuration(val);
                          }
                        }}
                        placeholder="s"
                        title="Custom title duration in seconds"
                        className="w-12 rounded-lg border border-[#292929] bg-[#101010] px-2 py-1 text-[11px] text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
                      />
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={savingRetitle || !retitleInput.trim()}
                        onClick={() => void submitRetitle(job.id)}
                        className="flex-1 rounded-xl bg-[#FFC800] px-3 py-2 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-50"
                      >
                        {savingRetitle ? "Re-burning Title…" : "Save Title"}
                      </button>
                      <button
                        type="button"
                        disabled={savingRetitle}
                        onClick={() => setRetitlingJobId(null)}
                        className="rounded-xl border border-[#292929] px-3 py-2 text-xs text-[#929292] hover:text-[#F5F5F0]"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="w-full max-w-[300px] flex flex-wrap items-center gap-2">
                    <a
                      href={`/api/insta/jobs/${job.id}/video?download=1`}
                      className="flex-1 text-center rounded-xl bg-[#FFC800] px-4 py-2 text-xs font-semibold text-black hover:bg-[#FFD633]"
                    >
                      Download Exact Reel (.mp4)
                    </a>
                    <button
                      type="button"
                      onClick={() => {
                        setRetitlingJobId(job.id);
                        setRetitleInput(job.exactTitle);
                        setRetitleDuration("full");
                      }}
                      className="rounded-xl border border-[#292929] bg-[#101010] px-3 py-2 text-xs text-[#F5F5F0] hover:border-[#FFC800]/60"
                    >
                      Edit Title
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingAudioJobId((prev) => (prev === job.id ? null : job.id));
                        setAudioQueryInput(job.detectedSong?.title ?? "");
                        setAudioStartInput(String(job.detectedSong?.partStartSeconds ?? 0));
                      }}
                      className="rounded-xl border border-[#292929] bg-[#101010] px-3 py-2 text-xs text-[#F5F5F0] hover:border-[#FFC800]/60"
                    >
                      Edit Song
                    </button>
                  </div>
                )}
                {editingAudioJobId === job.id && (
                  <div className="w-full max-w-[300px] space-y-2 rounded-xl border border-[#292929] bg-[#101010] p-3">
                    <input
                      type="text"
                      value={audioQueryInput}
                      onChange={(e) => setAudioQueryInput(e.target.value)}
                      placeholder="Song name or YouTube URL..."
                      className="w-full rounded-lg border border-[#292929] bg-[#191919] px-2.5 py-1.5 text-xs text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
                    />
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min={0}
                        step={0.5}
                        value={audioStartInput}
                        onChange={(e) => setAudioStartInput(e.target.value)}
                        title="Start at (seconds)"
                        className="w-16 rounded-lg border border-[#292929] bg-[#191919] px-2 py-1.5 text-xs font-mono text-[#F5F5F0]"
                      />
                      <button
                        type="button"
                        disabled={savingAudio || !audioQueryInput.trim()}
                        onClick={() => void submitEditAudio(job.id, false)}
                        className="flex-1 rounded-lg bg-[#FFC800] px-2.5 py-1.5 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-50"
                      >
                        {savingAudio ? "Updating…" : "Apply Song"}
                      </button>
                      <button
                        type="button"
                        disabled={savingAudio}
                        onClick={() => void submitEditAudio(job.id, true)}
                        className="rounded-lg border border-[#292929] px-2.5 py-1.5 text-[11px] text-[#929292] hover:text-[#F5F5F0] disabled:opacity-50"
                      >
                        Reel Audio
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-[#F5F5F0]">
                      Matched Shots ({job.shots.length}) · Color Grade: {job.colorGrade}
                    </div>
                    <div className="text-[11px] text-[#929292]">
                      Drag any card to arrange order (or use ← / →), remove with ✕, or click Edit Clip.
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {swappingShotKey && (
                      <span className="text-[11px] text-[#FFC800]">Updating reel…</span>
                    )}
                    {job.shots.length > 1 && (
                      <button
                        type="button"
                        disabled={Boolean(swappingShotKey)}
                        onClick={() => void reorderJobShots(job.id, "shuffle")}
                        className="rounded-lg border border-[#FFC800]/50 bg-[#FFC800]/10 px-3 py-1 text-[11px] font-semibold text-[#FFC800] hover:bg-[#FFC800]/20 disabled:opacity-40"
                      >
                        🔀 Shuffle Clips
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                  {job.shots.map((shot, idx) => {
                    const busy = swappingShotKey === `${job.id}:${shot.index}`;
                    const isDragging = draggingShotIndex === shot.index;
                    return (
                      <div
                        key={shot.index}
                        draggable={!swappingShotKey}
                        onDragStart={() => setDraggingShotIndex(shot.index)}
                        onDragOver={(e) => {
                          if (draggingShotIndex !== null) e.preventDefault();
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          if (draggingShotIndex !== null && draggingShotIndex !== shot.index) {
                            void reorderJobShots(
                              job.id,
                              "reorder",
                              draggingShotIndex,
                              undefined,
                              idx,
                            );
                          }
                          setDraggingShotIndex(null);
                        }}
                        onDragEnd={() => setDraggingShotIndex(null)}
                        className={`rounded-xl border bg-[#101010] overflow-hidden flex flex-col text-xs cursor-grab active:cursor-grabbing transition-all ${
                          isDragging
                            ? "border-[#FFC800] opacity-60 ring-1 ring-[#FFC800]"
                            : "border-[#292929] hover:border-[#5C5C5C]"
                        }`}
                      >
                        <div className="aspect-video bg-black relative">
                          {shot.clipId ? (
                            <img
                              src={`/api/insta/library/${shot.clipId}?thumb=1`}
                              alt={shot.clipName ?? `Shot ${shot.index + 1}`}
                              className="h-full w-full object-contain"
                            />
                          ) : (
                            <div className="h-full w-full flex items-center justify-center text-[11px] text-[#5C5C5C]">
                              No clip
                            </div>
                          )}
                          <span className="absolute top-1.5 left-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-mono text-[#FFC800]">
                            Shot {shot.index + 1} · {shot.durationSeconds.toFixed(1)}s
                          </span>
                          <div className="absolute top-1.5 right-1.5 flex items-center gap-1">
                            {idx > 0 && (
                              <button
                                type="button"
                                disabled={Boolean(swappingShotKey)}
                                onClick={() => void reorderJobShots(job.id, "move", shot.index, -1)}
                                title="Move earlier"
                                className="rounded bg-black/80 px-1.5 py-0.5 text-[10px] text-[#F5F5F0] hover:bg-[#FFC800] hover:text-black disabled:opacity-30"
                              >
                                ←
                              </button>
                            )}
                            {idx < job.shots.length - 1 && (
                              <button
                                type="button"
                                disabled={Boolean(swappingShotKey)}
                                onClick={() => void reorderJobShots(job.id, "move", shot.index, 1)}
                                title="Move later"
                                className="rounded bg-black/80 px-1.5 py-0.5 text-[10px] text-[#F5F5F0] hover:bg-[#FFC800] hover:text-black disabled:opacity-30"
                              >
                                →
                              </button>
                            )}
                            {job.shots.length > 1 && (
                              <button
                                type="button"
                                disabled={Boolean(swappingShotKey)}
                                onClick={() => void reorderJobShots(job.id, "remove", shot.index)}
                                title="Remove this shot from reel"
                                className="rounded bg-black/80 px-1.5 py-0.5 text-[10px] text-red-300 hover:bg-red-600 hover:text-white disabled:opacity-30"
                              >
                                ✕
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="p-2.5 space-y-2 flex-1 flex flex-col">
                          <div className="font-medium text-[11px] text-[#F5F5F0] truncate">
                            {shot.clipName ?? "Unmatched"}
                          </div>

                          <div className="flex items-center gap-1.5">
                            <span className="text-[10px] text-[#929292]">Size:</span>
                            <select
                              disabled={Boolean(swappingShotKey) || !shot.clipId}
                              value={shot.dimension ?? "fit"}
                              onChange={(e) =>
                                shot.clipId &&
                                void swapJobShot(
                                  job.id,
                                  shot.index,
                                  shot.clipId,
                                  shot.clipIn,
                                  e.target.value as "fit" | "fill" | "square" | "4x5",
                                )
                              }
                              className="flex-1 rounded border border-[#292929] bg-[#191919] px-1.5 py-0.5 text-[10px] text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none disabled:opacity-40"
                            >
                              <option value="fit">Fit (Letterbox)</option>
                              <option value="fill">Full 9:16</option>
                              <option value="square">1:1 Square</option>
                              <option value="4x5">4:5 Portrait</option>
                            </select>
                          </div>

                          {shot.clipId && (
                            <div className="flex items-center justify-between gap-1">
                              <button
                                type="button"
                                disabled={Boolean(swappingShotKey) || shot.clipIn <= 0}
                                onClick={() =>
                                  void swapJobShot(
                                    job.id,
                                    shot.index,
                                    shot.clipId!,
                                    Math.max(0, Math.round((shot.clipIn - 0.5) * 10) / 10),
                                  )
                                }
                                className="rounded border border-[#292929] bg-[#191919] px-1.5 py-0.5 text-[10px] text-[#929292] hover:text-[#F5F5F0] disabled:opacity-30"
                              >
                                -0.5s
                              </button>
                              <span className="text-[10px] font-mono text-[#929292]">
                                {shot.clipIn.toFixed(1)}s
                              </span>
                              <button
                                type="button"
                                disabled={Boolean(swappingShotKey)}
                                onClick={() =>
                                  void swapJobShot(
                                    job.id,
                                    shot.index,
                                    shot.clipId!,
                                    Math.round((shot.clipIn + 0.5) * 10) / 10,
                                  )
                                }
                                className="rounded border border-[#292929] bg-[#191919] px-1.5 py-0.5 text-[10px] text-[#929292] hover:text-[#F5F5F0] disabled:opacity-30"
                              >
                                +0.5s
                              </button>
                            </div>
                          )}

                          <button
                            type="button"
                            disabled={Boolean(swappingShotKey) || clips.length === 0}
                            onClick={() => openVisualPicker(job.id, shot)}
                            className="mt-auto w-full rounded-lg border border-[#FFC800]/50 bg-[#FFC800]/10 px-2 py-1 text-[11px] font-medium text-[#FFC800] hover:bg-[#FFC800]/20 disabled:opacity-40"
                          >
                            {busy ? "Updating…" : "Edit Clip"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* YouTube Timeline Clip Picker (one by one) */}
      {youtubeUrls.length > 0 && (activeTimeline || Object.keys(timelines).length > 0) && (
        <section className="rounded-2xl border border-[#292929] bg-[#191919] p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-[#F5F5F0]">
                YouTube Timeline Clip Picker
              </h3>
              <p className="text-xs text-[#929292]">
                Click frames on the timeline to select clips, save them to your Insta Library, then switch to the next video.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {youtubeUrls.map((url, idx) => {
                const t = timelines[url];
                const isCur = idx === activeYtIdx;
                return (
                  <button
                    key={url}
                    type="button"
                    onClick={() => void loadTimelineFor(idx)}
                    className={`rounded-full px-3 py-1 text-xs font-medium border transition-colors ${isCur
                      ? "border-[#FFC800] bg-[#FFC800] text-black font-semibold"
                      : "border-[#292929] bg-[#101010] text-[#929292] hover:text-[#F5F5F0]"
                      }`}
                  >
                    Video {idx + 1}
                    {t?.status === "ready" ? " ✓" : t?.status === "error" ? " !" : ""}
                  </button>
                );
              })}
            </div>
          </div>

          {activeTimeline && activeTimeline.status !== "ready" && (
            <div className="rounded-xl border border-[#292929] bg-[#101010] p-4 flex items-center justify-between gap-3 text-xs">
              <div>
                <div className="font-medium text-[#F5F5F0]">
                  {activeTimeline.title || `Video ${activeYtIdx + 1}`}
                </div>
                <div className={activeTimeline.status === "error" ? "text-red-300" : "text-[#929292]"}>
                  {activeTimeline.detail}
                </div>
              </div>
              <span className="rounded-full bg-[#292929] px-2.5 py-0.5 font-mono text-[10px] text-[#FFC800]">
                {activeTimeline.status.toUpperCase()} · {activeTimeline.progress}%
              </span>
            </div>
          )}

          {activeTimeline?.status === "ready" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-xs text-[#F5F5F0] font-medium">
                  {activeTimeline.title} · {fmtDur(activeTimeline.durationSeconds)}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={extractingId === activeTimeline.id}
                    onClick={() => void extractGoodClips({ timelineId: activeTimeline.id })}
                    className="rounded-xl border border-[#FFC800]/60 bg-[#FFC800]/10 px-3 py-1.5 text-xs font-semibold text-[#FFC800] hover:bg-[#FFC800]/20 disabled:opacity-40"
                  >
                    {extractingId === activeTimeline.id ? "Extracting…" : "✨ Auto-Extract Good Clips"}
                  </button>
                  <button
                    type="button"
                    disabled={queuedClips.length === 0 || savingClips}
                    onClick={() => void saveSelectedTimelineClips()}
                    className="rounded-xl bg-[#FFC800] px-4 py-1.5 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-40"
                  >
                    {savingClips
                      ? "Saving…"
                      : `Save to Library (${queuedClips.length})`}
                  </button>
                  {activeYtIdx + 1 < youtubeUrls.length && (
                    <button
                      type="button"
                      onClick={() => void loadTimelineFor(activeYtIdx + 1)}
                      className="rounded-xl border border-[#292929] px-3 py-1.5 text-xs text-[#F5F5F0] hover:border-[#FFC800]"
                    >
                      Next Video →
                    </button>
                  )}
                </div>
              </div>

              {/* YouTube-style Player + Scrubber + Per-Clip Duration Picker */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 rounded-xl border border-[#292929] bg-[#101010] p-4">
                <div className="lg:col-span-7 space-y-2">
                  <video
                    key={activeTimeline.id}
                    ref={ytVideoRef}
                    controls
                    playsInline
                    preload="metadata"
                    poster={`/api/insta/youtube/timeline/${activeTimeline.id}/frames/0`}
                    onTimeUpdate={(e) => {
                      const cur = e.currentTarget.currentTime;
                      if (!isScrubbingRef.current && !e.currentTarget.seeking) {
                        setPlayerTime(cur);
                      }
                      if (previewStopAtRef.current !== null && cur >= previewStopAtRef.current) {
                        e.currentTarget.pause();
                        previewStopAtRef.current = null;
                      }
                    }}
                    onSeeking={() => {
                      isScrubbingRef.current = true;
                    }}
                    onSeeked={(e) => {
                      isScrubbingRef.current = false;
                      setPlayerTime(e.currentTarget.currentTime);
                    }}
                    src={`/api/insta/youtube/timeline/${activeTimeline.id}/video`}
                    className="w-full aspect-video rounded-lg bg-black border border-[#292929]"
                  />
                  <div className="flex items-center gap-3 text-[11px] font-mono text-[#929292]">
                    <span>{fmtDur(playerTime)}</span>
                    <input
                      type="range"
                      min={0}
                      max={Math.max(1, activeTimeline.durationSeconds)}
                      step={0.1}
                      value={playerTime}
                      onPointerDown={() => {
                        isScrubbingRef.current = true;
                        previewStopAtRef.current = null;
                      }}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        isScrubbingRef.current = true;
                        setPlayerTime(val);
                        applyRange(val, draftDuration, false);
                      }}
                      onPointerUp={(e) => {
                        const val = Number(e.currentTarget.value);
                        if (ytVideoRef.current) {
                          ytVideoRef.current.currentTime = val;
                          setTimeout(() => {
                            isScrubbingRef.current = false;
                          }, 800);
                        } else {
                          isScrubbingRef.current = false;
                        }
                      }}
                      onMouseUp={(e) => {
                        const val = Number(e.currentTarget.value);
                        if (ytVideoRef.current) {
                          ytVideoRef.current.currentTime = val;
                          setTimeout(() => {
                            isScrubbingRef.current = false;
                          }, 800);
                        } else {
                          isScrubbingRef.current = false;
                        }
                      }}
                      onTouchEnd={(e) => {
                        const val = Number(e.currentTarget.value);
                        if (ytVideoRef.current) {
                          ytVideoRef.current.currentTime = val;
                          setTimeout(() => {
                            isScrubbingRef.current = false;
                          }, 800);
                        } else {
                          isScrubbingRef.current = false;
                        }
                      }}
                      className="w-full accent-[#FFC800] cursor-pointer"
                    />
                    <span>{fmtDur(activeTimeline.durationSeconds)}</span>
                  </div>
                </div>

                <div className="lg:col-span-5 flex flex-col justify-between gap-3">
                  <div className="space-y-3">
                    <div className="text-xs font-semibold text-[#F5F5F0]">
                      Select Clip &amp; Duration One by One
                    </div>

                    {/* Manual Start / End Bracket Inputs + Fine Nudge */}
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px] text-[#929292]">
                          <span>Start (m:ss or sec)</span>
                          <button
                            type="button"
                            onClick={() => applyRange(playerTime, draftDuration, false)}
                            className="text-[#FFC800] hover:underline"
                          >
                            Use Player
                          </button>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => applyRange(draftStart - 0.5, draftDuration, true)}
                            className="rounded-lg border border-[#292929] bg-[#191919] px-2 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                          >
                            -0.5s
                          </button>
                          <input
                            type="text"
                            value={startInput}
                            onChange={(e) => setStartInput(e.target.value)}
                            onBlur={commitStartInput}
                            onKeyDown={(e) => e.key === "Enter" && commitStartInput()}
                            placeholder="2:25"
                            className="w-full rounded-lg border border-[#292929] bg-[#191919] px-2.5 py-1 text-xs font-mono text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => applyRange(draftStart + 0.5, draftDuration, true)}
                            className="rounded-lg border border-[#292929] bg-[#191919] px-2 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                          >
                            +0.5s
                          </button>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px] text-[#929292]">
                          <span>End (m:ss or sec)</span>
                          <button
                            type="button"
                            onClick={() => {
                              if (playerTime > draftStart + 0.4) {
                                applyRange(draftStart, playerTime - draftStart, false);
                              }
                            }}
                            className="text-[#FFC800] hover:underline"
                          >
                            Use Player
                          </button>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => applyRange(draftStart, Math.max(0.5, draftDuration - 0.5), false)}
                            className="rounded-lg border border-[#292929] bg-[#191919] px-2 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                          >
                            -0.5s
                          </button>
                          <input
                            type="text"
                            value={endInput}
                            onChange={(e) => setEndInput(e.target.value)}
                            onBlur={commitEndInput}
                            onKeyDown={(e) => e.key === "Enter" && commitEndInput()}
                            placeholder="2:29"
                            className="w-full rounded-lg border border-[#292929] bg-[#191919] px-2.5 py-1 text-xs font-mono text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => applyRange(draftStart, draftDuration + 0.5, false)}
                            className="rounded-lg border border-[#292929] bg-[#191919] px-2 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                          >
                            +0.5s
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="text-[11px] text-[#929292]">Quick Duration (seconds):</div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {[2, 3, 4, 5, 8, 10, 15].map((sec) => (
                          <button
                            key={sec}
                            type="button"
                            onClick={() => applyRange(draftStart, sec, false)}
                            className={`rounded-full px-2.5 py-0.5 text-xs border ${draftDuration === sec
                              ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                              : "border-[#292929] bg-[#191919] text-[#929292]"
                              }`}
                          >
                            {sec}s
                          </button>
                        ))}
                        <input
                          type="number"
                          min={0.5}
                          max={60}
                          step={0.5}
                          value={draftDuration}
                          onChange={(e) => applyRange(draftStart, Math.max(0.5, Math.min(60, Number(e.target.value) || 1)), false)}
                          className="w-16 rounded-lg border border-[#292929] bg-[#191919] px-2 py-0.5 text-xs text-[#F5F5F0]"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={previewDraftClip}
                        className="rounded-xl border border-[#292929] bg-[#191919] px-3 py-2 text-xs font-semibold text-[#F5F5F0] hover:border-[#FFC800]"
                      >
                        ▶ Preview Clip
                      </button>
                      <button
                        type="button"
                        onClick={addQueuedClip}
                        className="rounded-xl border border-[#FFC800] bg-[#FFC800]/15 px-3 py-2 text-xs font-semibold text-[#FFC800] hover:bg-[#FFC800]/25"
                      >
                        + Add ({fmtClockInput(draftStart)}–{fmtClockInput(Math.min(activeTimeline.durationSeconds, draftStart + draftDuration))})
                      </button>
                    </div>
                  </div>

                  {queuedClips.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] text-[#929292]">
                        Selected Clips ({queuedClips.length}):
                      </div>
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                        {queuedClips.map((q, idx) => (
                          <span
                            key={q.id}
                            onClick={() => {
                              applyRange(q.start, q.end - q.start, true);
                              const v = ytVideoRef.current;
                              if (v) {
                                previewStopAtRef.current = q.end;
                                v.currentTime = q.start;
                                void v.play().catch(() => undefined);
                              }
                            }}
                            title="Click to preview & adjust this clip"
                            className="inline-flex items-center gap-1.5 rounded-full border border-[#FFC800]/40 bg-[#FFC800]/10 px-2.5 py-1 text-[11px] text-[#F5F5F0] cursor-pointer hover:border-[#FFC800]"
                          >
                            <span>
                              #{idx + 1} {fmtClockInput(q.start)}–{fmtClockInput(q.end)} ({(q.end - q.start).toFixed(1)}s)
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!activeYtUrl) return;
                                setQueuedByUrl((prev) => ({
                                  ...prev,
                                  [activeYtUrl]: (prev[activeYtUrl] ?? []).filter(
                                    (item) => item.id !== q.id,
                                  ),
                                }));
                              }}
                              className="text-[#929292] hover:text-red-400"
                            >
                              ✕
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {ytStatusNote && (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
                  {ytStatusNote}
                </div>
              )}

              <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-6 gap-2 max-h-[320px] overflow-y-auto pr-1">
                {activeTimeline.frames.map((frame) => {
                  const isNearDraft = Math.abs(frame.timeSeconds - draftStart) < 1.5;
                  return (
                    <button
                      key={frame.index}
                      type="button"
                      onClick={() => seekTimelineTo(frame.timeSeconds)}
                      className={`relative rounded-lg overflow-hidden border text-left transition-all bg-black ${isNearDraft
                        ? "border-[#FFC800] ring-2 ring-[#FFC800]"
                        : "border-[#292929] hover:border-[#5C5C5C]"
                        }`}
                    >
                      <img
                        src={`/api/insta/youtube/timeline/${activeTimeline.id}/frames/${frame.index}`}
                        alt={frame.label}
                        className="w-full aspect-video object-cover"
                      />
                      <span className="absolute bottom-1 right-1 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-mono text-[#F5F5F0]">
                        {frame.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Dedicated Insta Upload Clip Library */}
      <section className="rounded-2xl border border-[#292929] bg-[#191919] p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-[#F5F5F0]">
                Insta Upload Clip Library ({clips.length})
              </h3>
              {bunnyStatus?.configured ? (
                <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-medium text-emerald-300">
                  Bunny · {bunnyStatus.zone}
                </span>
              ) : bunnyStatus ? (
                <span className="rounded-full border border-[#FFC800]/40 bg-[#FFC800]/10 px-2.5 py-0.5 text-[10px] font-medium text-[#FFC800]">
                  Local disk · Add Bunny keys to .env.local
                </span>
              ) : null}
            </div>
            <p className="text-xs text-[#929292]">
              Clips stored here belong exclusively to Insta Upload. Select specific clips or leave unselected to use all.
            </p>
            {bunnyNote && <p className="mt-1 text-[11px] text-emerald-300">{bunnyNote}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {bunnyStatus?.configured && clips.length > 0 && (
              <button
                type="button"
                disabled={syncingBunny}
                onClick={() => void syncLibraryToBunny()}
                className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
              >
                {syncingBunny ? "Syncing to Bunny…" : "Sync Existing to Bunny"}
              </button>
            )}
            {clips.length > 0 && (
              <button
                type="button"
                disabled={analyzingLibrary}
                onClick={() => void analyzeLibraryClips()}
                className="rounded-xl border border-[#FFC800]/60 bg-[#FFC800]/10 px-3 py-1.5 text-xs font-semibold text-[#FFC800] hover:bg-[#FFC800]/20 disabled:opacity-40"
              >
                {analyzingLibrary ? "Analyzing…" : "✨ Analyze & Rank Clips"}
              </button>
            )}
            {clips.some((c) => (c.qualityScore ?? 0) >= 75) && (
              <button
                type="button"
                onClick={selectTopClips}
                className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-300 hover:bg-emerald-500/20"
              >
                Select Top (75%+)
              </button>
            )}
            {clips.length > 0 && selectedIds.size < clips.length && (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set(clips.map((c) => c.id)))}
                className="rounded-lg border border-[#292929] px-3 py-1.5 text-xs text-[#929292] hover:text-[#F5F5F0]"
              >
                Select All ({clips.length})
              </button>
            )}
            {selectedIds.size > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => void deleteSelectedClips()}
                  className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs font-medium text-red-300 hover:bg-red-500/20"
                >
                  Delete Selected ({selectedIds.size})
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="rounded-lg border border-[#292929] px-3 py-1.5 text-xs text-[#929292] hover:text-[#F5F5F0]"
                >
                  Clear Selection ({selectedIds.size})
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="rounded-xl bg-[#F5F5F0] px-4 py-2 text-xs font-semibold text-black hover:bg-white disabled:opacity-50"
            >
              {uploading ? `Uploading ${uploadPct}%` : "+ Add Clips"}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="video/mp4,video/quicktime,video/webm,video/x-m4v,.mp4,.mov,.m4v,.webm,.mkv"
              multiple
              className="hidden"
              onChange={(e) => {
                stageVideoFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </div>
        </div>

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            void readDroppedVideos(e.dataTransfer).then((files) => stageVideoFiles(files));
          }}
          className={`rounded-xl border-2 border-dashed p-5 text-center transition-colors ${dragOver
            ? "border-[#FFC800] bg-[#FFC800]/10"
            : "border-[#292929] bg-[#101010]/60"
            }`}
        >
          <p className="text-xs text-[#929292]">
            {uploadNote ?? "Drag & drop multiple clips or folders from Finder here — then click to multi-select & pick durations"}
          </p>
        </div>

        {stagedFiles.length > 0 && (
          <div className="rounded-xl border border-[#FFC800]/40 bg-[#101010] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-[#F5F5F0]">
                Staged SSD Clips ({stagedFiles.filter((s) => s.selected).length}/{stagedFiles.length} selected)
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[#929292] mr-1">Set Duration for Selected:</span>
                {([null, 2, 3, 4, 6, 8] as const).map((dur) => (
                  <button
                    key={String(dur)}
                    type="button"
                    onClick={() =>
                      setStagedFiles((prev) =>
                        prev.map((s) => (s.selected ? { ...s, duration: dur } : s)),
                      )
                    }
                    className="rounded-full border border-[#292929] bg-[#191919] px-2.5 py-0.5 text-[11px] text-[#F5F5F0] hover:border-[#FFC800]"
                  >
                    {dur === null ? "Full" : `${dur}s`}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setStagedFiles((prev) => {
                      const allSel = prev.every((s) => s.selected);
                      return prev.map((s) => ({ ...s, selected: !allSel }));
                    })
                  }
                  className="rounded-lg border border-[#292929] px-2.5 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                >
                  {stagedFiles.every((s) => s.selected) ? "Deselect All" : "Select All"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    for (const s of stagedFiles) URL.revokeObjectURL(s.previewUrl);
                    setStagedFiles([]);
                  }}
                  className="rounded-lg border border-[#292929] px-2.5 py-1 text-[11px] text-red-300 hover:border-red-500"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={uploading || stagedFiles.every((s) => !s.selected)}
                  onClick={() => void uploadStagedClips()}
                  className="rounded-xl bg-[#FFC800] px-4 py-1.5 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-40"
                >
                  {uploading
                    ? `Uploading ${uploadPct}%`
                    : `Add All Selected Clips (${stagedFiles.filter((s) => s.selected).length})`}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 max-h-[560px] overflow-y-auto pr-1">
              {stagedFiles.map((item) => (
                <div
                  key={item.id}
                  className={`rounded-xl border p-3.5 space-y-3 bg-[#191919] ${item.selected ? "border-[#FFC800]" : "border-[#292929] opacity-60"
                    }`}
                >
                  <video
                    ref={(el) => {
                      stagedVideoRefs.current[item.id] = el;
                    }}
                    src={item.previewUrl}
                    controls
                    preload="metadata"
                    onLoadedMetadata={(e) => {
                      const d = e.currentTarget.duration;
                      if (Number.isFinite(d) && d > 0) {
                        setStagedFiles((prev) =>
                          prev.map((s) => (s.id === item.id ? { ...s, fullDuration: d } : s)),
                        );
                      }
                    }}
                    onSeeking={() => {
                      if (!stagedPreviewingRef.current) {
                        stagedStopAtRef.current[item.id] = null;
                      }
                    }}
                    onSeeked={(e) => {
                      if (!stagedPreviewingRef.current) {
                        const cur = Math.max(0, Math.round(e.currentTarget.currentTime * 10) / 10);
                        setStagedFiles((prev) =>
                          prev.map((s) =>
                            s.id === item.id
                              ? { ...s, start: cur, startText: fmtClockInput(cur) }
                              : s,
                          ),
                        );
                      }
                    }}
                    onTimeUpdate={(e) => {
                      const stopAt = stagedStopAtRef.current[item.id];
                      if (stopAt !== null && stopAt !== undefined && e.currentTarget.currentTime >= stopAt) {
                        e.currentTarget.pause();
                        stagedStopAtRef.current[item.id] = null;
                      }
                    }}
                    className="w-full aspect-video rounded-lg bg-black object-contain"
                  />
                  {item.fullDuration > 0 && (
                    <div className="flex items-center gap-2 text-[10px] font-mono text-[#929292]">
                      <span>{fmtClockInput(item.start)}</span>
                      <input
                        type="range"
                        min={0}
                        max={Math.max(1, item.fullDuration)}
                        step={0.1}
                        value={item.start}
                        onChange={(e) => {
                          const val = Math.max(0, Math.round(Number(e.target.value) * 10) / 10);
                          setStagedFiles((prev) =>
                            prev.map((s) =>
                              s.id === item.id
                                ? { ...s, start: val, startText: fmtClockInput(val) }
                                : s,
                            ),
                          );
                        }}
                        onPointerUp={(e) => {
                          const val = Number(e.currentTarget.value);
                          const v = stagedVideoRefs.current[item.id];
                          if (v) v.currentTime = val;
                        }}
                        onMouseUp={(e) => {
                          const val = Number(e.currentTarget.value);
                          const v = stagedVideoRefs.current[item.id];
                          if (v) v.currentTime = val;
                        }}
                        className="w-full accent-[#FFC800] cursor-pointer"
                      />
                      <span>{fmtClockInput(item.fullDuration)}</span>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-xs text-[#F5F5F0] truncate cursor-pointer">
                      <input
                        type="checkbox"
                        checked={item.selected}
                        onChange={() =>
                          setStagedFiles((prev) =>
                            prev.map((s) =>
                              s.id === item.id ? { ...s, selected: !s.selected } : s,
                            ),
                          )
                        }
                        className="accent-[#FFC800]"
                      />
                      <span className="truncate">{item.file.name}</span>
                    </label>
                    <span className="text-[10px] font-mono text-[#929292] shrink-0">
                      {item.fullDuration > 0 ? fmtDur(item.fullDuration) : ""}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-[10px] text-[#929292] mr-1">Keep:</span>
                    {([null, 2, 3, 4, 6, 8] as const).map((dur) => (
                      <button
                        key={String(dur)}
                        type="button"
                        onClick={() =>
                          setStagedFiles((prev) =>
                            prev.map((s) => (s.id === item.id ? { ...s, duration: dur } : s)),
                          )
                        }
                        className={`rounded-full px-2 py-0.5 text-[10px] border ${item.duration === dur
                          ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                          : "border-[#292929] bg-[#101010] text-[#929292]"
                          }`}
                      >
                        {dur === null ? "Full" : `${dur}s`}
                      </button>
                    ))}
                    {item.duration !== null && (
                      <div className="w-full pt-2.5 space-y-2 border-t border-[#292929]/70 mt-1">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] text-[#929292]">Start:</span>
                            <button
                              type="button"
                              onClick={() =>
                                setStagedFiles((prev) =>
                                  prev.map((s) => {
                                    if (s.id !== item.id) return s;
                                    const next = Math.max(0, Math.round((s.start - 0.5) * 10) / 10);
                                    const v = stagedVideoRefs.current[item.id];
                                    if (v) v.currentTime = next;
                                    return { ...s, start: next, startText: fmtClockInput(next) };
                                  }),
                                )
                              }
                              className="shrink-0 rounded-lg border border-[#292929] bg-[#101010] px-2 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                            >
                              -0.5s
                            </button>
                            <input
                              type="text"
                              value={item.startText ?? fmtClockInput(item.start)}
                              onChange={(e) => {
                                const text = e.target.value;
                                const parsed = parseClockInput(text);
                                setStagedFiles((prev) =>
                                  prev.map((s) =>
                                    s.id === item.id
                                      ? {
                                        ...s,
                                        startText: text,
                                        ...(parsed !== null
                                          ? { start: Math.max(0, Math.round(parsed * 10) / 10) }
                                          : {}),
                                      }
                                      : s,
                                  ),
                                );
                              }}
                              onBlur={() => {
                                const parsed = parseClockInput(item.startText ?? fmtClockInput(item.start));
                                const next =
                                  parsed !== null
                                    ? Math.max(0, Math.round(parsed * 10) / 10)
                                    : item.start;
                                const v = stagedVideoRefs.current[item.id];
                                if (v) v.currentTime = next;
                                setStagedFiles((prev) =>
                                  prev.map((s) =>
                                    s.id === item.id
                                      ? { ...s, start: next, startText: fmtClockInput(next) }
                                      : s,
                                  ),
                                );
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.currentTarget.blur();
                                }
                              }}
                              className="w-16 rounded-lg border border-[#292929] bg-[#101010] px-2 py-1 text-center font-mono text-xs text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() =>
                                setStagedFiles((prev) =>
                                  prev.map((s) => {
                                    if (s.id !== item.id) return s;
                                    const next = Math.max(0, Math.round((s.start + 0.5) * 10) / 10);
                                    const v = stagedVideoRefs.current[item.id];
                                    if (v) v.currentTime = next;
                                    return { ...s, start: next, startText: fmtClockInput(next) };
                                  }),
                                )
                              }
                              className="shrink-0 rounded-lg border border-[#292929] bg-[#101010] px-2 py-1 text-[11px] text-[#929292] hover:text-[#F5F5F0]"
                            >
                              +0.5s
                            </button>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                const v = stagedVideoRefs.current[item.id];
                                if (!v) return;
                                const cur = Math.round(v.currentTime * 10) / 10;
                                setStagedFiles((prev) =>
                                  prev.map((s) =>
                                    s.id === item.id
                                      ? { ...s, start: cur, startText: fmtClockInput(cur) }
                                      : s,
                                  ),
                                );
                              }}
                              className="whitespace-nowrap rounded-lg border border-[#292929] bg-[#101010] px-2.5 py-1 text-[11px] text-[#FFC800] hover:border-[#FFC800]"
                            >
                              Use Player
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const v = stagedVideoRefs.current[item.id];
                                if (!v || item.duration === null) return;
                                stagedPreviewingRef.current = true;
                                stagedStopAtRef.current[item.id] = item.start + item.duration;
                                v.currentTime = item.start;
                                void v.play().catch(() => undefined);
                                setTimeout(() => {
                                  stagedPreviewingRef.current = false;
                                }, 400);
                              }}
                              className="whitespace-nowrap rounded-lg border border-[#FFC800]/60 bg-[#FFC800]/15 px-3 py-1 text-[11px] font-semibold text-[#FFC800] hover:bg-[#FFC800]/25"
                            >
                              ▶ Preview
                            </button>
                            <button
                              type="button"
                              onClick={() => addSliceToStagedItem(item.id)}
                              className="whitespace-nowrap rounded-lg border border-emerald-500/50 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/20"
                            >
                              + Add Slice
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                    {(item.extraSlices?.length ?? 0) > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[#292929] bg-[#101010] p-2">
                        <span className="text-[10px] text-[#929292]">
                          Slices ({item.extraSlices?.length ?? 0}):
                        </span>
                        {(item.extraSlices ?? []).map((sl) => (
                          <span
                            key={sl.id}
                            className="inline-flex items-center gap-1 rounded-full border border-[#FFC800]/40 bg-[#FFC800]/10 px-2 py-0.5 text-[10px] font-mono text-[#FFC800]"
                          >
                            {fmtClockInput(sl.start)}–{fmtClockInput(sl.start + sl.duration)} ({sl.duration}s)
                            <button
                              type="button"
                              onClick={() => removeSliceFromStagedItem(item.id, sl.id)}
                              className="text-red-300 hover:text-white"
                            >
                              ✕
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={uploading}
                        onClick={() => void uploadSingleStagedClip(item.id)}
                        className="flex-1 whitespace-nowrap rounded-lg bg-[#FFC800] px-3 py-1.5 text-[11px] font-semibold text-black hover:bg-[#FFD633] disabled:opacity-50"
                      >
                        {(item.extraSlices?.length ?? 0) > 0
                          ? `+ Add ${item.extraSlices?.length ?? 0} Slices`
                          : "+ Add Clip"}
                      </button>
                      <button
                        type="button"
                        disabled={uploading}
                        onClick={() => removeStagedClip(item.id)}
                        className="whitespace-nowrap rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-[11px] text-red-300 hover:bg-red-500/25 disabled:opacity-50"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#292929]">
              <span className="text-[11px] text-[#929292]">
                {uploadNote ??
                  `${stagedFiles.filter((s) => s.selected).length} of ${stagedFiles.length} clips selected to upload`}
              </span>
              <button
                type="button"
                disabled={uploading || stagedFiles.every((s) => !s.selected)}
                onClick={() => void uploadStagedClips()}
                className="rounded-xl bg-[#FFC800] px-4 py-2 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-40"
              >
                {uploading
                  ? `Uploading ${uploadPct}%…`
                  : `Add All Selected Clips (${stagedFiles.filter((s) => s.selected).length})`}
              </button>
            </div>
          </div>
        )}

        {editingClip && (
          <div className="rounded-xl border border-[#FFC800]/50 bg-[#101010] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-[#F5F5F0]">
                  Edit Clip: {editingClip.name}
                </div>
                <div className="text-[11px] text-[#929292]">
                  Total: {fmtDur(editingClip.durationSeconds)} · Selected window:{" "}
                  <span className="text-[#FFC800] font-mono">
                    {editStart.toFixed(1)}s –{" "}
                    {Math.min(editingClip.durationSeconds, editStart + editDuration).toFixed(1)}s
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditingClip(null)}
                className="rounded-lg border border-[#292929] px-2.5 py-1 text-xs text-[#929292] hover:text-[#F5F5F0]"
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-center">
              <div className="md:col-span-5 aspect-video rounded-lg overflow-hidden border border-[#292929] bg-black">
                <video
                  ref={editVideoRef}
                  src={`/api/insta/library/${editingClip.id}`}
                  controls
                  playsInline
                  onTimeUpdate={(e) => setEditVideoTime(e.currentTarget.currentTime)}
                  className="h-full w-full object-contain"
                />
              </div>

              <div className="md:col-span-7 space-y-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[#929292] mr-1">Keep length:</span>
                  {[2, 3, 4, 6, 8].map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      onClick={() => {
                        const dur = Math.min(sec, editingClip.durationSeconds);
                        setEditDuration(dur);
                        setEditStart((s) =>
                          Math.max(0, Math.min(s, Math.max(0, editingClip.durationSeconds - dur))),
                        );
                      }}
                      className={`rounded-full px-2.5 py-0.5 text-[11px] border ${Math.abs(editDuration - sec) < 0.2
                        ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800] font-semibold"
                        : "border-[#292929] text-[#929292] hover:text-[#F5F5F0]"
                        }`}
                    >
                      {sec}s
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => {
                      setEditStart(0);
                      setEditDuration(editingClip.durationSeconds);
                    }}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] border ${Math.abs(editDuration - editingClip.durationSeconds) < 0.2
                      ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800] font-semibold"
                      : "border-[#292929] text-[#929292] hover:text-[#F5F5F0]"
                      }`}
                  >
                    Full
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] text-[#929292]">Start:</span>
                  <button
                    type="button"
                    onClick={() => setEditStart((s) => Math.max(0, Math.round((s - 0.5) * 10) / 10))}
                    className="rounded border border-[#292929] px-2 py-0.5 text-[11px] text-[#F5F5F0] hover:border-[#5C5C5C]"
                  >
                    -0.5s
                  </button>
                  <span className="font-mono text-xs text-[#F5F5F0] min-w-[44px] text-center">
                    {editStart.toFixed(1)}s
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setEditStart((s) =>
                        Math.min(
                          Math.max(0, editingClip.durationSeconds - editDuration),
                          Math.round((s + 0.5) * 10) / 10,
                        ),
                      )
                    }
                    className="rounded border border-[#292929] px-2 py-0.5 text-[11px] text-[#F5F5F0] hover:border-[#5C5C5C]"
                  >
                    +0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const t = editVideoRef.current?.currentTime ?? editVideoTime;
                      setEditStart(
                        Math.max(
                          0,
                          Math.min(
                            Math.round(t * 10) / 10,
                            Math.max(0, editingClip.durationSeconds - editDuration),
                          ),
                        ),
                      );
                    }}
                    className="rounded border border-[#FFC800]/40 bg-[#FFC800]/10 px-2.5 py-0.5 text-[11px] text-[#FFC800] hover:bg-[#FFC800]/20"
                  >
                    Use Player ({editVideoTime.toFixed(1)}s)
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={savingTrim}
                    onClick={() => void saveEditedClip(false)}
                    className="rounded-lg bg-[#FFC800] px-3 py-1.5 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-50"
                  >
                    {savingTrim ? "Saving…" : `+ Add This ${Math.round(editDuration)}s Clip`}
                  </button>
                  <button
                    type="button"
                    disabled={savingTrim}
                    onClick={() => void saveEditedClip(true)}
                    className="rounded-lg border border-[#292929] bg-[#191919] px-3 py-1.5 text-xs text-[#F5F5F0] hover:border-[#5C5C5C] disabled:opacity-50"
                  >
                    Replace Original
                  </button>
                  <button
                    type="button"
                    disabled={savingTrim}
                    onClick={() => void deleteClip(editingClip.id)}
                    className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-xs text-red-300 hover:bg-red-500/20 disabled:opacity-50"
                  >
                    Delete Entire Clip
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {clips.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
            {clips.map((clip) => {
              const selected = selectedIds.has(clip.id);
              return (
                <div
                  key={clip.id}
                  onClick={() => toggleSelect(clip.id)}
                  className={`group relative rounded-xl border cursor-pointer transition-all bg-[#101010] ${selected
                      ? "border-[#FFC800] ring-1 ring-[#FFC800]"
                      : "border-[#292929] hover:border-[#5C5C5C]"
                    }`}
                >
                  <div className="aspect-video bg-black relative overflow-hidden rounded-t-xl">
                    <img
                      src={`/api/insta/library/${clip.id}?thumb=1`}
                      alt={clip.name}
                      className="h-full w-full object-contain"
                    />
                    {typeof clip.qualityScore === "number" && (
                      <span
                        className={`absolute top-1.5 left-1.5 rounded px-1.5 py-0.5 text-[10px] font-mono font-semibold ${clip.qualityScore >= 75
                            ? "bg-emerald-500/90 text-black"
                            : clip.qualityScore >= 55
                              ? "bg-[#FFC800]/90 text-black"
                              : "bg-black/80 text-[#929292]"
                          }`}
                      >
                        ★ {clip.qualityScore}%{clip.sceneLabel ? ` · ${clip.sceneLabel}` : ""}
                      </span>
                    )}
                    <span className="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-mono text-[#F5F5F0]">
                      {fmtDur(clip.durationSeconds)}
                    </span>
                  </div>
                  <div className="p-2 space-y-1">
                    <div className="text-xs font-medium text-[#F5F5F0] truncate">{clip.name}</div>
                    <div className="flex items-center justify-between gap-1 text-[10px] text-[#5C5C5C]">
                      <span>{clip.width}×{clip.height}</span>
                      <div className="relative flex items-center gap-1">
                        {selected && (
                          <span className="rounded bg-[#FFC800]/15 px-1.5 py-0.5 text-[9px] font-semibold text-[#FFC800]">
                            {selectedOrder.includes(clip.id)
                              ? `#${selectedOrder.indexOf(clip.id) + 1}`
                              : "✓"}
                          </span>
                        )}
                        <button
                          type="button"
                          aria-label="Clip actions"
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenClipMenuId((prev) => (prev === clip.id ? null : clip.id));
                          }}
                          className="rounded px-1.5 py-0.5 text-xs font-bold text-[#929292] hover:bg-[#292929] hover:text-[#F5F5F0]"
                        >
                          ⋮
                        </button>
                        {openClipMenuId === clip.id && (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="absolute right-0 bottom-6 z-30 w-36 rounded-xl border border-[#292929] bg-[#161616] p-1 shadow-xl space-y-0.5"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setOpenClipMenuId(null);
                                toggleSelect(clip.id);
                              }}
                              className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[#F5F5F0] hover:bg-[#242424]"
                            >
                              {selected ? "Remove from Reel" : "+ Add to Reel"}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setOpenClipMenuId(null);
                                openClipEditor(clip);
                              }}
                              className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[#F5F5F0] hover:bg-[#242424]"
                            >
                              Edit / Trim
                            </button>
                            {clip.durationSeconds >= 12 && (
                              <button
                                type="button"
                                disabled={extractingId === clip.id}
                                onClick={() => {
                                  setOpenClipMenuId(null);
                                  void extractGoodClips({ clipId: clip.id });
                                }}
                                className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] text-[#FFC800] hover:bg-[#242424] disabled:opacity-40"
                              >
                                {extractingId === clip.id ? "Extracting…" : "✨ Extract"}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setOpenClipMenuId(null);
                                void deleteClip(clip.id);
                              }}
                              className="w-full rounded-lg px-2.5 py-1.5 text-left text-[11px] text-red-300 hover:bg-red-500/15"
                            >
                              Delete Clip
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* History */}
      {history.length > 0 && (
        <section className="rounded-2xl border border-[#292929] bg-[#191919] p-6 space-y-3">
          <h3 className="text-sm font-semibold text-[#F5F5F0]">Recent Insta Uploads</h3>
          <div className="space-y-2">
            {history.map((item) => (
              <div
                key={item.id}
                onClick={() => setJob(item)}
                className="flex items-center justify-between gap-3 rounded-xl border border-[#292929] bg-[#101010] px-4 py-2.5 cursor-pointer hover:border-[#5C5C5C]"
              >
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[#F5F5F0] truncate">
                    {item.exactTitle}
                  </div>
                  <div className="text-[11px] text-[#929292] truncate">
                    {item.detectedSong?.title
                      ? `♪ ${item.detectedSong.title}`
                      : item.reelUrl}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {item.status === "ready" && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setJob(item);
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      }}
                      className="rounded-lg border border-[#FFC800]/50 bg-[#FFC800]/10 px-2.5 py-1 text-[10px] font-medium text-[#FFC800] hover:bg-[#FFC800]/20"
                    >
                      Edit Title / Clips
                    </button>
                  )}
                  <span className="rounded-full bg-[#292929] px-2.5 py-0.5 text-[10px] font-mono text-[#FFC800]">
                    {item.status}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void deleteJob(item.id);
                    }}
                    className="text-xs text-[#5C5C5C] hover:text-red-400 px-1"
                  >
                    ✕
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Full-width Shot Duration + Dimension + Overall Clip Bucket Gallery Modal */}
      {visualPickerTarget && (
        <div
          onClick={() => !swappingShotKey && setVisualPickerTarget(null)}
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-6xl h-[90vh] overflow-hidden rounded-2xl border border-[#FFC800]/50 bg-[#141414] p-5 flex flex-col gap-4 shadow-2xl"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-[#FFC800]">
                  Edit Shot {visualPickerTarget.shotIndex + 1} · Pick Clip Window &amp; Duration
                </h3>
                <p className="text-[11px] text-[#929292]">
                  Click any clip below to preview it, scrub to the exact start window &amp; set duration, then click Save Shot.
                </p>
              </div>
              <button
                type="button"
                disabled={Boolean(swappingShotKey)}
                onClick={() => setVisualPickerTarget(null)}
                className="rounded-lg border border-[#292929] px-3 py-1 text-xs text-[#929292] hover:text-[#F5F5F0] disabled:opacity-40"
              >
                Close
              </button>
            </div>

            {(() => {
              const activeClip = clips.find((c) => c.id === pickerClipId) ?? null;
              const maxStart = activeClip
                ? Math.max(0, activeClip.durationSeconds - Math.min(pickerDuration, activeClip.durationSeconds))
                : 30;
              const clampedStart = Math.max(0, Math.min(pickerClipIn, maxStart));
              const endAt = activeClip
                ? Math.min(activeClip.durationSeconds, clampedStart + pickerDuration)
                : clampedStart + pickerDuration;
              return (
                <div className="rounded-xl border border-[#292929] bg-[#101010] p-3 grid grid-cols-1 md:grid-cols-12 gap-3 items-center text-xs shrink-0">
                  {activeClip ? (
                    <div className="md:col-span-4 aspect-video max-h-[160px] w-full rounded-lg overflow-hidden border border-[#292929] bg-black mx-auto">
                      <video
                        ref={pickerVideoRef}
                        key={activeClip.id}
                        src={`/api/insta/library/${activeClip.id}`}
                        controls
                        playsInline
                        preload="metadata"
                        onTimeUpdate={(e) => {
                          const cur = e.currentTarget.currentTime;
                          setPickerVideoTime(cur);
                          const stopAt = pickerStopAtRef.current;
                          if (stopAt !== null && cur >= stopAt) {
                            e.currentTarget.pause();
                            pickerStopAtRef.current = null;
                          }
                        }}
                        className="h-full w-full object-contain"
                      />
                    </div>
                  ) : null}

                  <div className={`${activeClip ? "md:col-span-8" : "md:col-span-12"} space-y-2.5`}>
                    {activeClip && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-[#F5F5F0] truncate">
                          {activeClip.name} ({fmtDur(activeClip.durationSeconds)})
                        </span>
                        <span className="font-mono text-[11px] text-[#FFC800]">
                          Window: {fmtClockInput(clampedStart)} – {fmtClockInput(endAt)} ({pickerDuration.toFixed(1)}s)
                        </span>
                      </div>
                    )}

                    {activeClip && (
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-mono text-[#929292]">
                          {fmtClockInput(clampedStart)}
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={Math.max(0.5, maxStart)}
                          step={0.1}
                          value={clampedStart}
                          onChange={(e) => {
                            const val = Math.round(Number(e.target.value) * 10) / 10;
                            setPickerClipIn(val);
                            if (pickerVideoRef.current) {
                              pickerVideoRef.current.currentTime = val;
                            }
                          }}
                          className="flex-1 accent-[#FFC800] cursor-pointer"
                        />
                        <span className="text-[10px] font-mono text-[#929292]">
                          {fmtDur(activeClip.durationSeconds)}
                        </span>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center gap-1">
                        <span className="text-[#929292] text-[11px]">Duration:</span>
                        {[1, 1.5, 2, 3, 4, 6].map((d) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setPickerDuration(d)}
                            className={`rounded-full px-2 py-0.5 text-[11px] border ${
                              Math.abs(pickerDuration - d) < 0.05
                                ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800] font-semibold"
                                : "border-[#292929] text-[#929292] hover:text-[#F5F5F0]"
                            }`}
                          >
                            {d}s
                          </button>
                        ))}
                        <input
                          type="number"
                          min={0.5}
                          max={15}
                          step={0.1}
                          value={pickerDuration}
                          onChange={(e) => setPickerDuration(Math.max(0.5, Number(e.target.value) || 1))}
                          className="w-14 rounded-lg border border-[#292929] bg-[#191919] px-1.5 py-0.5 text-center font-mono text-xs text-[#F5F5F0]"
                        />
                      </div>

                      <div className="flex items-center gap-1">
                        <span className="text-[#929292] text-[11px]">Start:</span>
                        <button
                          type="button"
                          onClick={() => {
                            const next = Math.max(0, Math.round((clampedStart - 0.5) * 10) / 10);
                            setPickerClipIn(next);
                            if (pickerVideoRef.current) pickerVideoRef.current.currentTime = next;
                          }}
                          className="rounded border border-[#292929] px-1.5 py-0.5 text-[11px] text-[#F5F5F0]"
                        >
                          -0.5s
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const next = Math.min(maxStart, Math.round((clampedStart + 0.5) * 10) / 10);
                            setPickerClipIn(next);
                            if (pickerVideoRef.current) pickerVideoRef.current.currentTime = next;
                          }}
                          className="rounded border border-[#292929] px-1.5 py-0.5 text-[11px] text-[#F5F5F0]"
                        >
                          +0.5s
                        </button>
                        {activeClip && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                const t = pickerVideoRef.current?.currentTime ?? pickerVideoTime;
                                setPickerClipIn(Math.max(0, Math.min(maxStart, Math.round(t * 10) / 10)));
                              }}
                              className="rounded border border-[#292929] px-2 py-0.5 text-[11px] text-[#FFC800] hover:border-[#FFC800]"
                            >
                              Use Player
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const v = pickerVideoRef.current;
                                if (!v) return;
                                pickerStopAtRef.current = clampedStart + pickerDuration;
                                v.currentTime = clampedStart;
                                void v.play().catch(() => undefined);
                              }}
                              className="rounded border border-[#FFC800]/50 bg-[#FFC800]/10 px-2 py-0.5 text-[11px] text-[#FFC800] hover:bg-[#FFC800]/20"
                            >
                              ▶ Preview
                            </button>
                          </>
                        )}
                      </div>

                      <select
                        value={pickerDimension}
                        onChange={(e) =>
                          setPickerDimension(e.target.value as "fit" | "fill" | "square" | "4x5")
                        }
                        className="rounded-lg border border-[#292929] bg-[#191919] px-2 py-1 text-xs text-[#F5F5F0]"
                      >
                        <option value="fit">Fit (Letterbox)</option>
                        <option value="fill">Full 9:16</option>
                        <option value="square">1:1 Square</option>
                        <option value="4x5">4:5 Portrait</option>
                      </select>

                      {pickerClipId && (
                        <button
                          type="button"
                          disabled={Boolean(swappingShotKey)}
                          onClick={() =>
                            void swapJobShot(
                              visualPickerTarget.jobId,
                              visualPickerTarget.shotIndex,
                              pickerClipId,
                              clampedStart,
                              pickerDimension,
                              pickerDuration,
                            )
                          }
                          className="ml-auto rounded-lg bg-[#FFC800] px-4 py-1.5 text-xs font-semibold text-black hover:bg-[#FFD633] disabled:opacity-50"
                        >
                          {swappingShotKey ? "Saving Shot…" : "Save Shot"}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={visualPickerSearch}
                onChange={(e) => setVisualPickerSearch(e.target.value)}
                placeholder="Search overall bucket by clip name, scene (nature, person, indoor, pov), or tag…"
                className="flex-1 min-w-[200px] rounded-lg border border-[#292929] bg-[#101010] px-3 py-1.5 text-xs text-[#F5F5F0] focus:border-[#FFC800] focus:outline-none"
              />
              {["", "person", "nature", "indoor", "pov"].map((sc) => (
                <button
                  key={sc || "all"}
                  type="button"
                  onClick={() => setVisualPickerSearch(sc)}
                  className={`rounded-full px-2.5 py-1 text-[11px] border ${
                    visualPickerSearch.toLowerCase() === sc
                      ? "border-[#FFC800] bg-[#FFC800]/15 text-[#FFC800]"
                      : "border-[#292929] text-[#929292] hover:text-[#F5F5F0]"
                  }`}
                >
                  {sc ? sc : "All"}
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                {clips
                  .filter((c) => {
                    const q = visualPickerSearch.trim().toLowerCase();
                    if (!q) return true;
                    return `${c.name} ${c.sceneLabel ?? ""} ${c.tags.join(" ")}`
                      .toLowerCase()
                      .includes(q);
                  })
                  .map((c) => {
                    const isCurrent = c.id === pickerClipId;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        disabled={Boolean(swappingShotKey)}
                        onClick={() => {
                          setPickerClipId(c.id);
                          setPickerClipIn(0);
                          pickerStopAtRef.current = null;
                        }}
                        className={`w-full rounded-xl border overflow-hidden text-left transition-all disabled:opacity-40 ${
                          isCurrent
                            ? "border-[#FFC800] bg-[#FFC800]/10 ring-1 ring-[#FFC800]"
                            : "border-[#292929] bg-[#191919] hover:border-[#FFC800]"
                        }`}
                      >
                        <div className="aspect-video bg-black relative">
                          <img
                            src={`/api/insta/library/${c.id}?thumb=1`}
                            alt={c.name}
                            className="h-full w-full object-contain"
                          />
                          {typeof c.qualityScore === "number" && (
                            <span className="absolute top-1.5 left-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-mono text-[#FFC800]">
                              ★ {c.qualityScore}%{c.sceneLabel ? ` · ${c.sceneLabel}` : ""}
                            </span>
                          )}
                          <span className="absolute bottom-1.5 right-1.5 rounded bg-black/80 px-1.5 py-0.5 text-[10px] font-mono text-[#F5F5F0]">
                            {fmtDur(c.durationSeconds)}
                          </span>
                        </div>
                        <div className="px-2 py-1.5 text-xs text-[#F5F5F0] truncate">
                          {c.name}
                        </div>
                      </button>
                    );
                  })}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
