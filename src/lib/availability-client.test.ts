import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createAvailabilityClient, watchAvailabilityChanges } from "./availability-client";
import { isAvailabilitySnapshot, isAvailabilityVersion, type AvailabilitySnapshot } from "./availability-contract";
const row = (status: AvailabilitySnapshot["availabilityStatus"] = "OFFLINE", version = 1): AvailabilitySnapshot => ({
  userId: "synthetic-user", availabilityStatus: status, updatedAt: new Date(version).toISOString(), lastSeenAt: new Date(version).toISOString(), fallback: false });
const barrier = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };
function client(fetcher: typeof fetch, initial?: AvailabilitySnapshot) {
  let state: { snapshot: AvailabilitySnapshot | null; busy: boolean; error: string } = { snapshot: initial ?? null, busy: false, error: "" };
  const events: typeof state[] = [];
  const controller = createAvailabilityClient({ userId: "synthetic-user", endpoint: "/api/users/me/status", fetch: fetcher, initial,
    onState: next => { state = next; events.push(next); } });
  return { ...controller, state: () => state, events };
}
test("contract rejects unconfirmed fallbacks, wrong user and invalid versions", () => {
  assert(isAvailabilitySnapshot(row(), "synthetic-user")); assert(isAvailabilityVersion(null));
  for (const value of [undefined, 0, "bad", "2026-02-30T00:00:00.000Z"]) assert(!isAvailabilityVersion(value));
  for (const value of [{ ...row(), fallback: true }, { ...row(), availabilityStatus: "UNKNOWN" }, { ...row(), userId: "other" }, { ...row(), updatedAt: null }]) assert(!isAvailabilitySnapshot(value, "synthetic-user"));
});
test("success displays confirmed persisted status and sends the observed version", async () => {
  let stored = row(), writes = 0;
  const c = client(async (_url, init) => {
    assert.equal(init?.cache, "no-store");
    if (init?.method === "PATCH") { writes++; assert.deepEqual(JSON.parse(String(init.body)), { status: "ONLINE", expectedUpdatedAt: row().updatedAt }); stored = row("ONLINE", 2); }
    return Response.json({ status: stored });
  }, stored);
  await c.change("ONLINE"); assert.equal(writes, 1); assert.equal(c.state().snapshot?.availabilityStatus, "ONLINE"); assert.equal(c.state().error, "");
});
test("failed persistence reconciles actual OFFLINE without optimistic ONLINE", async () => {
  const c = client(async (_url, init) => init?.method === "PATCH" ? Response.json({ error: "USER_SETTINGS_UPDATE_FAILED" }, { status: 503 }) : Response.json({ status: row() }), row());
  await c.change("ONLINE"); assert.equal(c.state().snapshot?.availabilityStatus, "OFFLINE"); assert(c.state().error);
  assert(c.events.every(s => s.snapshot?.availabilityStatus !== "ONLINE"));
});
test("lost response after COMMIT reconciles ONLINE with one PATCH, never retries it", async () => {
  let stored = row(), writes = 0;
  const c = client(async (_url, init) => { if (init?.method === "PATCH") { writes++; stored = row("ONLINE", 2); throw Error("SYNTHETIC_LOST_RESPONSE"); } return Response.json({ status: stored }); }, stored);
  await c.change("ONLINE"); assert.equal(writes, 1); assert.equal(c.state().snapshot?.availabilityStatus, "ONLINE"); assert(c.state().error);
});
test("unavailable reconciliation clears stale ONLINE and unknown cannot send a PATCH", async () => {
  let writes = 0;
  const c = client(async (_url, init) => { if (init?.method === "PATCH") writes++; throw Error("SYNTHETIC_CONNECTION_FAILURE"); }, row("ONLINE"));
  await c.change("PAUSED"); assert.equal(c.state().snapshot, null); assert(c.state().error);
  await c.change("ONLINE"); assert.equal(writes, 1);
});
test("legacy HTTP 200 fallback is not accepted as confirmed availability", async () => {
  const c = client(async (_url, init) => Response.json({ status: init?.method === "PATCH" ? { ...row("ONLINE"), fallback: true } : row() }), row());
  await c.change("ONLINE"); assert.equal(c.state().snapshot?.availabilityStatus, "OFFLINE"); assert(c.state().error);
});
test("out-of-order reads cannot overwrite a newer persisted snapshot", async () => {
  const entered = barrier(), release = barrier(); let calls = 0;
  const c = client(async () => { if (++calls === 1) { entered.release(); await release.promise; return Response.json({ status: row("ONLINE", 1) }); } return Response.json({ status: row("PAUSED", 2) }); });
  const older = c.refresh(); await entered.promise; await c.refresh(); release.release(); await older;
  assert.equal(c.state().snapshot?.availabilityStatus, "PAUSED");
});
test("an older server version cannot downgrade confirmed availability even in a later HTTP response", async () => {
  const c = client(async () => Response.json({ status: row("ONLINE", 1) }), row("PAUSED", 2));
  await c.refresh(); assert.equal(c.state().snapshot?.availabilityStatus, "PAUSED");
});
test("failed reconciliation after conflict never claims the state was reloaded", async () => {
  const c = client(async (_url, init) => Response.json({ error: "CONFLICT" }, { status: init?.method === "PATCH" ? 409 : 503 }), row());
  await c.change("ONLINE"); assert.equal(c.state().snapshot, null); assert(!c.state().error.includes("recarregado"));
});
test("a read started before mutation cannot overwrite its confirmed result; double click sends once", async () => {
  const entered = barrier(), release = barrier(), mutation = barrier(), finish = barrier(); let gets = 0, writes = 0;
  const c = client(async (_url, init) => {
    if (init?.method === "PATCH") { writes++; mutation.release(); await finish.promise; return Response.json({ status: row("PAUSED", 2) }); }
    if (++gets === 1) { entered.release(); await release.promise; return Response.json({ status: row("ONLINE", 1) }); }
    return Response.json({ status: row("PAUSED", 2) });
  }, row("ONLINE"));
  const oldRead = c.refresh(); await entered.promise; const change = c.change("PAUSED"); await mutation.promise;
  await c.change("OFFLINE"); release.release(); await oldRead; finish.release(); await change;
  assert.equal(writes, 1); assert.equal(c.state().snapshot?.availabilityStatus, "PAUSED");
});
test("two tabs use CAS and reload a conflicting persisted state rather than blind overwrite", async () => {
  let stored = row(), accepted = 0;
  const transport: typeof fetch = async (_url, init) => {
    if (init?.method === "PATCH") {
      const b = JSON.parse(String(init.body));
      if (b.expectedUpdatedAt !== stored.updatedAt) return Response.json({ error: "CONFLICT" }, { status: 409 });
      stored = row(b.status, 2); accepted++;
    }
    return Response.json({ status: stored });
  };
  const a = client(transport, stored), b = client(transport, stored);
  await Promise.all([a.change("PAUSED"), b.change("ONLINE")]);
  assert.equal(accepted, 1); assert.equal(a.state().snapshot?.availabilityStatus, "PAUSED"); assert.equal(b.state().snapshot?.availabilityStatus, "PAUSED"); assert.match(b.state().error, /outra sessão/);
});
test("unmounted or changed-company client cannot publish a late response", async () => {
  const entered = barrier(), release = barrier();
  const c = client(async () => { entered.release(); await release.promise; return Response.json({ status: row("ONLINE") }); });
  const pending = c.refresh(); await entered.promise; c.dispose(); release.release(); await pending; assert.equal(c.events.length, 0);
});
test("focus, reconnection, visibility and cross-tab invalidation reread; cleanup removes timers/listeners", () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const w = new EventTarget(), d = Object.assign(new EventTarget(), { hidden: false }); let timer: (() => void) | undefined, cleared = false, reads = 0;
  Object.assign(w, { setInterval: (fn: () => void, ms: number) => { assert.equal(ms, 30000); timer = fn; return 1; }, clearInterval: () => { cleared = true; } });
  Object.defineProperty(globalThis, "window", { value: w, configurable: true }); Object.defineProperty(globalThis, "document", { value: d, configurable: true });
  try {
    const stop = watchAvailabilityChanges(() => { reads++; });
    w.dispatchEvent(new Event("focus")); w.dispatchEvent(new Event("online")); w.dispatchEvent(new Event("offline")); d.dispatchEvent(new Event("visibilitychange"));
    const hint = Object.assign(new Event("storage"), { key: "qevora-availability-changed" }); w.dispatchEvent(hint); timer!(); assert.equal(reads, 6);
    d.hidden = true; w.dispatchEvent(new Event("focus")); assert.equal(reads, 6); d.hidden = false;
    stop(); assert(cleared); w.dispatchEvent(new Event("online")); w.dispatchEvent(new Event("offline")); w.dispatchEvent(hint); d.dispatchEvent(new Event("visibilitychange")); assert.equal(reads, 6);
  } finally {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window");
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument); else Reflect.deleteProperty(globalThis, "document");
  }
});
test("UI binds confirmed availability, disables pending/unknown state and preserves Team load generation", () => {
  const page = readFileSync("src/app/page.tsx", "utf8"), team = readFileSync("src/app/components/settings/TeamPage.tsx", "utf8");
  assert(!page.includes("setMyAvailability(status)")); assert(page.includes('disabled={disabled || value === null}'));
  assert(page.includes('value={myAvailability.snapshot?.availabilityStatus ?? null}')); assert(page.includes("setAppError(myAvailability.error)"));
  assert(team.includes("invalidateReads();")); assert(team.includes("createAvailabilityClient")); assert(team.includes("availabilityUpdatedAt")); assert(team.includes("await load();"));
  for (const name of ["LeadDistributionPage", "AutomationControlCenter"]) {
    const monitor = readFileSync(`src/app/components/automation/${name}.tsx`, "utf8");
    assert(monitor.includes("watchAvailabilityChanges")); assert(monitor.includes("availabilityRefresh"));
  }
});
