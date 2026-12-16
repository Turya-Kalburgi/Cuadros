import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "fs";
import os from "os";
import path from "path";

const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv)$/i;

function isAllowedPath(target: string): boolean {
  const resolved = path.resolve(target);
  const home = os.homedir();
  return (
    resolved === "/Volumes" ||
    resolved.startsWith("/Volumes/") ||
    resolved === home ||
    resolved.startsWith(`${home}/`)
  );
}

export async function GET(request: NextRequest) {
  const rawDir = request.nextUrl.searchParams.get("dir")?.trim();
  const dir = rawDir ? path.resolve(rawDir) : "/Volumes";

  if (!isAllowedPath(dir)) {
    return NextResponse.json({ error: "Access restricted to /Volumes and Home directory." }, { status: 403 });
  }

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const folders: Array<{ name: string; path: string }> = [];
    const videos: Array<{ name: string; path: string; sizeBytes: number }> = [];

    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      if (dir === "/Volumes" && ent.name === "Macintosh HD") continue;
      const fullPath = path.join(dir, ent.name);
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      if (ent.isSymbolicLink()) {
        try {
          const st = await fs.stat(fullPath);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        folders.push({ name: ent.name, path: fullPath });
      } else if (isFile && VIDEO_EXT.test(ent.name)) {
        try {
          const st = await fs.stat(fullPath);
          videos.push({ name: ent.name, path: fullPath, sizeBytes: st.size });
        } catch {
          videos.push({ name: ent.name, path: fullPath, sizeBytes: 0 });
        }
      }
    }

    folders.sort((a, b) => a.name.localeCompare(b.name));
    videos.sort((a, b) => a.name.localeCompare(b.name));

    const parent = path.dirname(dir);
    const parentDir = parent !== dir && isAllowedPath(parent) ? parent : null;

    return NextResponse.json({
      currentDir: dir,
      parentDir,
      folders,
      videos,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EPERM" || code === "EACCES") {
      return NextResponse.json(
        {
          error:
            "macOS blocked direct SSD access (EPERM). Drag & drop folders/clips from Finder onto the dropzone below, or enable Privacy & Security → Files & Folders → Removable Volumes for your terminal and restart `npm run dev`.",
        },
        { status: 403 },
      );
    }
    const msg = err instanceof Error ? err.message : "Could not read folder.";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
