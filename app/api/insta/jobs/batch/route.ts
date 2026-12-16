import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getRecentUsedClipCounts, runInstaUploadJob } from "@/lib/insta-upload";
import { instaLibrary } from "@/lib/library";
import { ensureInstaUploadDirs, instaUploadMetaPath, writeJson } from "@/lib/paths";
import type { InstaColorGrade, InstaUploadJobMeta } from "@/lib/types";

const VALID_GRADES = new Set<InstaColorGrade>([
  "natural",
  "match-reel",
  "cinematic-warm",
  "crisp-editorial",
  "moody-film",
  "vibrant-clean",
]);

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as {
    reelUrls?: unknown;
    clipIds?: unknown;
    youtubeUrls?: unknown;
    colorGrade?: unknown;
    titleMode?: unknown;
    titleOverride?: unknown;
    audioMode?: unknown;
    avoidRepeatAcrossBatch?: unknown;
  } | null;

  const rawUrls = Array.isArray(body?.reelUrls)
    ? body.reelUrls.filter((u): u is string => typeof u === "string")
    : [];
  const reelUrls = Array.from(
    new Set(
      rawUrls
        .map((u) => u.trim())
        .filter((u) => {
          try {
            const parsed = new URL(u);
            return parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            return false;
          }
        }),
    ),
  ).slice(0, 25);

  if (reelUrls.length === 0) {
    return NextResponse.json(
      { error: "Provide at least one valid Instagram reel URL." },
      { status: 400 },
    );
  }

  const youtubeUrls = Array.isArray(body?.youtubeUrls)
    ? Array.from(
        new Set(
          body.youtubeUrls
            .filter((u): u is string => typeof u === "string")
            .map((u) => {
              try {
                const parsed = new URL(u.trim());
                return parsed.protocol === "http:" || parsed.protocol === "https:"
                  ? parsed.toString()
                  : null;
              } catch {
                return null;
              }
            })
            .filter((u): u is string => Boolean(u)),
        ),
      ).slice(0, 8)
    : [];

  const allClips = await instaLibrary.listClips();
  const requestedIds = Array.isArray(body?.clipIds)
    ? body.clipIds.filter((id): id is string => typeof id === "string")
    : [];
  const selectedClips =
    requestedIds.length > 0
      ? allClips.filter((c) => requestedIds.includes(c.id))
      : allClips;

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
  const avoidRepeatAcrossBatch = body?.avoidRepeatAcrossBatch !== false;

  const now = new Date().toISOString();
  const entries: Array<{ reelUrl: string; initialMeta: InstaUploadJobMeta }> = [];

  for (let i = 0; i < reelUrls.length; i++) {
    const id = randomUUID();
    const initialMeta: InstaUploadJobMeta = {
      id,
      status: "downloading",
      progress: 5,
      detail: `Queued in batch (${i + 1}/${reelUrls.length})…`,
      error: null,
      reelUrl: reelUrls[i],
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
    entries.push({ reelUrl: reelUrls[i], initialMeta });
  }

  void (async () => {
    const cleanups: Array<() => Promise<void>> = [];
    try {
      // Download each remote Bunny clip once for the entire batch (concurrency 4)
      let downloaded = 0;
      const totalRemote = remoteClips.length;
      if (totalRemote > 0) {
        const firstMeta = entries[0]?.initialMeta;
        if (firstMeta) {
          await writeJson(instaUploadMetaPath(firstMeta.id), {
            ...firstMeta,
            detail: `Fetching ${totalRemote} library clips from Bunny once for batch…`,
            updatedAt: new Date().toISOString(),
          });
        }
        const queue = [...remoteClips];
        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
          while (queue.length > 0) {
            const clip = queue.shift();
            if (!clip) break;
            const resolved = await instaLibrary.ensureLocalClipFile(clip).catch(() => null);
            if (resolved) {
              clipPaths.set(clip.id, resolved.filePath);
              cleanups.push(resolved.cleanup);
            }
            downloaded += 1;
            if (firstMeta && (downloaded % 4 === 0 || downloaded === totalRemote)) {
              await writeJson(instaUploadMetaPath(firstMeta.id), {
                ...firstMeta,
                progress: Math.min(18, 5 + Math.round((downloaded / totalRemote) * 13)),
                detail: `Fetched ${downloaded}/${totalRemote} Bunny clips for batch…`,
                updatedAt: new Date().toISOString(),
              }).catch(() => undefined);
            }
          }
        });
        await Promise.all(workers);
      }

      const penalizeClipIds = avoidRepeatAcrossBatch
        ? await getRecentUsedClipCounts(12)
        : {};
      for (const entry of entries) {
        const finalMeta = await runInstaUploadJob({
          id: entry.initialMeta.id,
          reelUrl: entry.reelUrl,
          clips: usableClips,
          clipPaths,
          youtubeUrls,
          colorGrade,
          titleMode,
          titleOverride: titleMode === "custom" ? titleOverride : undefined,
          audioMode,
          initialMeta: entry.initialMeta,
          penalizeClipIds: avoidRepeatAcrossBatch ? { ...penalizeClipIds } : undefined,
        });

        if (avoidRepeatAcrossBatch && finalMeta.status === "ready") {
          const usedInReel = new Set(
            finalMeta.shots.map((s) => s.clipId).filter((cid): cid is string => Boolean(cid)),
          );
          for (const cid of usedInReel) {
            penalizeClipIds[cid] = (penalizeClipIds[cid] ?? 0) + 1;
          }
        }
      }
    } finally {
      await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
    }
  })();

  return NextResponse.json({ jobs: entries.map((e) => e.initialMeta) }, { status: 202 });
}
