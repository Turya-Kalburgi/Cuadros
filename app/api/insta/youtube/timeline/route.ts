import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { promises as fs } from "fs";
import { normalizeVideoUrl } from "@/lib/ingest";
import {
  findCachedTimeline,
  reextractCachedTimeline,
  runInstaYtTimelineJob,
} from "@/lib/insta-yt-timeline";
import { instaYtCacheDir, instaYtCacheMetaPath, writeJson } from "@/lib/paths";
import type { InstaYtTimelineMeta } from "@/lib/types";

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as { url?: string } | null;
  const url = normalizeVideoUrl(body?.url ?? "");
  if (!url) {
    return NextResponse.json({ error: "Paste a valid YouTube link (https://…)." }, { status: 400 });
  }

  const cached = await findCachedTimeline(url);
  if (cached && cached.sourceFile) {
    if (cached.timeline.status === "ready" && cached.timeline.frames.length > 40) {
      return NextResponse.json({ timeline: cached.timeline }, { status: 200 });
    }
    const extractingMeta: InstaYtTimelineMeta = {
      ...cached.timeline,
      status: "extracting",
      progress: 70,
      detail: "Scanning cached video for every new scene & frame…",
    };
    void reextractCachedTimeline(extractingMeta, cached.sourceFile);
    return NextResponse.json({ timeline: extractingMeta }, { status: 202 });
  }

  const id = randomUUID();
  const now = new Date().toISOString();
  const initialMeta: InstaYtTimelineMeta = {
    id,
    url,
    title: null,
    status: "downloading",
    progress: 5,
    detail: "Starting YouTube timeline…",
    error: null,
    durationSeconds: 0,
    frames: [],
    createdAt: now,
    updatedAt: now,
  };

  await fs.mkdir(instaYtCacheDir(id), { recursive: true });
  await writeJson(instaYtCacheMetaPath(id), initialMeta);

  void runInstaYtTimelineJob(id, url, initialMeta);

  return NextResponse.json({ timeline: initialMeta }, { status: 202 });
}
