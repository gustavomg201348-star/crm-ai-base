import assert from "node:assert/strict";
import test from "node:test";
import { probeHistoricalMedia } from "./historical-media-client";

test("document probe cancels the response body and reports availability without retaining content", async () => {
  const original = globalThis.fetch; let canceled = 0;
  try {
    globalThis.fetch = async () => new Response(new ReadableStream({ cancel() { canceled++; } }), { status: 200 });
    assert.equal(await probeHistoricalMedia("/api/messages/synthetic/media?conversationId=current", new AbortController().signal), true);
    globalThis.fetch = async () => new Response(null, { status: 404 });
    assert.equal(await probeHistoricalMedia("/api/messages/synthetic/media?conversationId=current", new AbortController().signal), false);
    assert.equal(canceled, 1);
    const canceledSignal = new AbortController(); canceledSignal.abort();
    globalThis.fetch = async () => { throw new DOMException("aborted", "AbortError"); };
    await assert.rejects(probeHistoricalMedia("/api/messages/synthetic/media?conversationId=current", canceledSignal.signal));
  } finally { globalThis.fetch = original; }
});
