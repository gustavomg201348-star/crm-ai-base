import { useCallback, useEffect, useRef } from "react";
import { createAttendanceReconciliation } from "@/lib/attendance-reconciliation";

export function useAttendanceReconciliation(key: string, reconcile: () => Promise<boolean>) {
  const reconcileRef = useRef(reconcile);
  reconcileRef.current = reconcile;
  const schedulerRef = useRef<ReturnType<typeof createAttendanceReconciliation> | null>(null);

  useEffect(() => {
    if (!key) return;
    const available = () => !document.hidden && navigator.onLine;
    const scheduler = createAttendanceReconciliation({ available, reconcile: () => reconcileRef.current() });
    schedulerRef.current = scheduler;
    const visibility = () => { if (available()) scheduler.signal(); else scheduler.pause(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", visibility);
    window.addEventListener("offline", visibility);
    scheduler.start();
    return () => {
      schedulerRef.current = null;
      scheduler.close();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", visibility);
      window.removeEventListener("offline", visibility);
    };
  }, [key]);

  return useCallback(() => schedulerRef.current?.signal(), []);
}
