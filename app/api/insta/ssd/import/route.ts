import { execFile } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { NextRequest, NextResponse } from "next/server";
import { resolveFfmpeg } from "@/lib/binaries";
import { clipFileNameFor, instaLibrary, newLibraryId, sanitizeFileName } from "@/lib/library";
import type { LibraryClip } from "@/lib/types";

const execFileAsync = promisify(execFile);

function isAllowedPath(target: string): boolean {
  const resolved = path.resolve(target);
  const home = os.homedir();
  return resolved.startsWith("/Volumes/") || resolved.startsWith(`${home}/`);
}

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as {
    items?: Array<{ path?: string; start?: number; duration?: number | null }>;
  } | null;

  const items = Array.isArray(body?.items) ? body.items : [];
  if (items.length === 0) {
    return NextResponse.json({ error: "Select at least one clip to import." }, { status: 400 });
  }

  const ffmpeg = await resolveFfmpeg();
  const imported: LibraryClip[] = [];

  for (const it of items) {
    const src = typeof it.path === "string" ? path.resolve(it.path) : "";
    if (!src || !isAllowedPath(src)) continue;

    try {
      const st = await fs.stat(src);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }

    const originalName = sanitizeFileName(path.basename(src));
    const id = newLibraryId();
    const clipDir = instaLibrary.clipDir(id);
    await fs.mkdir(clipDir, { recursive: true });

    const start = typeof it.start === "number" && Number.isFinite(it.start) ? Math.max(0, it.start) : 0;
    const duration =
      typeof it.duration === "number" && Number.isFinite(it.duration) && it.duration > 0.4
        ? it.duration
        : null;

    try {
      let outPath: string;
      if (duration !== null && ffmpeg) {
        outPath = path.join(clipDir, `${id}.mp4`);
        await execFileAsync(
          ffmpeg,
          [
            "-y",
            "-ss",
            start.toFixed(2),
            "-t",
            duration.toFixed(2),
            "-i",
            src,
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
      } else {
        outPath = path.join(clipDir, clipFileNameFor(id, originalName));
        await fs.copyFile(src, outPath);
      }

      const clip = await instaLibrary.addClip({
        id,
        filePath: outPath,
        originalName,
        tags: ["ssd"],
      });
      imported.push(clip);
    } catch {
      await fs.rm(clipDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  if (imported.length === 0) {
    return NextResponse.json({ error: "Could not import any selected SSD clips." }, { status: 400 });
  }

  return NextResponse.json({ clips: imported }, { status: 201 });
}
