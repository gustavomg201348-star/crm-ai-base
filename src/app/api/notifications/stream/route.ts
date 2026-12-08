import type { NextRequest } from "next/server";
import { sessionCookie, validateSessionToken } from "@/lib/auth";
import { openNotificationStream } from "@/lib/notification-stream-connection";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const token = request.cookies.get(sessionCookie.name)?.value;
  return openNotificationStream({ signal: request.signal,
    authenticate: async () => (await validateSessionToken(token))?.user ?? null });
}
