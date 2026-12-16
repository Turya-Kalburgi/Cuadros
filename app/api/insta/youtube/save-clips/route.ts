import { NextRequest, NextResponse } from "next/server";
import { saveTimelineClipsToLibrary } from "@/lib/insta-yt-timeline";

export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as {
    timelineId?: string;
    selections?: Array<{ start?: number; end?: number }>;
  } | null;

  const timelineId = typeof body?.timelineId === "string" ? body.timelineId.trim() : "";
  if (!/^[0-9a-f-]{36}$/i.test(timelineId)) {
    return NextResponse.json({ error: "Invalid timelineId." }, { status: 400 });
  }

  const selections = Array.isArray(body?.selections)
    ? body.selections
        .map((s) => ({
          start: Number(s?.start),
          end: Number(s?.end),
        }))
        .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    : [];

  if (selections.length === 0) {
    return NextResponse.json({ error: "Select at least one timeline clip first." }, { status: 400 });
  }

  try {
    const clips = await saveTimelineClipsToLibrary({ timelineId, selections });
    return NextResponse.json({ clips }, { status: 201 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not save selected clips.";
    return NextResponse.json({ error: msg }, { status: 400 });
  }
}
