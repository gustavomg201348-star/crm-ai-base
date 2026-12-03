# Transactional conversation closure

Base: 1ce41ffbdf808176bb91822484c72a6c4f27ed3c.

The authenticated conversation PATCH is the general status writer. Previously it
updated RESOLVED independently from shared authority and chatbot sessions. An
ACTIVE session and CHATBOT/AI authority could consequently authorize another
operation even after the conversation was resolved.

## Protocol

The status service snapshots input, locks the company-scoped conversation, then
rechecks the persisted actor and assignment ACL. It uses the existing serializable
authority transaction, deferred-audit flush, monotonic generation and audit core.
Existing authority transitions to CLOSED; legacy conversations without authority
remain legacy. ACTIVE/SUSPENDED sessions close and release their session slot,
pending processing events become DEAD, and cancellable outbox commands stop.
Only PREPARED/RESERVED outbound operations are canceled. DISPATCHING/UNKNOWN
records, their tokens and active slots are preserved exactly.

Repeated closure does not increment generation or session revision again. Audit,
session cleanup, cancellation and status update roll back together on failure.
AI is paused on closure and stays paused on explicit reopening. Reopening an
existing CLOSED authority restores only HUMAN (previous assignee) or HUMAN_QUEUE,
never AI/CHATBOT or an old session. The planner state is not reused/reactivated.

The internal status transition exception permits only closure or human/queue
reopening from CLOSED and repeats actor/assignment checks. Public authority APIs
retain their previous role/transition rules. Non-Meta/internal conversations still
support ordinary status changes without manufacturing WhatsApp authority.

## Dispatch and irreversible work

Outbound eligibility rejects non-active conversation status for AI/CHATBOT at
preparation, reservation and authorization. Other origins retain their existing
eligibility. The authority row lock serializes authorization against revocation:
closure first denies a new permit; authorization first leaves DISPATCHING as
already authorized external work. No claim of canceling an external request or
exactly-once external delivery is made.

A late provider result can be persisted, but cannot restore old authority or
trigger CLT handoff distribution unless that completion actually released the
still-active session. UNKNOWN requires existing audited administrative
reconciliation, including executor quiescence and evidence; no automatic resend.

An explicitly requested, already-authorized human send by the assigned agent may
resume HUMAN ownership from CLOSED. This preserves manual sending, not automated
session resumption. Ordinary campaigns retain their existing sender and
find-or-create-open-conversation behavior; no campaign eligibility is broadened.

## Status writer inventory

- General resolution/explicit reopen: conversation PATCH, now transactional.
- Inbound can select/create an open conversation and update PENDING; it cannot
  revive closed sessions or CLOSED authority. Authenticated admission requires
  HUMAN_QUEUE and an eligible conversation.
- Assignment and CLT admission/release already use the shared transaction/core.
- Automatic AI initiation already locks the conversation and validates status,
  generation and aiPaused; provider completion uses conditional status updates.
- Outbound history/manual/campaign persistence now advances only a currently
  PENDING row to OPEN instead of reapplying a stale snapshot status. Local inbound
  history also preserves the current status rather than copying a stale value.
  This protects a concurrent resolution without changing ordinary sending rules.
  Other inbound/OpenCredit product-specific status policies are unchanged; none
  may revive closed sessions or grant automation authority.

## Validation and rollout

Permanent PostgreSQL tests use only the explicitly disposable
qevora_authority_test database on loopback. They cover both authorization race
orders, preparation, reserved cancellation, retained in-flight/unknown work,
reconciliation, rollback, idempotence, reopen, actor/company ACL and actual PATCH.
The complete CLT integration adds late final-message completion after close/reopen
with ROUND_ROBIN eligible, proving no obsolete handoff assignment.

No schema/migration, editor, draft, simulator or generic runtime change. Rollback
is a reviewed code revert; closed sessions are not automatically reopened.
No production configuration or real Meta traffic is required by tests.
