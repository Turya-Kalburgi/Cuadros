import { NextRequest, NextResponse } from "next/server";
import { replaceInstaJobAudio } from "@/lib/insta-upload";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { id: jobId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
    return NextResponse.json({ error: "Invalid job id." }, { status: 400 });
  }

  const body = (await request.json().catch(() => null)) as {
    youtubeUrl?: unknown;
    songQuery?: unknown;
    startSeconds?: unknown;
    useOriginalReelAudio?: unknown;
  } | null;

  try {
    const job = await replaceInstaJobAudio({
      id: jobId,
      youtubeUrl: typeof body?.youtubeUrl === "string" ? body.youtubeUrl : undefined,
      songQuery: typeof body?.songQuery === "string" ? body.songQuery : undefined,
      startSeconds: typeof body?.startSeconds === "number" ? body.startSeconds : 0,
      useOriginalReelAudio: Boolean(body?.useOriginalReelAudio),
    });
    return NextResponse.json({ job });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to update reel song.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
