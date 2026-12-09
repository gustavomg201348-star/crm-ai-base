# Conversation state consistency

Audited base: ea51e941d9105dabe6a51afc2564b11ac1d560a4 (origin/main).

## Findings and correction

The original arbitrary-status PATCH finding is already guarded at this base by
the PR #271 status service: unknown status returns 400 and RESOLVED uses the
shared authority transaction. This patch preserves that protection; it does not
claim that the current service still accepts arbitrary states.

Remaining entry gaps: POST /api/conversations passed an unvalidated caller status
to a create/reuse helper, and malformed PATCH roots were treated as absent fields.
The helper now rejects invalid runtime status even if a reusable conversation
exists. POST validates before contact creation/mutation. PATCH validates its JSON
object and only status/summary fields; attempts to add agentId, authority,
aiPaused or other protected fields are rejected rather than acknowledged.

A separate directly related race existed in inbound completion: an unconditional
PENDING update could follow a concurrent RESOLVED commit. The update is now
conditional on the current active/sales lane. Receipt metadata can still finish,
but cannot restore PENDING from an old snapshot. This matches the existing
conditional PENDING -> OPEN rule for accepted outbound history.

## Recognized states and transition matrix

The shared runtime contract recognizes exactly OPEN, PENDING, BOT, SOLD, RESOLVED.
No state is added, removed, renamed or normalized from arbitrary user text.
Case differences, whitespace, empty strings, null, objects and other types are
invalid status inputs. Omission means no status change. An empty PATCH object is
a true record no-op after transactional ACL checks; summary-only editing remains.

| From / To | OPEN | PENDING | BOT | SOLD | RESOLVED |
| --- | --- | --- | --- | --- | --- |
| OPEN | L | L | L | L | C |
| PENDING | L | L | L | L | C |
| BOT | L | L | L | L | C |
| SOLD | L | L | L | L | C |
| RESOLVED | H | H | H | H | I |

- L: existing lane/category change; does not itself grant AI/CHATBOT authority.
- C: protected resolution, AI pause, authority CLOSED when present, closure of
  active/suspended chatbot sessions and cancellation of future/cancellable work.
- H: explicit reopening; existing CLOSED authority becomes HUMAN for the existing
  owner or HUMAN_QUEUE without an owner. AI stays paused. Closed sessions, old
  generations and pending work are never resumed by this operation.
- I: idempotent protected closure/cleanup, without another authority generation or
  revision for an already closed session.

These are the existing legitimate transitions, not new business rules. SOLD is a
sales lane, not a synonym for RESOLVED. BOT is a lane, not a grant of authority.
CLOSED belongs to ConversationAuthority/ChatbotSession, never Conversation.status.
An existing CLOSED authority takes precedence over the displayed lane: a non-
resolved target still reopens only human/queue authority. Legacy/internal rows
without authority remain legacy/internal; no WhatsApp authority is manufactured.

## Writers and readers audited

| Path | Existing policy retained |
| --- | --- |
| conversations/[id] PATCH -> conversation-status.service | Validated states; company row lock, fresh actor/assignment ACL, Serializable transaction, shared status-intent authority core. |
| conversations POST -> conversation-lifecycle.service | Create requested recognized state/default OPEN or reuse the existing open/sales conversation without changing its state. Channel/tenant selection remains unchanged. |
| inbound-message | Select/reuse OPEN/PENDING/BOT/SOLD for the correct channel; create PENDING when no eligible row exists. A previously selected row cannot be resurrected after concurrent resolution. |
| conversation-message.service, manual-text-delivery, campaigns | Advance only a currently PENDING conversation to OPEN; late history cannot overwrite RESOLVED. Safe-send/idempotency remains unchanged. |
| lead-assignment, human-conversation-authority | Assignment/transfer/return use existing actor, ownership, generation and authority rules; they do not create new status names. |
| conversation-authority.service | Internal transitions and human handoff can set PENDING under their existing transaction; CLOSED/session cleanup remains protected. |
| chatbot-clt-session-runtime, chatbot-generic-session-store | Existing admission, BOT/category behavior, ownership, human handoff, emergency/company/campaign gates and terminal-session rules remain unchanged. |
| ai-attendant.service | Automatic completion uses its existing conditional active-state BOT update and definitive dispatch authorization; no AI policy is changed. |
| OpenCredit materializer/bootstrap/AI adapters | Existing literal OPEN/BOT handoff/status writes are recognized; capture, worker and commercial controls are untouched. |
| conversation-list.service, conversations DTOs, status tabs, dashboard | Existing five states and counts remain. ALL is a read filter only; unknown/duplicate status query parameters now return 400. |
| notifications/SSE/Socket.IO | Existing publications, refetch and tenant/operator scopes remain; no new event bus, layout, polling or status command is added. |

## Concurrency and authority

The status writer retains the existing conversation-row lock, Serializable retry,
deferred-audit flush, actor/assignment revalidation and authority generation rules.
Concurrent explicit close/reopen follows a safe serial order. A reopen authorized
after closure is allowed but cannot recreate automation authority or revive the
session. Invalid input never reaches a status write or cleanup transaction.

The inbound correction adds one bounded, company-scoped conditional UPDATE before
the existing metadata update for an unhandled first receipt; duplicate replay
continues to return earlier. No table lock, provider call, schema or migration is
introduced. Inbox counts/sequences and persistence are unchanged. The rest of the
inbound/contact/notification workflow is not converted into a new transaction.

Already DISPATCHING/UNKNOWN outbound operations retain their irreversible permits
and existing reconciliation policy. Resolution cancels PREPARED/RESERVED work;
it does not promise cancellation of an already dispatched provider request.

## Historical data and limits

Only synthetic invalid history was inspected. Recognized filters/counts exclude
an invalid stored status; ALL/detail still expose the original historical value
instead of inventing a replacement. Legacy authority adoption rejects unknown
historical status. Reads do not repair rows. A future explicitly authorized,
per-record valid status edit can restore one row through the existing ACL/status
service; no bulk repair, scan or production update is part of this PR.

The Prisma column remains String; direct SQL/ORM bypassing application boundaries
can still create bad historical data. Adding a DB constraint would require a
separate inventory/cleanup/rollout plan and migration, which is not necessary for
this scoped application correction. Historical invalid values can have incomplete
UI labels/count visibility until separately reviewed. The legacy channel-less
inbound selector and broader contact-creation payload/atomicity are unchanged;
they should be considered separately, not silently normalized here.

## Validation and reversal

Synthetic PostgreSQL tests cover all 25 transitions, invalid inputs with no record
mutation, POST validation before contact writes, reuse/default creation, summary/
no-op, tenant/operator ACL, transfer/return, BOT without authority grant, filters/
counts and historical rows. Deterministic barriers and observed row locks cover
explicit close/reopen and inbound completion after resolution. PR #271 tests also
cover active AI/chatbot closure, canceled future work, retained in-flight/unknown
permits, rollback, old-generation fencing and all human-only reopening lanes.

Publish through normal review; no merge/deploy is performed by this task. Rollback
is a revert of the complete isolated application commit followed by an approved
deployment. There is no schema/data rollback. Reverting restores the POST/input
gaps and late-inbound race; it must not reopen closed sessions, rewrite history,
retry uncertain sends or reactivate OpenCredit capture.
