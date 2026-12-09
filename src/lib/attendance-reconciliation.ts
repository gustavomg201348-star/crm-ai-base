const fallbackMs = 15_000;
const signalMs = 250;
const minimumGapMs = 2000;
const maxBackoffMs = 30_000;

export function createAttendanceReconciliation({
  reconcile, available, now = Date.now,
  defer = (task: () => void, delay: number) => {
    const timer = setTimeout(task, delay);
    return () => clearTimeout(timer);
  }
}: {
  reconcile: () => Promise<boolean>;
  available: () => boolean;
  now?: () => number;
  defer?: (task: () => void, delay: number) => () => void;
}) {
  let closed = false;
  let failures = 0;
  let retryAt = 0;
  let nextStartAt = 0;
  let inFlight = false;
  let wanted = false;
  let scheduledAt = Infinity;
  let cancel: (() => void) | null = null;

  function pause() {
    cancel?.();
    cancel = null;
    scheduledAt = Infinity;
  }

  function schedule(delay: number) {
    if (closed || !available()) return;
    const at = Math.max(now() + delay, retryAt, nextStartAt);
    if (at >= scheduledAt) return;
    pause();
    scheduledAt = at;
    cancel = defer(() => {
      cancel = null;
      scheduledAt = Infinity;
      void run();
    }, Math.max(0, at - now()));
  }

  async function run() {
    if (closed || !available()) return;
    if (inFlight) { wanted = true; return; }
    inFlight = true;
    nextStartAt = now() + minimumGapMs;
    let success = false;
    try { success = await reconcile(); }
    catch { /* A network error follows the same bounded retry policy. */ }
    finally {
      inFlight = false;
      failures = success ? 0 : failures + 1;
      retryAt = success ? 0 : now() + Math.min(maxBackoffMs, 2000 * 2 ** Math.min(failures - 1, 4));
      schedule(wanted ? signalMs : success ? fallbackMs : 0);
      wanted = false;
    }
  }

  return {
    start() { schedule(fallbackMs); },
    signal() { schedule(signalMs); },
    pause,
    close() { closed = true; pause(); }
  };
}
