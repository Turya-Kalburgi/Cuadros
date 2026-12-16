import { execFile } from "child_process";
import { promises as fs } from "fs";
import path from "path";
import { promisify } from "util";
import { resolveFfmpeg } from "./binaries";
import { downloadVideoToDir } from "./ingest";
import { clipFileNameFor, instaLibrary, newLibraryId } from "./library";
import { probeMedia } from "./media";
import { STORAGE_ROOT, PROJECT_ROOT, instaYtCacheDir, instaYtCacheMetaPath, readJson, writeJson } from "./paths";
import type { InstaYtTimelineFrame, InstaYtTimelineMeta, LibraryClip } from "./types";

const execFileAsync = promisify(execFile);

function extractYoutubeId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.includes("youtu.be")) {
      const id = u.pathname.replace(/^\//, "").split("/")[0];
      return id || null;
    }
    const v = u.searchParams.get("v");
    if (v) return v;
    const parts = u.pathname.split("/").filter(Boolean);
    const idx = parts.findIndex((p) => p === "shorts" || p === "embed");
    if (idx >= 0 && parts[idx + 1]) return parts[idx + 1];
  } catch {
    /* ignore */
  }
  return null;
}

export async function findCachedTimeline(url: string): Promise<{
  timeline: InstaYtTimelineMeta;
  sourceFile: string | null;
} | null> {
  const root = path.join(STORAGE_ROOT, "insta-yt-cache");
  const targetId = extractYoutubeId(url);
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const meta = await readJson<InstaYtTimelineMeta>(instaYtCacheMetaPath(ent.name));
      if (!meta) continue;
      const sameUrl =
        meta.url === url || (targetId !== null && extractYoutubeId(meta.url) === targetId);
      if (!sameUrl) continue;
      const sourceFile = await findTimelineSourceFile(ent.name);
      if (sourceFile) return { timeline: meta, sourceFile };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function reextractCachedTimeline(
  timeline: InstaYtTimelineMeta,
  sourceFile: string,
): Promise<void> {
  const dir = instaYtCacheDir(timeline.id);
  const framesDir = path.join(dir, "frames");
  const metaPath = instaYtCacheMetaPath(timeline.id);
  await fs.rm(framesDir, { recursive: true, force: true }).catch(() => undefined);
  await fs.mkdir(framesDir, { recursive: true });

  const save = async (patch: Partial<InstaYtTimelineMeta>) => {
    Object.assign(timeline, patch, { updatedAt: new Date().toISOString() });
    await writeJson(metaPath, timeline);
  };

  try {
    await save({
      status: "extracting",
      progress: 70,
      detail: "Scanning cached video for every new scene & frame…",
    });
    const { stdout } = await execFileAsync(
      "python3",
      [path.join(PROJECT_ROOT, "lib", "extract_yt_scenes.py"), sourceFile, framesDir],
      { timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as { frames?: InstaYtTimelineFrame[] };
    const frames = parsed.frames ?? [];
    if (frames.length === 0) throw new Error("Could not extract timeline frames.");
    await save({
      status: "ready",
      progress: 100,
      detail: `Timeline ready (${frames.length} scenes/frames)`,
      frames,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to extract timeline frames.";
    await save({ status: "error", detail: msg, error: msg });
  }
}

function fmtClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export async function runInstaYtTimelineJob(
  id: string,
  url: string,
  initialMeta: InstaYtTimelineMeta,
): Promise<void> {
  const dir = instaYtCacheDir(id);
  const framesDir = path.join(dir, "frames");
  const metaPath = instaYtCacheMetaPath(id);
  await fs.mkdir(framesDir, { recursive: true });

  let meta: InstaYtTimelineMeta = { ...initialMeta };
  const save = async (patch: Partial<InstaYtTimelineMeta>) => {
    meta = { ...meta, ...patch, updatedAt: new Date().toISOString() };
    await writeJson(metaPath, meta);
  };

  try {
    await save({
      status: "downloading",
      progress: 8,
      detail: "Downloading YouTube video…",
    });

    const dl = await downloadVideoToDir(
      url,
      dir,
      (pct) => {
        void save({ progress: Math.min(65, 8 + Math.round(pct * 0.57)) });
      },
      "source",
      2160,
    );

    const probe = await probeMedia(dl.filePath);
    const dur = Math.max(1, probe.durationSeconds);

    await save({
      status: "extracting",
      progress: 70,
      title: dl.title ?? "YouTube Video",
      durationSeconds: Math.round(dur * 100) / 100,
      detail: "Scanning entire video for every new scene & frame…",
    });

    const { stdout } = await execFileAsync(
      "python3",
      [path.join(PROJECT_ROOT, "lib", "extract_yt_scenes.py"), dl.filePath, framesDir],
      { timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as { frames?: InstaYtTimelineFrame[] };
    const frames = parsed.frames ?? [];

    if (frames.length === 0) {
      throw new Error("Could not extract any timeline frames from this video.");
    }

    await save({
      status: "ready",
      progress: 100,
      detail: `Timeline ready (${frames.length} scenes/frames)`,
      frames,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to load YouTube timeline.";
    await save({ status: "error", detail: msg, error: msg });
  }
}

export async function findTimelineSourceFile(timelineId: string): Promise<string | null> {
  const dir = instaYtCacheDir(timelineId);
  try {
    const entries = await fs.readdir(dir);
    const match = entries.find((e) => e.startsWith("source.") && !e.endsWith(".part"));
    return match ? path.join(dir, match) : null;
  } catch {
    return null;
  }
}

export async function saveTimelineClipsToLibrary(opts: {
  timelineId: string;
  selections: Array<{ start: number; end: number }>;
}): Promise<LibraryClip[]> {
  const { timelineId, selections } = opts;
  const meta = await readJson<InstaYtTimelineMeta>(instaYtCacheMetaPath(timelineId));
  if (!meta || meta.status !== "ready") {
    throw new Error("YouTube timeline is not ready yet.");
  }
  const sourceFile = await findTimelineSourceFile(timelineId);
  if (!sourceFile) {
    throw new Error("Source YouTube video file is missing.");
  }
  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) throw new Error("FFmpeg not found.");

  const baseTitle = (meta.title || "YouTube Clip").replace(/[^\w\s.-]/g, "").trim().slice(0, 36) || "YouTube Clip";
  const saved: LibraryClip[] = [];

  for (const sel of selections) {
    const start = Math.max(0, Math.min(sel.start, Math.max(0, meta.durationSeconds - 1)));
    const dur = Math.max(1, Math.min(60, sel.end - start, meta.durationSeconds - start));
    const clipId = newLibraryId();
    const originalName = `${baseTitle} @ ${fmtClock(start)}.mp4`;
    const fileName = clipFileNameFor(clipId, originalName);
    const clipDir = instaLibrary.clipDir(clipId);
    await fs.mkdir(clipDir, { recursive: true });
    const outPath = path.join(clipDir, fileName);

    try {
      await execFileAsync(
        ffmpeg,
        [
          "-y",
          "-ss",
          start.toFixed(2),
          "-t",
          dur.toFixed(2),
          "-i",
          sourceFile,
          "-c:v",
          "libx264",
          "-preset",
          "fast",
          "-crf",
          "16",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          "160k",
          "-movflags",
          "+faststart",
          outPath,
        ],
        { maxBuffer: 64 * 1024 * 1024 },
      );
      const clip = await instaLibrary.addClip({
        id: clipId,
        filePath: outPath,
        originalName,
        tags: ["youtube"],
      });
      saved.push(clip);
    } catch (err) {
      await fs.rm(clipDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  return saved;
}
