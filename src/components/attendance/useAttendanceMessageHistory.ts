import { useEffect, useState, useSyncExternalStore } from "react";
import { AttendanceMessageHistory, HistoryRequestError } from "@/lib/attendance-message-history";

export function useAttendanceMessageHistory<T extends { id: string; createdAt: string }>(key: string, id: string | null) {
  const [loader] = useState(() => new AttendanceMessageHistory<T>(async (conversationId, params, signal) => {
    const response = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/messages/history?${params}`, {
      cache: "no-store", signal
    });
    if (!response.ok) throw new HistoryRequestError(response.status);
    return response.json();
  }));
  const snapshot = useSyncExternalStore(loader.subscribe, loader.snapshot, loader.snapshot);
  useEffect(() => {
    loader.select(key, id);
    if (id && !document.hidden && navigator.onLine) void loader.load("initial");
    return () => loader.select("", null);
  }, [id, key, loader]);
  return { loader, snapshot: snapshot.key === key ? snapshot : null };
}
