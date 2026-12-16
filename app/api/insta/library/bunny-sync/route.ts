import { NextResponse } from "next/server";
import { bunnyConfigured, bunnyStatus } from "@/lib/bunny";
import { instaLibrary } from "@/lib/library";

export async function POST() {
  if (!bunnyConfigured()) {
    return NextResponse.json(
      {
        error:
          "Bunny is not configured. Add BUNNY_STORAGE_ZONE, BUNNY_API_KEY and BUNNY_CDN_BASE to .env.local.",
      },
      { status: 503 },
    );
  }

  const result = await instaLibrary.syncAllToBunny({ removeLocal: true });
  return NextResponse.json({
    ...result,
    zone: bunnyStatus().zone,
  });
}
