import { createWriteStream, promises as fs } from "fs";
import os from "os";
import path from "path";
import { randomUUID } from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import {
  bunnyConfigured,
  bunnyUrlForFile,
  deleteFromBunny,
  storageApiConfigured,
  uploadToBunny,
} from "./bunny";
import {
  instaLibraryDir,
  libraryDir,
  readJson,
  writeJson,
} from "./paths";
import { probeMedia } from "./media";
import { extractMeanColor } from "./recreate-helpers";
import type { LibraryClip } from "./types";

const ALLOWED_EXTENSIONS = new Set(["mp4", "mov", "m4v", "webm", "mkv"]);
export const MAX_LIBRARY_CLIP_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

export function newLibraryId(): string {
  return randomUUID();
}

export function sanitizeFileName(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._ -]/g, "").trim();
  return base || "clip.mp4";
}

export function clipFileNameFor(clipId: string, originalName: string): string {
  const ext = path.extname(originalName).slice(1).toLowerCase();
  const safeExt = ALLOWED_EXTENSIONS.has(ext) ? ext : "mp4";
  return `${clipId}.${safeExt}`;
}

export function createClipLibrary(getRootDir: () => string) {
  const clipDir = (clipId: string) => path.join(getRootDir(), clipId);
  const indexPath = () => path.join(getRootDir(), "index.json");

  let indexWriteQueue: Promise<unknown> = Promise.resolve();

  async function loadIndex(): Promise<LibraryClip[]> {
    const index = await readJson<LibraryClip[]>(indexPath());
    if (!index || !Array.isArray(index)) return [];
    return index;
  }

  async function withLock<T>(fn: (clips: LibraryClip[]) => Promise<T>): Promise<T> {
    const run = indexWriteQueue.then(async () => fn(await loadIndex()));
    indexWriteQueue = run.catch(() => undefined);
    return run;
  }

  async function saveIndex(clips: LibraryClip[]): Promise<void> {
    await fs.mkdir(getRootDir(), { recursive: true });
    await writeJson(indexPath(), clips);
  }

  async function listClips(): Promise<LibraryClip[]> {
    const clips = await loadIndex();
    clips.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return clips;
  }

  async function getClip(id: string): Promise<LibraryClip | null> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
    const clips = await loadIndex();
    return clips.find((c) => c.id === id) ?? null;
  }

  async function clipFilePath(clip: LibraryClip): Promise<string | null> {
    const dir = clipDir(clip.id);
    try {
      const entries = await fs.readdir(dir);
      const file = entries.find((e) => e !== "thumb.jpg" && !e.endsWith(".json"));
      return file ? path.join(dir, file) : null;
    } catch {
      return null;
    }
  }

  async function finalizeClip(opts: {
    id: string;
    filePath: string;
    originalName: string;
    tags: string[];
  }): Promise<LibraryClip> {
    const probe = await probeMedia(opts.filePath);
    const meanColor = await extractMeanColor(opts.filePath, probe.durationSeconds / 2).catch(
      () => null,
    );

    const clip: LibraryClip = {
      id: opts.id,
      name: sanitizeFileName(opts.originalName),
      fileName: path.basename(opts.filePath),
      durationSeconds: probe.durationSeconds,
      width: probe.width,
      height: probe.height,
      hasAudio: probe.hasAudio,
      createdAt: new Date().toISOString(),
      tags: opts.tags.map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 12),
      meanColor,
    };

    const thumbPath = path.join(clipDir(opts.id), "thumb.jpg");
    try {
      const { generateClipThumbnail } = await import("./media");
      await generateClipThumbnail(opts.filePath, thumbPath);
    } catch {
      /* thumbnail is best-effort */
    }

    if (bunnyConfigured()) {
      const cdnUrl = await uploadToBunny(opts.filePath).catch(() => null);
      if (cdnUrl) {
        clip.cdnUrl = cdnUrl;
        if (process.env.BUNNY_DELETE_LOCAL !== "false") {
          await fs.unlink(opts.filePath).catch(() => undefined);
        }
      }
      const thumbExists = await fs
        .access(thumbPath)
        .then(() => true)
        .catch(() => false);
      if (thumbExists) {
        const thumbUrl = await uploadToBunny(thumbPath).catch(() => null);
        if (thumbUrl) clip.thumbUrl = thumbUrl;
      }
    }

    return withLock(async (index) => {
      index.push(clip);
      await saveIndex(index);
      return clip;
    });
  }

  async function addClip(opts: {
    id: string;
    filePath: string;
    originalName: string;
    tags?: string[];
  }): Promise<LibraryClip> {
    await fs.mkdir(getRootDir(), { recursive: true });
    await fs.mkdir(path.dirname(opts.filePath), { recursive: true });
    return finalizeClip({
      id: opts.id,
      filePath: opts.filePath,
      originalName: opts.originalName,
      tags: opts.tags ?? [],
    });
  }

  async function updateClipTags(id: string, tags: string[]): Promise<LibraryClip | null> {
    return withLock(async (index) => {
      const clip = index.find((c) => c.id === id);
      if (!clip) return null;
      clip.tags = tags.map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 12);
      await saveIndex(index);
      return clip;
    });
  }

  async function updateClipScores(
    updates: Array<{ id: string; qualityScore: number; sceneLabel: string; tags: string[] }>,
  ): Promise<LibraryClip[]> {
    const map = new Map(updates.map((u) => [u.id, u]));
    return withLock(async (index) => {
      for (const clip of index) {
        const u = map.get(clip.id);
        if (!u) continue;
        clip.qualityScore = u.qualityScore;
        clip.sceneLabel = u.sceneLabel;
        clip.tags = Array.from(new Set([...clip.tags, ...u.tags])).slice(0, 12);
      }
      await saveIndex(index);
      return [...index].sort(
        (a, b) => (b.qualityScore ?? -1) - (a.qualityScore ?? -1) || b.createdAt.localeCompare(a.createdAt),
      );
    });
  }

  async function deleteClip(id: string): Promise<boolean> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
    const removed = await withLock(async (index) => {
      const found = index.find((c) => c.id === id) ?? null;
      if (!found) return null;
      await saveIndex(index.filter((c) => c.id !== id));
      return found;
    });
    if (removed) {
      await fs.rm(clipDir(id), { recursive: true, force: true }).catch(() => undefined);
      if (storageApiConfigured()) {
        void Promise.all([
          deleteFromBunny(path.join(clipDir(id), removed.fileName)).catch(() => false),
          deleteFromBunny(path.join(clipDir(id), "thumb.jpg")).catch(() => false),
        ]);
      }
    }
    return Boolean(removed);
  }

  async function ensureLocalClipFile(
    clip: LibraryClip,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> } | null> {
    const localPath = await clipFilePath(clip);
    if (localPath) {
      return { filePath: localPath, cleanup: async () => {} };
    }
    if (!clip.cdnUrl) return null;
    const ext = path.extname(clip.fileName) || ".mp4";
    const tmpPath = path.join(os.tmpdir(), `cuadros-bunny-${clip.id}-${Date.now()}${ext}`);
    const res = await fetch(clip.cdnUrl);
    if (!res.ok || !res.body) {
      throw new Error(`Failed to fetch clip from Bunny CDN (${res.status}).`);
    }
    await pipeline(
      Readable.fromWeb(res.body as import("stream/web").ReadableStream),
      createWriteStream(tmpPath),
    );
    return {
      filePath: tmpPath,
      cleanup: async () => {
        await fs.unlink(tmpPath).catch(() => undefined);
      },
    };
  }

  async function syncAllToBunny(opts?: { removeLocal?: boolean }): Promise<{
    uploaded: number;
    skipped: number;
    failed: number;
    clips: LibraryClip[];
  }> {
    if (!bunnyConfigured()) {
      throw new Error("Bunny is not configured.");
    }
    const removeLocal = opts?.removeLocal !== false && process.env.BUNNY_DELETE_LOCAL !== "false";
    const clips = await loadIndex();
    let uploaded = 0;
    let skipped = 0;
    let failed = 0;
    const updates = new Map<string, { cdnUrl?: string; thumbUrl?: string }>();

    for (const clip of clips) {
      const localVideo = await clipFilePath(clip);
      const thumbPath = path.join(clipDir(clip.id), "thumb.jpg");
      const thumbExists = await fs
        .access(thumbPath)
        .then(() => true)
        .catch(() => false);

      if (!localVideo && !clip.cdnUrl) {
        const expectedUrl = bunnyUrlForFile(path.join(clipDir(clip.id), clip.fileName));
        const headOk = await fetch(expectedUrl, { method: "HEAD" })
          .then((r) => r.ok)
          .catch(() => false);
        if (headOk) {
          updates.set(clip.id, {
            cdnUrl: expectedUrl,
            thumbUrl: clip.thumbUrl ?? (thumbExists ? await uploadToBunny(thumbPath).catch(() => undefined) ?? undefined : undefined),
          });
          skipped += 1;
          continue;
        }
      }

      if (!localVideo && clip.cdnUrl) {
        skipped += 1;
        continue;
      }

      let nextCdnUrl = clip.cdnUrl;
      let nextThumbUrl = clip.thumbUrl;

      if (localVideo) {
        const url = await uploadToBunny(localVideo).catch(() => null);
        if (url) {
          nextCdnUrl = url;
          uploaded += 1;
          if (removeLocal) {
            await fs.unlink(localVideo).catch(() => undefined);
          }
        } else {
          failed += 1;
        }
      }

      if (thumbExists && !nextThumbUrl) {
        const tUrl = await uploadToBunny(thumbPath).catch(() => null);
        if (tUrl) nextThumbUrl = tUrl;
      }

      if (nextCdnUrl !== clip.cdnUrl || nextThumbUrl !== clip.thumbUrl) {
        updates.set(clip.id, { cdnUrl: nextCdnUrl, thumbUrl: nextThumbUrl });
      }
    }

    const updatedClips = await withLock(async (index) => {
      for (const c of index) {
        const u = updates.get(c.id);
        if (!u) continue;
        if (u.cdnUrl) c.cdnUrl = u.cdnUrl;
        if (u.thumbUrl) c.thumbUrl = u.thumbUrl;
      }
      await saveIndex(index);
      return [...index].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    });

    return { uploaded, skipped, failed, clips: updatedClips };
  }

  let autoSyncPromise: Promise<void> | null = null;
  function triggerAutoSyncToBunny(): boolean {
    if (!bunnyConfigured() || autoSyncPromise) return false;
    autoSyncPromise = (async () => {
      const clips = await loadIndex();
      let needsSync = false;
      for (const c of clips) {
        if (!c.cdnUrl || (await clipFilePath(c)) !== null) {
          needsSync = true;
          break;
        }
      }
      if (needsSync) {
        await syncAllToBunny({ removeLocal: true }).catch(() => undefined);
      }
    })().finally(() => {
      autoSyncPromise = null;
    });
    return true;
  }

  async function getClipsByIds(ids: string[]): Promise<LibraryClip[]> {
    const index = await loadIndex();
    const map = new Map(index.map((c) => [c.id, c]));
    return ids.map((id) => map.get(id)).filter((c): c is LibraryClip => Boolean(c));
  }

  return {
    clipDir,
    loadIndex,
    listClips,
    getClip,
    clipFilePath,
    addClip,
    finalizeClip,
    updateClipTags,
    updateClipScores,
    deleteClip,
    ensureLocalClipFile,
    syncAllToBunny,
    triggerAutoSyncToBunny,
    getClipsByIds,
  };
}

const defaultLibrary = createClipLibrary(libraryDir);
export const instaLibrary = createClipLibrary(instaLibraryDir);

export const loadLibraryIndex = defaultLibrary.loadIndex;
export const listLibraryClips = defaultLibrary.listClips;
export const getLibraryClip = defaultLibrary.getClip;
export const libraryClipFilePath = defaultLibrary.clipFilePath;
export const addLibraryClip = defaultLibrary.addClip;
export const finalizeLibraryClip = defaultLibrary.finalizeClip;
export const updateLibraryClipTags = defaultLibrary.updateClipTags;
export const deleteLibraryClip = defaultLibrary.deleteClip;
export const getClipsByIds = defaultLibrary.getClipsByIds;
