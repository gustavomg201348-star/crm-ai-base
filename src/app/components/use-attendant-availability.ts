"use client";
import { useEffect, useRef, useState } from "react";
import { announceAvailabilityChange, createAvailabilityClient, watchAvailabilityChanges } from "@/lib/availability-client";
import type { AvailabilitySnapshot, AvailabilityStatus } from "@/lib/availability-contract";

export function useAttendantAvailability(companyId?: string, userId?: string) {
  const [state, setState] = useState<{ scope: string; snapshot: AvailabilitySnapshot | null; busy: boolean; error: string }>({ scope: "", snapshot: null, busy: false, error: "" });
  const client = useRef<ReturnType<typeof createAvailabilityClient> | null>(null);
  const scope = `${companyId ?? ""}:${userId ?? ""}`;
  useEffect(() => {
    if (!companyId || !userId) return;
    const current = createAvailabilityClient({ userId, endpoint: "/api/users/me/status", fetch: (...args) => fetch(...args),
      onState: next => setState({ ...next, scope }), changed: announceAvailabilityChange });
    client.current = current;
    void current.refresh();
    const stop = watchAvailabilityChanges(() => { void current.refresh(); });
    return () => { stop(); current.dispose(); if (client.current === current) client.current = null; };
  }, [companyId, userId, scope]);
  const current = state.scope === scope ? state : { snapshot: null, busy: false, error: "" };
  return { ...current, change: (next: AvailabilityStatus) => client.current?.change(next), refresh: () => client.current?.refresh() };
}
