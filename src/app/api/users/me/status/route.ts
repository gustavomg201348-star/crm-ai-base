import { type NextRequest } from "next/server";
import { attendantAvailabilityRequest } from "@/lib/attendant-availability-handler";
export const GET = (request: NextRequest) => attendantAvailabilityRequest(request);
export const PATCH = (request: NextRequest) => attendantAvailabilityRequest(request);