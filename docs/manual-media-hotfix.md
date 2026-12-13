# Durable manual media hotfix

## Incident and scope

Base: `25064aeb2057dd114c07604ebc20d6a76f618614` (PRs #286/#287).
The incident had a client disconnect during an initiated external dispatch, an
UNKNOWN media intention, an uploaded media ID, no provider message ID, and no
Message. An upload ID is not evidence of message acceptance or delivery.
No customer recordings or production rows are used as fixtures.

## Cancellation and receipt capture

Before dispatch, preserve upload cancellation, authenticated session validation,
scope/assignment/authority fences and a final signal check after authorization.
After initiation, the provider fetch has its own existing 15-second deadline,
not the browser signal. There is exactly one invocation, without transport retries.
The short admission transaction returns a promise descriptor; it does not await
the external response while holding its locks.

An HTTP response containing the provider message identity is acknowledged before
history projection. History capture runs independently of current operator ACL;
an operator who loses access cannot receive conversation metadata, but the
original already-authorized send can still be recorded. Capture failures retain
the durable fence/receipt for reconciliation. Message ID is deterministic and
completion is serialized. No human assignment or old authority is restored.

Manual text already uses its own 15-second signal and is unchanged. It still has
the general crash/lost-response limitation; this patch does not add text callbacks.

## Authenticated reconciliation

Official Meta reference:
https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status

The `biz_opaque_callback_data` field is returned only if supplied in the send
request. New intentions carry `receiptProtocol: 1` in their existing immutable
snapshot. Outbound media supplies `qevora-media-v1:<ledger-id>:<dispatch-token>`
(well below the documented 512-character bound). The random token is neither a
user identity nor an API permission and must never be logged.

On webhook reception, reverify the channel signature and reparse the signed raw
body. Require one matching status, provider message identity, original normalized
recipient digest, company, Meta channel binding, intention, token and protocol.
Missing/invalid evidence does not authorize inference or a second send.
The signed callback cannot be synthesized from timestamps or content similarity.

Lock order: Conversation -> Authority, if present -> ManualMediaSendIntent ->
native operation. A native HUMAN UNKNOWN operation receives a same-transaction
RECONCILE_UNKNOWN audit event attributed to its original actor. Its slot is
released on positive proof of dispatch; authority state/generation never change.
The native SENT state means dispatch acceptance, not device delivery.

Acknowledgement and history are independently recoverable: a history failure
leaves ACCEPTED with the provider identity and observed status; webhook handling
fails, allowing provider redelivery. Duplicate/out-of-order observations cannot
create another Message or downgrade delivery/read state. Failed delivery is
recorded as failed, not converted into a successful-delivery claim. Compact and
legacy responses expose providerStatus so the UI can retain the failed attachment.
No raw webhook bodies, recipient phone numbers or signatures are logged here.

For completed media, status updates select the exact persisted message ID from
the authenticated immutable intention, company and conversation. This also covers
legacy conversations with null channelId without weakening the shared webhook
delivery scope. A permanent counterexample reproduced sent instead of read before
this scoped correction; the receipt must not be correlated by destination alone.

No tables, columns, migrations, scheduler or new dispatcher are introduced.

## Operator interface

The media controller keeps a content/metadata fingerprint in memory, not storage.
Storage retains only the existing opaque intention ID. A different file cannot
silently reuse a pending intention. After reload/another tab, lacking the original
fingerprint is insufficient evidence to send: verify the existing intention or
deliberately create a new one. Double clicks are still single-flight.

Creating a new intention requires the existing explicit warning/confirmation. It
does not resend, cancel or delete the old server ledger. Draft/caption/attachment
remain present. An uncertain result never triggers automatic resend.

## Tests and CI

Permanent tests extend the existing CI suites, not parallel unexecuted files:

- `manual-media-delivery-postgres.integration.ts`: cancellation boundaries,
  late/early signed callbacks, timeout, duplicate/out-of-order/mismatched proof,
  UNKNOWN audit/slot release, transfer, failed projection, isolation and OS crashes.
- `manual-media-intent-client.test.ts`: differing files, explicit replacement,
  same-file retry, another tab/reload, single-flight and opaque-only storage.
- `scripts/test-manual-media-browser.mjs`: desktop/mobile pending media, no-resend
  verification, draft retention, different-file rejection before POST and deliberate
  replacement; all HTTP/provider responses are synthetic and external hosts blocked.

These TS suites are already explicit steps in `.github/workflows/ci.yml`; no
existing CI step, timeout, assertion or dataset is removed or relaxed.

The first PR CI exposed a fixture-only lifecycle error: a never-settling fake
transport had no referenced I/O handle, so Node could exit before the unreferenced
AbortSignal timeout fired. A standalone Linux/Node 20 reproduction confirmed exit
code 1 without active I/O and code 0 with simulated active I/O. The timeout test now
keeps a simulated connection alive with teardown, still waits the original 15
seconds, and additionally checks TimeoutError and elapsed time. No production
timeout or retry policy changed; the old CI execution was not rerun.

## PR #290 operational hardening

The pre-hardening PostgreSQL reproduction failed three new assertions: an
ordinary unassigned send no longer claimed its original operator, and both a
delivered and a failed historical receipt reopened a later PENDING conversation.
The pre-hotfix implementation assigned an unassigned conversation in its live
completion path; the early history-only completion had accidentally bypassed it.
An isolated executable comparison loaded the service from main commit
25064aeb2057dd114c07604ebc20d6a76f618614 in memory and ran it alongside the
hardened service against synthetic PostgreSQL fixtures. Both assigned the
original AGENT, opened the conversation and produced one dispatch and one Message.

History and operational permission are now separate. Receipt-only completion
creates the original Message and activity, advances delivery status and completes
the immutable intent. It does not assign an operator, open a conversation, or
rewrite current conversation/contact preview metadata. A reconciliation request
cannot reconstruct permission to perform these operational changes.

Only the original live send holds a process-local witness, captured at final
admission and enabled after that transaction successfully commits. On PostgreSQL
it contains hashed MVCC tuple identities for Conversation and User, the relevant
Contact/Channel scope and dispatch bindings, plus authority identity, generation,
state and owner. Completion
locks Conversation, then authority when present, and checks the witness, current
session authorization and request cancellation before applying the legacy
assignment/opening/preview effects. No new schema or persisted capability is
introduced. Same-value/ABA writes invalidate the PostgreSQL witness, even when
updatedAt is deliberately preserved. SQLite's development adapter instead checks
a hashed current-row snapshot, retaining its timestamp-based limitation for
same-timestamp ABA updates; this is not a claim of PostgreSQL-equivalent MVCC.

The original HTTP request may apply those effects after an earlier webhook has
already persisted history, but only if its live witness still matches. A failed
delivery never grants these effects. Closure, transfer, unassignment, authority
generation changes, user changes or session revocation prevent stale effects;
the valid historical Message still survives. The capability is not persisted or
recovered after process restart. Unrelated row changes conservatively suppress
operational projection rather than guessing that permission remains valid.

Deterministic tests use two Prisma clients and explicit barriers, not timing
retries. They cover both HTTP/webhook orders, a lost HTTP response after a signed
receipt, duplicate receipts, native finish, transfer/closure/unassignment during
DISPATCHING, UNKNOWN recovery, delivery failure, cancellation, revoked sessions,
and assignment/status ABA. Each checks one Message, one sent activity, one
provider dispatch, canonical resultFingerprint, and unchanged current authority
generation/owner. The expanded suite has 71 tests including its parent; the
original 120-second suite timeout and 15-second provider deadline are unchanged.

The live witness is deliberately conservative, not an external delivery
guarantee. After a crash or a later operational change, historical persistence
does not automatically claim an attendant or refresh the conversation preview.

A further red/green regression showed why Channel/Contact telemetry must not be
an MVCC authorization fence: another webhook updates lastWebhookReceivedAt, and
another channel can update the shared contact preview without revoking this send.
The witness therefore checks their authorization-relevant fields under locks,
not their whole-row xmin. Tests preserve assignment under unrelated telemetry,
while changed destination or channel credentials still suppress stale effects.
No historical production intent is modified by this patch or its synthetic tests.

## Limits and existing incident

This is not an exactly-once external delivery guarantee. A process can die before
the provider accepts a request, or before it stores/receives evidence. A signed
webhook may be missing, malformed, unavailable, or arrive after channel changes.
In those cases UNKNOWN remains fenced. No automatic transport retry exists.

The historical UNKNOWN has neither the new protocol/callback nor a provider ID
or linked native receipt. This patch cannot retroactively recover it. It must not
be promoted, deleted, or resent based on the customer replying to its content.
Recovery would require additional authentic, unambiguous external evidence.

## Reversal and rollout

This delivery is a review PR, not deployment authorization. There is no production
migration or flag change. Reverting the application patch preserves all ledger rows
and immutable snapshots; the old application ignores the extra snapshot property.
Old code cannot process the new recovery callback, so rollback can leave further
UNKNOWN/ACCEPTED entries pending. It must never clear or reopen those fences.
Keep a compatible receipt handler during a coordinated rollback where possible;
otherwise retain evidence and plan explicit reconciliation after restoration.
Human service and ordinary attachments remain available; no commercial activation,
OpenCredit worker, campaign rule or analytics change is part of this patch.
