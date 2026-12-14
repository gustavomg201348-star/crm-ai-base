import assert from "node:assert/strict";

export function assertMaintenanceTestDatabase() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/qevora_maintenance_test");
  assert.equal(process.env.QEVORA_MAINTENANCE_MODE, "true");
}

if (process.send) {
  assertMaintenanceTestDatabase();
  let externalCalls = 0;
  globalThis.fetch = async () => { externalCalls++; throw new Error("EXTERNAL_HTTP_FORBIDDEN"); };
  const routes = import("../src/app/api/webhooks/whatsapp/route");
  const requests = import("next/server");
  process.on("message", async ({ raw, signature, loseResponse }: { raw: string; signature: string; loseResponse?: boolean }) => {
    const [{ POST }, { NextRequest }] = await Promise.all([routes, requests]);
    const response = await POST(new NextRequest("https://synthetic.invalid/api/webhooks/whatsapp", {
      method: "POST", body: raw, headers: { "x-hub-signature-256": signature },
    }));
    assert.equal(externalCalls, 0, "maintenance attempted external HTTP");
    if (loseResponse && response.status === 200) process.exit(27);
    process.send?.(response.status);
  });
}
