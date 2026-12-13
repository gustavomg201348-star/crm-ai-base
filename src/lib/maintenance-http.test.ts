import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { isMaintenanceMode } from "../../scripts/maintenance-mode.mjs";
import { middleware } from "../middleware";

test("maintenance is off by default and an invalid override fails closed", () => {
  for (const value of [undefined, "", "0", " FALSE "]) assert.equal(isMaintenanceMode({ QEVORA_MAINTENANCE_MODE: value }), false);
  for (const value of ["true", "1", "typo"]) assert.equal(isMaintenanceMode({ QEVORA_MAINTENANCE_MODE: value }), true);
});

test("middleware blocks external and administrative writers while the webhook stays online", async () => {
  const original = process.env.QEVORA_MAINTENANCE_MODE;
  const request = (method: string, path: string) => new NextRequest("https://synthetic.invalid" + path, { method });
  const writers = [
    "/api/campaigns/a/start", "/api/campaigns/a/resume", "/api/campaigns/start", "/api/campaigns",
    "/api/conversations/a/messages", "/api/conversations/a/messages/media", "/api/conversations/a/assign",
    "/api/webhooks/opencredit", "/api/integrations/opencredit", "/api/chatbot", "/api/settings/channels",
    "/api/channels/simulate", "/api/admin/unregistered", "/api/webhooks/whatsapp/extra",
  ];
  try {
    delete process.env.QEVORA_MAINTENANCE_MODE;
    assert.equal(middleware(request("POST", writers[0])).headers.get("x-middleware-next"), "1");
    process.env.QEVORA_MAINTENANCE_MODE = "true";
    const blocked = await Promise.all(writers.map(path => middleware(request("POST", path))));
    for (const result of blocked) {
      assert.equal(result.status, 503);
      assert.equal(result.headers.get("retry-after"), "60");
    }
    assert.equal(middleware(request("GET", "/api/admin/unregistered")).status, 503);
    for (const [method, path] of [
      ["GET", "/api/webhooks/whatsapp"], ["POST", "/api/webhooks/whatsapp"],
      ["GET", "/api/system/readiness"], ["GET", "/api/conversations/a/messages/history"],
    ]) assert.equal(middleware(request(method, path)).headers.get("x-middleware-next"), "1");
  } finally {
    if (original === undefined) delete process.env.QEVORA_MAINTENANCE_MODE;
    else process.env.QEVORA_MAINTENANCE_MODE = original;
  }
});
