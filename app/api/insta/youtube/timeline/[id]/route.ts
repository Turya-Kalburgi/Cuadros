import { NextRequest, NextResponse } from "next/server";
import { instaYtCacheMetaPath, readJson } from "@/lib/paths";
import type { InstaYtTimelineMeta } from "@/lib/types";

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid timeline id" }, { status: 400 });
  }
  const timeline = await readJson<InstaYtTimelineMeta>(instaYtCacheMetaPath(id));
  if (!timeline) {
    return NextResponse.json({ error: "Timeline not found" }, { status: 404 });
  }
  return NextResponse.json({ timeline });
}
