import { NextRequest, NextResponse } from "next/server";
import { updateInstaJobShots } from "@/lib/insta-upload";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid job id." }, { status: 400 });
  }

  const body = (await request.json().catch(() => null)) as {
    action?: unknown;
    shotIndex?: unknown;
    direction?: unknown;
    toIndex?: unknown;
  } | null;

  const action =
    body?.action === "remove" ||
    body?.action === "move" ||
    body?.action === "shuffle" ||
    body?.action === "reorder"
      ? body.action
      : null;
  if (!action) {
    return NextResponse.json(
      { error: "Provide action: remove | move | reorder | shuffle." },
      { status: 400 },
    );
  }

  try {
    const job = await updateInstaJobShots({
      id,
      action,
      shotIndex: typeof body?.shotIndex === "number" ? body.shotIndex : undefined,
      direction: body?.direction === -1 || body?.direction === 1 ? body.direction : undefined,
      toIndex: typeof body?.toIndex === "number" ? body.toIndex : undefined,
    });
    return NextResponse.json({ job });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to update shots.";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
