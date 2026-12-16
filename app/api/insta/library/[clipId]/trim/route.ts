import { execFile } from "child_process";
import { promises as fs } from "fs";
import path from "path";
import { promisify } from "util";
import { NextRequest, NextResponse } from "next/server";
import { resolveFfmpeg } from "@/lib/binaries";
import { instaLibrary, newLibraryId } from "@/lib/library";

const execFileAsync = promisify(execFile);

type Params = { params: Promise<{ clipId: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { clipId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(clipId)) {
    return NextResponse.json({ error: "Invalid clip id." }, { status: 400 });
  }

  const body = (await request.json().catch(() => null)) as {
    start?: unknown;
    end?: unknown;
    replaceOriginal?: unknown;
  } | null;

  const start = Number(body?.start);
  const end = Number(body?.end);
  const replaceOriginal = Boolean(body?.replaceOriginal);

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.4) {
    return NextResponse.json(
      { error: "Provide valid start and end timestamps (at least 0.4s)." },
      { status: 400 },
    );
  }

  const clip = await instaLibrary.getClip(clipId);
  if (!clip) {
    return NextResponse.json({ error: "Clip not found." }, { status: 404 });
  }

  const ffmpeg = await resolveFfmpeg();
  if (!ffmpeg) {
    return NextResponse.json({ error: "FFmpeg not found." }, { status: 500 });
  }

  const resolved = await instaLibrary.ensureLocalClipFile(clip);
  if (!resolved) {
    return NextResponse.json({ error: "Clip media is missing." }, { status: 404 });
  }

  const newId = newLibraryId();
  const outDir = instaLibrary.clipDir(newId);
  await fs.mkdir(outDir, { recursive: true });
  const ext = path.extname(clip.fileName) || ".mp4";
  const outPath = path.join(outDir, `${newId}${ext}`);

  const clampedStart = Math.max(0, Math.min(start, Math.max(0, clip.durationSeconds - 0.5)));
  const clampedDur = Math.max(0.4, Math.min(end - clampedStart, clip.durationSeconds - clampedStart));

  try {
    await execFileAsync(
      ffmpeg,
      [
        "-y",
        "-ss",
        clampedStart.toFixed(2),
        "-i",
        resolved.filePath,
        "-t",
        clampedDur.toFixed(2),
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
        "192k",
        "-movflags",
        "+faststart",
        outPath,
      ],
      { maxBuffer: 64 * 1024 * 1024, timeout: 120000 },
    );

    const baseName = clip.name.replace(/\.[^.]+$/, "");
    const saved = await instaLibrary.addClip({
      id: newId,
      filePath: outPath,
      originalName: `${baseName} (${Math.round(clampedDur)}s)${ext}`,
      tags: [...clip.tags, "trimmed"],
    });

    if (replaceOriginal) {
      await instaLibrary.deleteClip(clipId).catch(() => false);
    }

    return NextResponse.json({ clip: saved, replacedOriginal: replaceOriginal }, { status: 201 });
  } catch (err) {
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    const msg = err instanceof Error ? err.message : "Failed to trim clip.";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    await resolved.cleanup().catch(() => undefined);
  }
}
