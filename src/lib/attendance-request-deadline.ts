export const attendanceHistoryTimeoutMs = 12_000;
export const attendanceMetadataTimeoutMs = 10_000;

export type AttendanceTimer = (task: () => void, delay: number) => () => void;
const schedule: AttendanceTimer = (task, delay) => {
  const timer = setTimeout(task, delay);
  return () => clearTimeout(timer);
};

/** Bounds the response body as well as the headers, even if the transport ignores abort. */
export async function withAttendanceDeadline<T>(work: (signal: AbortSignal) => Promise<T>,
  parent: AbortSignal, timeoutMs: number, defer: AttendanceTimer = schedule): Promise<T> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(parent.reason);
  parent.addEventListener("abort", cancel, { once: true });
  const abort = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  const clear = defer(() => controller.abort(new DOMException("Attendance read timed out", "TimeoutError")), timeoutMs);
  try {
    controller.signal.throwIfAborted();
    return await Promise.race([abort, work(controller.signal)]);
  } finally {
    clear();
    parent.removeEventListener("abort", cancel);
  }
}
