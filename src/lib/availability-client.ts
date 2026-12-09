import { isAvailabilitySnapshot, type AvailabilitySnapshot, type AvailabilityStatus } from "./availability-contract";

export const availabilityUnconfirmed = "Não foi possível confirmar a disponibilidade. Atualize antes de tentar novamente.";
export const availabilityConflict = "A disponibilidade mudou em outra sessão. O estado salvo foi recarregado; confira antes de tentar novamente.";
type State = { snapshot: AvailabilitySnapshot | null; busy: boolean; error: string };

/** One pending intention per view; never retry a PATCH after an ambiguous response. */
export function createAvailabilityClient(input: {
  userId: string; endpoint: string; fetch: typeof fetch; changed?: () => void;
  onState: (state: State) => void; initial?: AvailabilitySnapshot;
}) {
  let snapshot: AvailabilitySnapshot | null = input.initial ?? null, newest = snapshot?.updatedAt ?? null;
  let generation = 0, busy = false, disposed = false, error = "";
  const emit = () => { if (!disposed) input.onState({ snapshot, busy, error }); };
  function accept(value: unknown) {
    if (!isAvailabilitySnapshot(value, input.userId)) throw Error("UNCONFIRMED");
    if (newest && (!value.updatedAt || value.updatedAt < newest)) {
      if (!snapshot) throw Error("STALE");
      return snapshot;
    }
    snapshot = value; newest = value.updatedAt; return value;
  }
  async function refresh(afterWrite = false) {
    if (disposed || (busy && !afterWrite)) return;
    const token = ++generation;
    try {
      const response = await input.fetch(input.endpoint, { cache: "no-store", signal: AbortSignal.timeout(10000) });
      const data = await response.json();
      if (token !== generation || disposed) return;
      if (!response.ok) throw Error("UNCONFIRMED");
      accept(data.status); if (!afterWrite) error = "";
    } catch {
      if (token !== generation || disposed) return;
      snapshot = null; error = availabilityUnconfirmed;
    }
    emit();
  }
  return {
    refresh,
    async change(status: AvailabilityStatus) {
      if (busy || disposed) return;
      if (!snapshot) { error = availabilityUnconfirmed; emit(); return; }
      busy = true; generation++; error = ""; emit();
      let failure = "";
      try {
        const response = await input.fetch(input.endpoint, { method: "PATCH", cache: "no-store",
          headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000),
          body: JSON.stringify({ status, expectedUpdatedAt: snapshot.updatedAt }) });
        const data = await response.json();
        if (!response.ok) { failure = response.status === 409 ? availabilityConflict : availabilityUnconfirmed; }
        else if (!disposed) accept(data.status);
      } catch { failure = availabilityUnconfirmed; }
      // Even a failed response may follow a committed update. Reconcile, never resend it.
      try { await refresh(true); } finally {
        busy = false;
        if (failure) error = snapshot ? failure : availabilityUnconfirmed;
        emit();
        if (!disposed) { try { input.changed?.(); } catch { /* Hints are best-effort, not state. */ } }
      }
    },
    dispose() { disposed = true; generation++; }
  };
}

const signalName = "qevora-availability-changed";
/** Invalidation only: no status, identifiers or authorization is accepted from another tab. */
export function announceAvailabilityChange() {
  try { window.localStorage.setItem(signalName, String(Date.now())); } catch { /* Focus/online/poll remain. */ }
  window.dispatchEvent(new Event(signalName));
}
export function watchAvailabilityChanges(refresh: () => void) {
  const run = () => { if (!document.hidden) refresh(); };
  const storage = (event: StorageEvent) => { if (event.key === signalName) run(); };
  const timer = window.setInterval(run, 30000);
  window.addEventListener("focus", run); window.addEventListener("online", run); window.addEventListener("offline", run);
  window.addEventListener("storage", storage); window.addEventListener(signalName, run);
  document.addEventListener("visibilitychange", run);
  return () => { window.clearInterval(timer); window.removeEventListener("focus", run); window.removeEventListener("online", run); window.removeEventListener("offline", run);
    window.removeEventListener("storage", storage); window.removeEventListener(signalName, run); document.removeEventListener("visibilitychange", run); };
}
