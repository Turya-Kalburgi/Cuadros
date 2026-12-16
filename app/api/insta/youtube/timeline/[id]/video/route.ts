import { NextRequest, NextResponse } from "next/server";
import { execFile } from "child_process";
import { createReadStream, promises as fs } from "fs";
import path from "path";
import { Readable } from "stream";
import { promisify } from "util";
import { resolveFfmpeg } from "@/lib/binaries";
import { findTimelineSourceFile } from "@/lib/insta-yt-timeline";
import { probeMedia } from "@/lib/media";
import { instaYtCacheDir } from "@/lib/paths";

const execFileAsync = promisify(execFile);
const previewInFlight = new Map<string, Promise<string>>();

type Params = { params: Promise<{ id: string }> };

async function ensurePlayableH264(id: string, sourcePath: string): Promise<string> {
  const probe = await probeMedia(sourcePath).catch(() => null);
  if (probe?.videoCodec === "h264") return sourcePath;

  const previewPath = path.join(instaYtCacheDir(id), "preview.mp4");
  try {
    await fs.access(previewPath);
    return previewPath;
  } catch {
    /* build H.264 preview below */
  }

  const existing = previewInFlight.get(id);
  if (existing) return existing;

  const job = (async () => {
    const ffmpeg = await resolveFfmpeg();
    if (!ffmpeg) return sourcePath;
    const tmpPath = path.join(instaYtCacheDir(id), "preview.tmp.mp4");
    const commonArgs = [
      "-y",
      "-i",
      sourcePath,
      "-vf",
      "scale=720:-2",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-movflags",
      "+faststart",
    ];
    try {
      await execFileAsync(
        ffmpeg,
        [...commonArgs, "-c:v", "h264_videotoolbox", "-b:v", "1800k", tmpPath],
        { maxBuffer: 64 * 1024 * 1024, timeout: 300000 },
      );
    } catch {
      await execFileAsync(
        ffmpeg,
        [...commonArgs, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", tmpPath],
        { maxBuffer: 64 * 1024 * 1024, timeout: 300000 },
      );
    }
    await fs.rename(tmpPath, previewPath);
    return previewPath;
  })().finally(() => {
    previewInFlight.delete(id);
  });

  previewInFlight.set(id, job);
  return job;
}

export async function GET(request: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid timeline id" }, { status: 400 });
  }

  const sourceFile = await findTimelineSourceFile(id);
  if (!sourceFile) {
    return NextResponse.json({ error: "Source video not found." }, { status: 404 });
  }

  const filePath = await ensurePlayableH264(id, sourceFile).catch(() => sourceFile);

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return NextResponse.json({ error: "Source video missing." }, { status: 404 });
  }

  const size = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const contentType =
    ext === ".webm" ? "video/webm" : ext === ".mkv" ? "video/x-matroska" : "video/mp4";

  const baseHeaders: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
  };

  const range = request.headers.get("range");
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      let start = match[1] ? parseInt(match[1], 10) : 0;
      let end = match[2] ? parseInt(match[2], 10) : size - 1;
      if (!match[1] && match[2]) {
        start = Math.max(0, size - parseInt(match[2], 10));
        end = size - 1;
      }
      if (Number.isFinite(start) && Number.isFinite(end) && start <= end && start < size) {
        end = Math.min(end, size - 1);
        const stream = createReadStream(filePath, { start, end });
        return new NextResponse(Readable.toWeb(stream) as ReadableStream, {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${size}`,
            "Content-Length": String(end - start + 1),
          },
        });
      }
    }
  }

  const stream = createReadStream(filePath);
  return new NextResponse(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(size) },
  });
}
