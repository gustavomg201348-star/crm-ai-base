import assert from "node:assert/strict";
import test from "node:test";
import { appendDeliveryFailure, nextDeliveryStatus, normalizeDeliveryStatus } from "./delivery-status-policy";

test("positive receipts progress monotonically, and unknown states do not replace evidence", () => {
  let status = "sent";
  for (const incoming of ["delivered", "read", "delivered", "sent", "read", "queued", "constructor", "__proto__"]) {
    status = nextDeliveryStatus(status, incoming, null);
    assert.equal(status, incoming === "delivered" && status !== "read" ? "delivered" : "read");
  }
  assert.equal(nextDeliveryStatus("sent", "read", new Date()), "read");
  assert.equal(nextDeliveryStatus("read", "failed", null), "read");
});
test("failure kinds retain legacy failed display, do not erase stronger evidence and resist late sent", () => {
  for (const kind of ["failed", "deleted", "warning"]) {
    assert.equal(normalizeDeliveryStatus(kind), "failed");
    assert.equal(nextDeliveryStatus("sent", kind, null), "failed");
    assert.equal(nextDeliveryStatus("delivered", kind, null), "delivered");
    assert.equal(nextDeliveryStatus("sent", kind, new Date()), "read");
  }
  assert.equal(nextDeliveryStatus("failed", "sent", null), "failed");
  assert.equal(nextDeliveryStatus("failed", "delivered", null), "delivered");
});
test("first diagnostic per kind survives positive receipts and duplicates cannot grow the body", () => {
  let body = "Synthetic message";
  for (const kind of ["warning", "deleted", "failed"]) {
    body = appendDeliveryFailure(body, kind, "SYNTHETIC_CODE", "synthetic\nerror");
    assert.equal(appendDeliveryFailure(body, kind, "OTHER_CODE", "other synthetic error"), body);
  }
  assert.equal((body.match(/Falha \[/g) ?? []).length, 3); assert(!body.includes("synthetic\nerror"));
  assert.equal(appendDeliveryFailure(body, "read", null, "not a failure"), body);
  const generic = appendDeliveryFailure("Synthetic", "failed");
  const enriched = appendDeliveryFailure(generic, "failed", "SYNTHETIC", "useful synthetic diagnostic");
  assert.match(enriched, /useful synthetic diagnostic/); assert.equal((enriched.match(/Falha \[failed\]/g) ?? []).length, 1);
});
