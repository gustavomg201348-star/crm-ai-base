import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { AttendanceMutationClient, applyMutationMetadata, isStaleMutationSnapshot } from "./attendance-mutation-client";
import { mutationContract, mutationHeader, readContactMutation, readCompactMutation } from "./attendance-mutation-contract";
import { compactMutation, invalidMutationVersion, conversationMutationResponse } from "./conversation-mutation-response";
import { conversationResponseInclude, conversationInclude, mapConversation } from "./conversations";
import { AttendanceInteractionScope, readScopedAttendanceResponse } from "./attendance-interaction-scope";

const metadata = () => ({ id: "conversation", status: "OPEN", channelId: "channel", channel: "whatsapp", summary: null,
  aiMode: "OFF", aiProfile: null, aiPaused: true, aiLastSuggestion: null, unreadCount: 0, inboundEventSequence: "3",
  lastMessageAt: null, lastMessagePreview: null, lastInboundMessageAt: null, lastReadAt: null,
  createdAt: new Date(0).toISOString(), updatedAt: new Date(10).toISOString(), agent: null, assignmentStatus: "UNASSIGNED",
  contact: { id: "contact", name: "Synthetic", phone: "SYNTHETIC", email: null, cpf: null, internalNote: null,
    origin: "Synthetic", stage: "Synthetic", temperature: "WARM", owner: "Synthetic", lastMessage: null, tags: [] }, tags: [] });
const wire = (conversation = metadata()) => ({ mutation: { version: mutationContract, kind: "metadata_snapshot", history: "not_included", conversation } });
function gate<T>() { let resolve!: (v: T) => void;const promise = new Promise<T>(done => { resolve = done; });return { promise, resolve }; }

test("projection and negotiation are explicit; legacy history remains unchanged", async () => {
  assert.equal(conversationResponseInclude(false), conversationInclude);
  assert(!("messages" in conversationResponseInclude(true)));
  for (const header of ["", "compact-v0", "compact-v1, compact-v1", "COMPACT-V1"]) {
    assert.equal(invalidMutationVersion({ headers: new Headers({ [mutationHeader]: header }) })?.status, 400);
  }
  assert.equal(invalidMutationVersion({ headers: new Headers() }), null);
  assert(compactMutation({ headers: new Headers({ [mutationHeader]: "compact-v1" }) }));
  const conversation = { ...metadata(), messages: [{ id: "legacy" }], lastMessage: { id: "legacy" } } as unknown as ReturnType<typeof mapConversation>;
  const legacy = await conversationMutationResponse({ conversation }).json();assert.equal(legacy.conversation.messages.length, 1);
  const compact = conversationMutationResponse({ conversation }, true);assert.equal(compact.headers.get("cache-control"), "no-store");
  assert.equal(compact.headers.get("vary"), mutationHeader);
  const parsed = await compact.json();assert(!("conversation" in parsed));assert(!("messages" in parsed.mutation.conversation));
  assert.equal(readCompactMutation(parsed).conversation.id, "conversation");
});

test("compact contract rejects mixed, truncated, unsupported and sensitive metadata", () => {
  for (const change of [
    (v: ReturnType<typeof wire>) => { v.mutation.version = "unknown"; },
    (v: ReturnType<typeof wire>) => { v.mutation.history = "empty"; },
    (v: ReturnType<typeof wire>) => { Object.assign(v.mutation.conversation, { messages: [] }); },
    (v: ReturnType<typeof wire>) => { Object.assign(v.mutation.conversation.contact, { passwordHash: "SENSITIVE" }); },
    (v: ReturnType<typeof wire>) => { v.mutation.conversation.inboundEventSequence = "-1"; },
    (v: ReturnType<typeof wire>) => { v.mutation.conversation.unreadCount = -1; }
  ]) {const value = wire();change(value);assert.throws(() => readCompactMutation(value));}
  assert.throws(() => readCompactMutation({ ...wire(), conversation: metadata() }));
  const truncated = wire();delete (truncated.mutation.conversation as Partial<ReturnType<typeof metadata>>).channel;
  assert.throws(() => readCompactMutation(truncated));
  assert.throws(() => readCompactMutation({ ...wire(), delivery: { state: "COMPLETED", intentId: "intent" } }));
  assert.throws(() => readCompactMutation({ ...wire(), delivery: { state: "UNKNOWN", intentId: "intent" }, message: { id: "message", conversationId: "conversation" } }));
});

test("one call for compact, legacy upgrade and invalid success; never repeat external mutation", async () => {
  for (const [value, valid] of [[wire(), true], [{ conversation: { ...metadata(), messages: [], lastMessage: null } }, true], [{ mutation: { version: "other" } }, false]] as const) {
    let calls = 0;
    const client = new AttendanceMutationClient(async (_url, init) => { calls++;assert.equal(new Headers(init?.headers).get(mutationHeader), "compact-v1");return Response.json(value); });
    const pending = client.fetch("/api/conversations/conversation/tags", { method: "POST", body: "{}" });
    if (valid) assert.equal((await (await pending).json()).conversation.id, "conversation");else await assert.rejects(pending);
    assert.equal(calls, 1);
  }
});

test("native browser transport receives the global receiver", async () => {
  const client = new AttendanceMutationClient(async function (this: typeof globalThis) { assert.equal(this, globalThis);return Response.json(wire()); });
  assert.equal((await (await client.fetch("/api/conversations/conversation/tags", { method: "POST" })).json()).conversation.id, "conversation");
});

test("contact edits negotiate metadata only and preserve their independent request order", async () => {
  const contact = { id: "contact", name: "Synthetic", updatedAt: new Date(10).toISOString(), tags: [] };
  const wireContact = { contactMutation: { version: "contact-mutation.v1", kind: "metadata_snapshot", history: "not_included", contact } };
  readContactMutation(wireContact);
  assert.throws(() => readContactMutation({ contactMutation: { ...wireContact.contactMutation, contact: { ...contact, conversations: [] } } }));
  const a = gate<Response>(), b = gate<Response>();let calls = 0;
  const client = new AttendanceMutationClient(async () => ++calls === 1 ? a.promise : b.promise);
  const first = client.fetch("/api/contacts/contact", { method: "PATCH" }), second = client.fetch("/api/contacts/contact", { method: "PATCH" });
  b.resolve(Response.json(wireContact));const latest = (await (await second).json()).contact;
  a.resolve(Response.json(wireContact));const older = (await (await first).json()).contact;
  assert(!isStaleMutationSnapshot(latest));assert(isStaleMutationSnapshot(older));assert.equal(calls, 2);
  assert(!("conversations" in latest));assert(!("proposals" in latest));
});

test("durable confirmation requires persisted message identity; error receipts never become success", async () => {
  const value = { ...wire(), delivery: { intentId: "intent", state: "COMPLETED", canRetry: false }, message: { id: "message", conversationId: "conversation" } };
  assert.equal(readCompactMutation(value).conversation.id, "conversation");
  assert.throws(() => readCompactMutation({ ...value, message: { id: "message", conversationId: "other" } }));
  let sends = 0;
  const client = new AttendanceMutationClient(async () => { sends++;return Response.json({ delivery: { state: "ACCEPTED" } }, { status: 503 }); });
  const response = await client.fetch("/api/conversations/conversation/messages", { method: "POST" });
  assert.equal(response.status, 503);assert.equal((await response.json()).delivery.state, "ACCEPTED");assert.equal(sends, 1);
});

test("deterministic out-of-order mutations cannot rewind metadata; timeline/read state survives", async () => {
  const first = gate<Response>(), second = gate<Response>();let calls = 0;
  const client = new AttendanceMutationClient(async () => ++calls === 1 ? first.promise : second.promise);
  const a = client.fetch("/api/conversations/conversation/tags", { method: "POST" });
  const b = client.fetch("/api/conversations/conversation/transfer", { method: "PATCH" });
  second.resolve(Response.json(wire({ ...metadata(), updatedAt: new Date(20).toISOString() })));
  const newer = (await (await b).json()).conversation;
  first.resolve(Response.json(wire()));const older = (await (await a).json()).conversation;
  assert(isStaleMutationSnapshot(older));assert(!isStaleMutationSnapshot(newer));
  const current = { ...metadata(), updatedAt: new Date(20).toISOString(), unreadCount: 2, inboundEventSequence: "4",
    lastReadAt: new Date(15).toISOString(), messages: [{ id: "live", status: "read" }], lastMessage: { id: "live" } };
  assert.equal(applyMutationMetadata(current, older), current);
  const merged = applyMutationMetadata(current, { ...newer, unreadCount: 0, inboundEventSequence: "3" });
  assert.equal(merged.messages, current.messages);assert.equal(merged.lastMessage, current.lastMessage);
  assert.equal(merged.unreadCount, 2);assert.equal(merged.inboundEventSequence, "4");
});

test("scope fences logout, tenant switch and older page completion without replay", async () => {
  for (const change of ["logout", "conversation", "tenant"]) {
    const scope = new AttendanceInteractionScope();scope.select("key", "conversation");const signal = scope.conversationSignal("conversation");
    const response = gate<Response>();let calls = 0;
    const client = new AttendanceMutationClient(async () => { calls++;return response.promise; });
    const pending = readScopedAttendanceResponse(signal, () => client.fetch("/api/conversations/conversation/messages/media", { method: "POST" }));
    if (change === "conversation") scope.select("other", "other");else scope.resetSession();
    response.resolve(Response.json(wire()));assert.equal(await pending, null);assert.equal(calls, 1);
  }
});

test("newer metadata reads and contact edits fence old mutation snapshots", async () => {
  const response = gate<Response>();let calls = 0;
  const client = new AttendanceMutationClient(async () => ++calls === 1 ? response.promise : Response.json(wire()));
  const mutation = client.fetch("/api/conversations/conversation/tags", { method: "POST" });
  const ticket = client.beginRead();client.observeRead("conversation", ticket);
  response.resolve(Response.json(wire()));const snapshot = (await (await mutation).json()).conversation;
  assert(isStaleMutationSnapshot(snapshot));
  const newer = await (await client.fetch("/api/conversations/conversation/assign", { method: "PATCH" })).json();
  client.observeRead("conversation", ticket);assert(!isStaleMutationSnapshot(newer.conversation));
  client.invalidate("conversation");assert(isStaleMutationSnapshot(newer.conversation));
});

test("bounded ordering cache fails closed for an evicted response", async () => {
  const client = new AttendanceMutationClient(async () => Response.json(wire()));
  const value = (await (await client.fetch("/api/conversations/conversation/tags", { method: "POST" })).json()).conversation;
  assert(!isStaleMutationSnapshot(value));
  for (let i = 0; i < 2050; i++) client.invalidate("synthetic:" + i);
  assert(isStaleMutationSnapshot(value));
});

test("compact serialization strips internal fields at each public metadata boundary", async () => {
  const value = metadata();Object.assign(value.contact, { passwordHash: "SENSITIVE", providerScope: "SENSITIVE" });
  const conversation = { ...value, messages: [], lastMessage: null, internalSecret: "SENSITIVE" } as unknown as ReturnType<typeof mapConversation>;
  const response = await conversationMutationResponse({ conversation, secret: "SENSITIVE" }, true).json();
  assert(!JSON.stringify(response).includes("SENSITIVE"));readCompactMutation(response);
});

test("scoped UI mutations use negotiated transport without replacing the history controller", () => {
  const page = readFileSync("src/app/page.tsx", "utf8");
  assert.match(page, /^"use client"/);assert.match(page, /new AttendanceMutationClient\(fetch,/);
  assert.match(page, /mutateAttendance\(`\/api\/conversations\/\$\{conversationId\}\/messages\/media/);
  assert.match(page, /isMutationSnapshot\(next\)/);assert.match(page, /AttendanceTimeline/);
  const service = readFileSync("src/lib/manual-text-delivery.ts", "utf8");
  assert.match(service, /conversationResponseInclude\(input.compactResponse\)/);
  assert.match(service, /state: "COMPLETED"/);assert.match(service, /"manual-text:" \+ row.id/);
});
