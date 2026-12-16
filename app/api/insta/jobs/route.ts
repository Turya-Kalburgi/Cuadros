import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import { normalizeVideoUrl } from "@/lib/ingest";
import { instaLibrary } from "@/lib/library";
import { getRecentUsedClipCounts, runInstaUploadJob } from "@/lib/insta-upload";
import {
  ensureInstaUploadDirs,
  instaUploadMetaPath,
  instaUploadRoot,
  readJson,
  writeJson,
} from "@/lib/paths";
import type { InstaColorGrade, InstaUploadJobMeta } from "@/lib/types";

const VALID_GRADES = new Set<InstaColorGrade>([
  "natural",
  "match-reel",
  "cinematic-warm",
  "crisp-editorial",
  "moody-film",
  "vibrant-clean",
]);

export async function GET() {
  try {
    await fs.mkdir(instaUploadRoot(), { recursive: true });
    const entries = await fs.readdir(instaUploadRoot(), { withFileTypes: true });
    const jobs: InstaUploadJobMeta[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const meta = await readJson<InstaUploadJobMeta>(instaUploadMetaPath(ent.name));
      if (meta) jobs.push(meta);
    }
    jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return NextResponse.json({ jobs: jobs.slice(0, 20) });
  } catch {
    return NextResponse.json({ jobs: [] });
  }
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as {
    reelUrl?: string;
    clipIds?: string[];
    youtubeUrls?: string[];
    colorGrade?: string;
    titleMode?: string;
    titleOverride?: string;
    audioMode?: string;
    useSelectedSequence?: boolean;
    fixedClipDuration?: number;
    titleTiming?: "till-end" | "sync-captions";
  } | null;

  const reelUrl = normalizeVideoUrl(body?.reelUrl ?? "");
  if (!reelUrl) {
    return NextResponse.json(
      { error: "Paste a valid Instagram reel link (https://…)." },
      { status: 400 },
    );
  }

  const youtubeUrls = Array.isArray(body?.youtubeUrls)
    ? Array.from(
        new Set(
          body.youtubeUrls
            .map((u) => (typeof u === "string" ? normalizeVideoUrl(u) : null))
            .filter((u): u is string => Boolean(u)),
        ),
      ).slice(0, 8)
    : [];

  const allClips = await instaLibrary.listClips();
  const clipById = new Map(allClips.map((c) => [c.id, c]));
  const requestedIds = Array.isArray(body?.clipIds)
    ? body.clipIds.filter((id): id is string => typeof id === "string")
    : [];
  const selectedClips =
    requestedIds.length > 0
      ? requestedIds
          .map((cid) => clipById.get(cid))
          .filter((c): c is (typeof allClips)[number] => Boolean(c))
      : allClips;
  const useSelectedSequence = Boolean(body?.useSelectedSequence) && requestedIds.length > 0;
  const fixedClipDuration =
    typeof body?.fixedClipDuration === "number" &&
    Number.isFinite(body.fixedClipDuration) &&
    body.fixedClipDuration >= 0.8 &&
    body.fixedClipDuration <= 15
      ? Math.round(body.fixedClipDuration * 10) / 10
      : undefined;
  const titleTiming = body?.titleTiming === "sync-captions" ? "sync-captions" : "till-end";

  const clipPaths = new Map<string, string>();
  const remoteClips: typeof selectedClips = [];
  for (const clip of selectedClips) {
    const p = await instaLibrary.clipFilePath(clip);
    if (p) {
      clipPaths.set(clip.id, p);
    } else if (clip.cdnUrl) {
      remoteClips.push(clip);
    }
  }
  const usableClips = selectedClips.filter((c) => clipPaths.has(c.id) || Boolean(c.cdnUrl));
  if (usableClips.length === 0 && youtubeUrls.length === 0) {
    return NextResponse.json(
      { error: "Upload at least one clip to your Insta Upload Library or paste YouTube video links." },
      { status: 400 },
    );
  }

  const colorGrade: InstaColorGrade = VALID_GRADES.has(body?.colorGrade as InstaColorGrade)
    ? (body?.colorGrade as InstaColorGrade)
    : "match-reel";
  const titleOverride = typeof body?.titleOverride === "string" ? body.titleOverride.trim() : "";
  const titleMode = body?.titleMode === "custom" && titleOverride ? "custom" : "as-in-reel";
  const audioMode =
    body?.audioMode === "both"
      ? "both"
      : body?.audioMode === "match-footage"
        ? "match-footage"
        : "exact-reel-audio";

  const id = randomUUID();
  const now = new Date().toISOString();
  const initialMeta: InstaUploadJobMeta = {
    id,
    status: "downloading",
    progress: 5,
    detail: "Starting Insta Upload job…",
    error: null,
    reelUrl,
    reelTitle: null,
    titleMode,
    exactTitle: titleMode === "custom" ? titleOverride : "Reading title from reel…",
    detectedSong: null,
    colorGrade,
    clipIds: usableClips.map((c) => c.id),
    youtubeUrls,
    shots: [],
    result: null,
    createdAt: now,
    updatedAt: now,
  };

  await ensureInstaUploadDirs(id);
  await writeJson(instaUploadMetaPath(id), initialMeta);

  void (async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      for (const clip of remoteClips) {
        const resolved = await instaLibrary.ensureLocalClipFile(clip);
        if (resolved) {
          clipPaths.set(clip.id, resolved.filePath);
          cleanups.push(resolved.cleanup);
        }
      }
      const penalizeClipIds = await getRecentUsedClipCounts(12);
      await runInstaUploadJob({
        id,
        reelUrl,
        clips: usableClips,
        clipPaths,
        youtubeUrls,
        colorGrade,
        titleMode,
        titleOverride: titleMode === "custom" ? titleOverride : undefined,
        audioMode,
        initialMeta,
        penalizeClipIds,
        useSelectedSequence,
        fixedClipDuration,
        titleTiming,
      });
    } finally {
      await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
    }
  })();

  return NextResponse.json({ job: initialMeta }, { status: 202 });
}
