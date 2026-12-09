import { type NextRequest } from "next/server";
import { attendantAvailabilityRequest } from "@/lib/attendant-availability-handler";
type Context = { params: Promise<{ id: string }> };
export async function GET(request: NextRequest, context: Context) { return attendantAvailabilityRequest(request, (await context.params).id); }
export async function PATCH(request: NextRequest, context: Context) { return attendantAvailabilityRequest(request, (await context.params).id); }