import { NextResponse, type NextRequest } from "next/server";
import { getSessionFromRequest } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getMessageHistory } from "@/lib/message-history.service";
import { MessageHistoryError } from "@/lib/message-history-cursor";
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const headers = { "Cache-Control": "no-store" };
  try {
    const session = await getSessionFromRequest(request);
    if (!session) return NextResponse.json({ error: "UNAUTHENTICATED" }, { status: 401, headers });
    return NextResponse.json(await getMessageHistory(prisma, session, (await context.params).id, request.nextUrl.searchParams), { headers });
  } catch (error) {
    return NextResponse.json({ error: error instanceof MessageHistoryError ? error.code : "HISTORY_UNAVAILABLE" },
      { status: error instanceof MessageHistoryError ? error.status : 503, headers });
  }
}
