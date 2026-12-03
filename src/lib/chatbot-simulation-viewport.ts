import type { DraftViewport } from "./chatbot-visual-draft-viewport";

type Phase = "editor" | "simulation" | "restoring" | "disposed";
type LayoutBox = { x: number; y: number; width: number; height: number };
type Scheduler = { request: (callback: () => void) => number; cancel: (id: number) => void };

// Public fitView promises include React Flow's internal queue; canceling our RAF alone is insufficient.
export function createSimulationViewportWork(scheduler: Scheduler, initial: "editor" | "simulation" = "editor") {
  let phase: Phase = initial, epoch = 0, scheduled: number | undefined;
  const pending = new Set<Promise<boolean>>();
  const frames = new Map<number, (live: boolean) => void>();
  let dispose: () => void;
  const disposed = new Promise<void>(resolve => { dispose = resolve; });
  const live = (ticket: number) => phase !== "disposed" && ticket === epoch;
  function invalidate() {
    epoch++;
    if (scheduled !== undefined) scheduler.cancel(scheduled);
    scheduled = undefined;
  }
  function nextFrame() {
    return new Promise<boolean>(resolve => {
      if (phase === "disposed") { resolve(false); return; }
      const id = scheduler.request(() => { frames.delete(id); resolve(phase !== "disposed"); });
      frames.set(id, resolve);
    });
  }
  async function stableLayout(ticket: number, read: () => LayoutBox | null) {
    let previous = "", matches = 0;
    // Bound layout observation, not a sleep/retry of viewport writes. Unstable layouts fail closed.
    for (let frame = 0; frame < 60; frame++) {
      if (!await nextFrame() || !live(ticket)) return false;
      const box = read();
      const key = box && box.width > 0 && box.height > 0 && Object.values(box).every(Number.isFinite) ? JSON.stringify(box) : "";
      matches = key && key === previous ? matches + 1 : key ? 1 : 0;
      previous = key;
      if (matches >= 3) return true;
    }
    return false;
  }
  return {
    get phase(): Phase { return phase; },
    run(action: () => Promise<boolean>): Promise<boolean> {
      if (phase === "restoring" || phase === "disposed") return Promise.resolve(false);
      let task: Promise<boolean>;
      try { task = Promise.resolve(action()).catch(() => false); } catch { return Promise.resolve(false); }
      pending.add(task);
      void task.then(() => pending.delete(task));
      return task;
    },
    schedule(action: () => void) {
      if (phase === "restoring" || phase === "disposed") return;
      if (scheduled !== undefined) scheduler.cancel(scheduled);
      const ticket = ++epoch;
      scheduled = scheduler.request(() => {
        if (!live(ticket)) return;
        scheduled = scheduler.request(() => { scheduled = undefined; if (live(ticket)) action(); });
      });
    },
    beginSimulation() {
      if (phase !== "editor") return false;
      invalidate(); phase = "simulation"; return true;
    },
    beginRestore(): number | null {
      if (phase !== "simulation") return null;
      invalidate(); phase = "restoring"; return epoch;
    },
    async restore(ticket: number, options: {
      readLayout: () => LayoutBox | null; apply: () => Promise<boolean>;
      readViewport: () => DraftViewport; target: DraftViewport | null;
    }) {
      if (phase !== "restoring" || !live(ticket)) return false;
      try {
        await Promise.race([Promise.all(Array.from(pending)), disposed]);
        if (!live(ticket) || !await stableLayout(ticket, options.readLayout)) return false;
        const applied = await Promise.race([options.apply(), disposed]);
        if (!applied || !live(ticket) || !await stableLayout(ticket, options.readLayout)) return false;
        const actual = options.readViewport(), target = options.target;
        if (target && (actual.x !== target.x || actual.y !== target.y || actual.zoom !== target.zoom)) return false;
        phase = "editor"; return true;
      } catch { return false; }
    },
    dispose() {
      invalidate(); phase = "disposed";
      frames.forEach((resolve, id) => { scheduler.cancel(id); resolve(false); }); frames.clear();
      dispose();
    }
  };
}
