/** On explicit user action, check the authorized proxy without retaining the response body. */
export async function probeHistoricalMedia(url: string, signal: AbortSignal): Promise<boolean> {
  const response = await fetch(url, { cache: "no-store", signal });
  await response.body?.cancel().catch(() => {});
  return response.ok && !signal.aborted;
}
