import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "fs";
import path from "path";
import { instaYtCacheDir } from "@/lib/paths";

type Params = { params: Promise<{ id: string; n: string }> };

export async function GET(_request: NextRequest, { params }: Params) {
  const { id, n } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid timeline id" }, { status: 400 });
  }
  const idx = Number.parseInt(n, 10);
  if (!Number.isFinite(idx) || idx < 0 || idx > 2000) {
    return NextResponse.json({ error: "Invalid frame index" }, { status: 400 });
  }

  const framesDir = path.join(instaYtCacheDir(id), "frames");
  const candidates = [
    path.join(framesDir, `frame-${String(idx).padStart(4, "0")}.jpg`),
    path.join(framesDir, `frame-${String(idx).padStart(3, "0")}.jpg`),
  ];
  for (const framePath of candidates) {
    try {
      const buf = await fs.readFile(framePath);
      return new NextResponse(buf, {
        status: 200,
        headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "private, max-age=3600",
        },
      });
    } catch {
      /* try next naming */
    }
  }
  return NextResponse.json({ error: "Frame not found" }, { status: 404 });
}
