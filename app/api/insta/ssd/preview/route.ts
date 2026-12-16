import { NextRequest, NextResponse } from "next/server";
import { createReadStream, promises as fs } from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";

function isAllowedPath(target: string): boolean {
  const resolved = path.resolve(target);
  const home = os.homedir();
  return resolved.startsWith("/Volumes/") || resolved.startsWith(`${home}/`);
}

export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("path")?.trim();
  if (!raw) return NextResponse.json({ error: "Missing path" }, { status: 400 });
  const filePath = path.resolve(raw);
  if (!isAllowedPath(filePath)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let stat;
  try {
    stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new Error("Not a file");
  } catch {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }

  const size = stat.size;
  const ext = path.extname(filePath).toLowerCase();
  const contentType =
    ext === ".webm" ? "video/webm" : ext === ".mov" ? "video/quicktime" : "video/mp4";

  const headers: Record<string, string> = {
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
            ...headers,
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
    headers: { ...headers, "Content-Length": String(size) },
  });
}
