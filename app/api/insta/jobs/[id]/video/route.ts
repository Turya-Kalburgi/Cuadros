import { NextRequest, NextResponse } from "next/server";
import { createReadStream, promises as fs } from "fs";
import path from "path";
import { Readable } from "stream";
import { instaUploadDir, instaUploadMetaPath, readJson } from "@/lib/paths";
import type { InstaUploadJobMeta } from "@/lib/types";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid job id" }, { status: 400 });
  }

  const job = await readJson<InstaUploadJobMeta>(instaUploadMetaPath(id));
  if (!job || job.status !== "ready" || !job.result?.fileName) {
    return NextResponse.json({ error: "Reel not ready." }, { status: 404 });
  }

  const filePath = path.join(instaUploadDir(id), job.result.fileName);
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return NextResponse.json({ error: "Video file missing." }, { status: 404 });
  }

  const size = stat.size;
  const download = request.nextUrl.searchParams.get("download") === "1";
  const baseHeaders: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    ...(download
      ? { "Content-Disposition": `attachment; filename="insta-upload-${id.slice(0, 8)}.mp4"` }
      : {}),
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
