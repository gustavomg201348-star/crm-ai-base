const ranks: Record<string, number> = { sent: 1, failed: 2, delivered: 3, read: 4 };
export function normalizeDeliveryStatus(status: string) {
  const value = typeof status === "string" ? status.trim().toLowerCase() : "";
  return value === "deleted" || value === "warning" ? "failed" : value;
}
export function nextDeliveryStatus(current: string, incoming: string, readAt: Date | null) {
  const next = normalizeDeliveryStatus(incoming), previous = normalizeDeliveryStatus(current);
  if (!Object.hasOwn(ranks, next)) return current;
  if (readAt) return "read";
  return (Object.hasOwn(ranks, previous) ? ranks[previous] : 0) >= ranks[next] ? previous : next;
}
/** Retain the first diagnostic of each failure kind; duplicates cannot grow history. */
export function appendDeliveryFailure(body: string, status: string, errorCode?: string | null, errorMessage?: string | null) {
  const kind = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (!["failed", "deleted", "warning"].includes(kind)) return body;
  const marker = `Falha [${kind}]:`;
  const clean = (value?: string | null) => value?.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500) ?? "";
  const detail = [clean(errorCode), clean(errorMessage)].filter(Boolean).join(" — ");
  if (body.includes(marker)) {
    const placeholder = marker + " Evento de falha informado pelo provedor.";
    return detail && body.includes(placeholder) ? body.replace(placeholder, marker + " " + detail) : body;
  }
  return `${body}\n\n${marker}${detail ? " " + detail : " Evento de falha informado pelo provedor."}`;
}
