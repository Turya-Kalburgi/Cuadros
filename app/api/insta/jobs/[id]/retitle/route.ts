import { NextRequest, NextResponse } from "next/server";
import { retitleInstaUploadJob } from "@/lib/insta-upload";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { id: jobId } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
    return NextResponse.json({ error: "Invalid job id." }, { status: 400 });
  }
  const body = (await request.json().catch(() => null)) as {
    newTitle?: unknown;
    titleDuration?: unknown;
  } | null;
  const newTitle = typeof body?.newTitle === "string" ? body.newTitle.trim() : "";
  if (!newTitle) {
    return NextResponse.json({ error: "Provide a non-empty newTitle." }, { status: 400 });
  }
  const titleDuration: number | "full" =
    typeof body?.titleDuration === "number" &&
    Number.isFinite(body.titleDuration) &&
    body.titleDuration >= 1
      ? body.titleDuration
      : "full";

  try {
    const job = await retitleInstaUploadJob(jobId, newTitle, false, titleDuration);
    return NextResponse.json({ job });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to update title.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
