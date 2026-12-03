export type DraftViewport = { x: number; y: number; zoom: number };

type ViewportState = { baseline: DraftViewport; current: DraftViewport } | null;
type ViewportAction = { kind: "initialize" | "move" | "save"; viewport: DraftViewport };

export function draftViewportState(viewport: DraftViewport | null): ViewportState {
  return viewport ? { baseline: viewport, current: viewport } : null;
}

export function reduceDraftViewport(state: ViewportState, { kind, viewport }: ViewportAction): ViewportState {
  if (kind === "initialize") return state ?? draftViewportState(viewport);
  if (!state) return state;
  if (kind === "save") return { ...state, baseline: viewport };
  return { ...state, current: viewport };
}

export function draftViewportIsDirty(state: ViewportState) {
  if (!state) return false;
  const { current, baseline } = state;
  return Math.abs(current.x - baseline.x) > 1e-6 || Math.abs(current.y - baseline.y) > 1e-6 ||
    Math.abs(current.zoom - baseline.zoom) > 1e-8;
}
