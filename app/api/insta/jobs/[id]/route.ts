import { NextRequest, NextResponse } from "next/server";
import { promises as fs } from "fs";
import { instaUploadDir, instaUploadMetaPath, readJson } from "@/lib/paths";
import type { InstaUploadJobMeta } from "@/lib/types";

type Params = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid job id" }, { status: 400 });
  }
  const job = await readJson<InstaUploadJobMeta>(instaUploadMetaPath(id));
  if (!job) return NextResponse.json({ error: "Job not found" }, { status: 404 });
  return NextResponse.json({ job });
}

export async function DELETE(_request: NextRequest, { params }: Params) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ error: "Invalid job id" }, { status: 400 });
  }
  await fs.rm(instaUploadDir(id), { recursive: true, force: true }).catch(() => undefined);
  return NextResponse.json({ ok: true });
}
