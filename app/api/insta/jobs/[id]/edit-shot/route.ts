import { NextRequest, NextResponse } from "next/server";
import { replaceInstaShotClip } from "@/lib/insta-upload";
import { instaLibrary } from "@/lib/library";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { id: jobId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
    return NextResponse.json({ error: "Invalid job id." }, { status: 400 });
  }

  const body = (await request.json().catch(() => null)) as {
    shotIndex?: unknown;
    clipId?: unknown;
    clipIn?: unknown;
    durationSeconds?: unknown;
    dimension?: unknown;
  } | null;

  const shotIndex = Number(body?.shotIndex);
  const clipId = typeof body?.clipId === "string" ? body.clipId : "";
  const clipIn = typeof body?.clipIn === "number" ? body.clipIn : undefined;
  const durationSeconds =
    typeof body?.durationSeconds === "number" ? body.durationSeconds : undefined;
  const dimension =
    body?.dimension === "fill" ||
    body?.dimension === "square" ||
    body?.dimension === "4x5" ||
    body?.dimension === "fit"
      ? body.dimension
      : undefined;

  if (!Number.isInteger(shotIndex) || shotIndex < 0 || !/^[0-9a-f-]{36}$/i.test(clipId)) {
    return NextResponse.json(
      { error: "Provide a valid shotIndex and clipId." },
      { status: 400 },
    );
  }

  const clip = await instaLibrary.getClip(clipId);
  if (!clip) {
    return NextResponse.json({ error: "Selected clip not found in library." }, { status: 404 });
  }

  const resolved = await instaLibrary.ensureLocalClipFile(clip);
  if (!resolved) {
    return NextResponse.json({ error: "Clip media file is missing." }, { status: 404 });
  }

  try {
    const job = await replaceInstaShotClip({
      id: jobId,
      shotIndex,
      newClipId: clip.id,
      newClipPath: resolved.filePath,
      newClipName: clip.name,
      newClipDuration: clip.durationSeconds,
      clipIn,
      durationSeconds,
      dimension,
    });
    return NextResponse.json({ job });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to swap shot clip.";
    return NextResponse.json({ error: msg }, { status: 500 });
  } finally {
    await resolved.cleanup().catch(() => undefined);
  }
}
