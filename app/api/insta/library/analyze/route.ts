import { execFile } from "child_process";
import { promises as fs } from "fs";
import path from "path";
import { promisify } from "util";
import { NextResponse } from "next/server";
import { instaLibrary } from "@/lib/library";
import { PROJECT_ROOT, instaLibraryDir } from "@/lib/paths";

const execFileAsync = promisify(execFile);

export async function POST() {
  const clips = await instaLibrary.listClips();
  if (clips.length === 0) {
    return NextResponse.json({ clips: [] });
  }

  const items: Array<{ id: string; path: string }> = [];
  const cleanups: Array<() => Promise<void>> = [];
  for (const c of clips) {
    const resolved = await instaLibrary.ensureLocalClipFile(c).catch(() => null);
    if (resolved) {
      items.push({ id: c.id, path: resolved.filePath });
      cleanups.push(resolved.cleanup);
    }
  }

  if (items.length === 0) {
    return NextResponse.json({ clips });
  }

  const specPath = path.join(instaLibraryDir(), `score-spec-${Date.now()}.json`);
  await fs.mkdir(instaLibraryDir(), { recursive: true });
  await fs.writeFile(specPath, JSON.stringify(items), "utf8");

  try {
    const { stdout } = await execFileAsync(
      "python3",
      [path.join(PROJECT_ROOT, "lib", "score_library_clips.py"), specPath],
      { timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      results?: Array<{ id: string; qualityScore: number; sceneLabel: string; tags: string[] }>;
    };
    const updated = await instaLibrary.updateClipScores(parsed.results ?? []);
    return NextResponse.json({ clips: updated });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not analyze library clips.";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    await fs.unlink(specPath).catch(() => undefined);
    await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
  }
}
