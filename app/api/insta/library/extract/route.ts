import { execFile } from "child_process";
import { promises as fs } from "fs";
import path from "path";
import { promisify } from "util";
import { NextRequest, NextResponse } from "next/server";
import { resolveFfmpeg } from "@/lib/binaries";
import { findTimelineSourceFile } from "@/lib/insta-yt-timeline";
import { clipFileNameFor, instaLibrary, newLibraryId } from "@/lib/library";
import { PROJECT_ROOT, instaYtCacheMetaPath, readJson } from "@/lib/paths";
import type { InstaYtTimelineMeta, LibraryClip } from "@/lib/types";

const execFileAsync = promisify(execFile);

function fmtClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as {
    clipId?: string;
    timelineId?: string;
    maxClips?: number;
    clipDuration?: number;
  } | null;

  const maxClips = Math.max(2, Math.min(15, Number(body?.maxClips ?? 10)));
  const clipDuration = Math.max(2, Math.min(10, Number(body?.clipDuration ?? 4)));

  let sourcePath: string | null = null;
  let cleanupSource: (() => Promise<void>) | null = null;
  let baseTitle = "Highlight";

  if (typeof body?.clipId === "string" && /^[0-9a-f-]{36}$/i.test(body.clipId)) {
    const clip = await instaLibrary.getClip(body.clipId);
    if (!clip) return NextResponse.json({ error: "Source clip not found." }, { status: 404 });
    const resolved = await instaLibrary.ensureLocalClipFile(clip);
    sourcePath = resolved?.filePath ?? null;
    cleanupSource = resolved?.cleanup ?? null;
    baseTitle = clip.name.replace(/\.[^.]+$/, "").slice(0, 32) || "Highlight";
  } else if (typeof body?.timelineId === "string" && /^[0-9a-f-]{36}$/i.test(body.timelineId)) {
    const meta = await readJson<InstaYtTimelineMeta>(instaYtCacheMetaPath(body.timelineId));
    sourcePath = await findTimelineSourceFile(body.timelineId);
    baseTitle = (meta?.title || "YouTube").replace(/[^\w\s.-]/g, "").trim().slice(0, 32) || "YouTube";
  }

  if (!sourcePath) {
    return NextResponse.json({ error: "Provide a valid clipId or timelineId." }, { status: 400 });
  }

  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) {
    return NextResponse.json({ error: "FFmpeg not found." }, { status: 500 });
  }

  try {
    const { stdout } = await execFileAsync(
      "python3",
      [
        path.join(PROJECT_ROOT, "lib", "extract_good_clips.py"),
        sourcePath,
        String(maxClips),
        String(clipDuration),
      ],
      { timeout: 180000, maxBuffer: 16 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      highlights?: Array<{ start: number; end: number; energy: string; theme: string }>;
    };
    const highlights = parsed.highlights ?? [];
    if (highlights.length === 0) {
      return NextResponse.json(
        { error: "No clean highlight clips could be extracted from this source." },
        { status: 400 },
      );
    }

    const created: LibraryClip[] = [];
    for (const h of highlights) {
      const dur = Math.max(1.5, h.end - h.start);
      const id = newLibraryId();
      const originalName = `${baseTitle} [${h.energy}] @ ${fmtClock(h.start)}.mp4`;
      const fileName = clipFileNameFor(id, originalName);
      const clipDir = instaLibrary.clipDir(id);
      await fs.mkdir(clipDir, { recursive: true });
      const outPath = path.join(clipDir, fileName);

      try {
        await execFileAsync(
          ffmpeg,
          [
            "-y",
            "-ss",
            h.start.toFixed(2),
            "-t",
            dur.toFixed(2),
            "-i",
            sourcePath,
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
        const saved = await instaLibrary.addClip({
          id,
          filePath: outPath,
          originalName,
          tags: ["auto-highlight", h.energy, h.theme],
        });
        created.push(saved);
      } catch {
        await fs.rm(clipDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    return NextResponse.json({ clips: created }, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to extract highlights.";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    if (cleanupSource) {
      await cleanupSource().catch(() => undefined);
    }
  }
}
