import { NextRequest, NextResponse } from "next/server";
import { execFile } from "child_process";
import { createWriteStream, promises as fs } from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import { Readable } from "stream";
import { promisify } from "util";
import { resolveFfmpeg } from "@/lib/binaries";
import {
  MAX_LIBRARY_CLIP_BYTES,
  clipFileNameFor,
  instaLibrary,
  newLibraryId,
  sanitizeFileName,
} from "@/lib/library";

const execFileAsync = promisify(execFile);

export async function GET() {
  const clips = await instaLibrary.listClips();
  const autoSyncStarted = instaLibrary.triggerAutoSyncToBunny();
  return NextResponse.json({ clips, autoSyncStarted });
}

export async function POST(request: NextRequest) {
  const nameRaw = request.headers.get("x-file-name");
  if (!nameRaw) {
    return NextResponse.json({ error: "Missing x-file-name header." }, { status: 400 });
  }
  const originalName = sanitizeFileName(decodeURIComponent(nameRaw));
  if (!/\.(mp4|mov|m4v|webm|mkv)$/i.test(originalName)) {
    return NextResponse.json(
      { error: "Unsupported file type. Use MP4, MOV, M4V, WEBM, or MKV." },
      { status: 400 },
    );
  }

  const id = newLibraryId();
  const fileName = clipFileNameFor(id, originalName);
  const dir = instaLibrary.clipDir(id);
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, fileName);

  if (!request.body) {
    return NextResponse.json({ error: "Empty upload body." }, { status: 400 });
  }

  try {
    const nodeStream = Readable.fromWeb(request.body as import("stream/web").ReadableStream);
    const fileStream = createWriteStream(filePath);
    let received = 0;
    nodeStream.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_LIBRARY_CLIP_BYTES) {
        nodeStream.destroy(new Error("File exceeds the 2 GB library clip limit."));
      }
    });
    await pipeline(nodeStream, fileStream);
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    const msg = err instanceof Error ? err.message : "Upload failed.";
    return NextResponse.json({ error: msg }, { status: 400 });
  }

  const tagsHeader = request.headers.get("x-clip-tags") ?? "";
  const tags = tagsHeader
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 12);

  const startRaw = Number(request.headers.get("x-clip-start") ?? "");
  const endRaw = Number(request.headers.get("x-clip-end") ?? "");
  const hasTrim =
    Number.isFinite(startRaw) &&
    Number.isFinite(endRaw) &&
    startRaw >= 0 &&
    endRaw > startRaw + 0.4;

  try {
    let finalPath = filePath;
    if (hasTrim) {
      const ffmpeg = await resolveFfmpeg();
      if (ffmpeg) {
        const trimmedPath = path.join(dir, `${id}.trimmed.mp4`);
        await execFileAsync(
          ffmpeg,
          [
            "-y",
            "-ss",
            startRaw.toFixed(2),
            "-t",
            (endRaw - startRaw).toFixed(2),
            "-i",
            filePath,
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
            trimmedPath,
          ],
          { maxBuffer: 64 * 1024 * 1024 },
        );
        await fs.unlink(filePath).catch(() => undefined);
        finalPath = path.join(dir, `${id}.mp4`);
        await fs.rename(trimmedPath, finalPath);
      }
    }

    const clip = await instaLibrary.addClip({ id, filePath: finalPath, originalName, tags });
    return NextResponse.json({ clip }, { status: 201 });
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    const msg = err instanceof Error ? err.message : "Could not process clip.";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("id") ?? "";
  const ok = await instaLibrary.deleteClip(id);
  if (!ok) return NextResponse.json({ error: "Clip not found." }, { status: 404 });
  return NextResponse.json({ ok: true });
}
