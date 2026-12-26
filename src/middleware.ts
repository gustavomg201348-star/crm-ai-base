import { NextResponse, type NextRequest } from "next/server";
import { isMaintenanceMode } from "../scripts/maintenance-mode.mjs";
import { maintenanceAllowsRequest } from "./lib/maintenance-http";

export function middleware(request: NextRequest) {
  if (!isMaintenanceMode() || maintenanceAllowsRequest(request.method, request.nextUrl.pathname)) {
    return NextResponse.next();
  }
  return NextResponse.json({ error: "MAINTENANCE_MODE" }, {
    status: 503,
    headers: { "Cache-Control": "no-store", "Retry-After": "60" },
  });
}

export const config = { matcher: "/api/:path*", runtime: "nodejs" };
