# Delivery receipts and unread consistency

## Delivery policy

Provider receipts still require the existing authenticated webhook and tenant/channel
binding. They update **outbound** messages only: provider delivery is not evidence
that an operator read an inbound message. No read is inferred from a click or reply.

| Incoming receipt | Result |
| --- | --- |
| sent | Advances an initial state; cannot replace failed, delivered or read. |
| delivered | Advances sent/failed; cannot replace read. |
| read | Advances delivery and sets readAt only when missing. |
| failed/deleted/warning | Retains failed display before confirmed delivery; cannot erase delivered/read evidence. |
| Unrecognized state | Does not replace known evidence or infer a timestamp. |

The existing deleted/warning -> failed display mapping is retained; their first
diagnostics are distinguished by kind in the existing failure text. Duplicates do
not grow the text. A generic diagnostic may be enriched when details arrive later.
This is not a complete raw-receipt journal. Positive receipts never clear failure
diagnostics, and failure does not clear an existing readAt.

Updates run in the existing bounded Serializable DB-only transaction/retry helper,
with conditional message updates based on the observed state. No provider call is
inside a retried transaction. readAt records the first local observation of an
authorized read receipt, not a newly inferred/provider timestamp.

Campaign recipients keep their existing SENT/DELIVERED/FAILED vocabulary: read
maps to DELIVERED; analytics still uses Message.readAt for official reads. First
deliveredAt, failedAt and finishedAt evidence is preserved. A per-campaign row lock
coordinates receipt changes and cached counters in one transaction. Paused/canceled
campaigns retain their status; receipts can update their counters without resuming
dispatch. A later sent cannot erase delivery or a failure. Receipt diagnostics
remain available even when stronger delivery evidence wins the displayed status.

## Explicit inbox reading

The server captures the committed inboundEventSequence and server time at the
initial scoped lookup. The browser cannot supply/extend this boundary. The read
transaction locks that Conversation row, revalidates tenant/operator access and
marks only unread inbound messages whose event sequence is within the boundary.
Pre-sequencing history has a timestamp fallback, limited to messages with no event.
New sequenced messages cannot enter that fallback even with identical/backdated
createdAt values. Existing readAt values are never overwritten, and lastReadAt
cannot move backwards between concurrent operators/tabs.

ConversationInboundEvent sequence allocation, Message insertion, event and unread
increment now commit/roll back together. The later inbound metadata update does
not increment again or restore an old lastReadAt. Duplicate insertion rolls back
the increment. Read completion counts the actual remaining unread subset under
the same row lock, so a waiting inbound increments after that read commits.
This reconciles only the explicitly read conversation, not historical data in bulk.

Sending text/media/templates/campaign messages is not an inbox-read acknowledgment.
Those persistence paths and manual optimistic UI no longer clear unreadCount or
advance lastReadAt. Existing assignment, authority, transport and OutboundOperation
guards are unchanged. A separate explicit read still works normally.

List/detail DTOs expose the existing sequence as a decimal string (no bigint
precision loss). UI merging rejects older sequence/read-acknowledgment snapshots,
preventing delayed HTTP responses from hiding newer observed activity. This adds
no visual controls or polling. Reload existing tabs to load the updated client.

## Index, validation and rollback

The only migration creates the composite Message(conversationId,direction,readAt)
index **CONCURRENTLY**, allowing targeted unread updates/counts without hydrating
or repeatedly scanning the complete conversation history. There is no new column,
data backfill, repair job, trigger or business flag. The PostgreSQL test checks the
actual EXPLAIN index path. SQLite uses the equivalent Prisma index.

The migration is a single statement without an explicit transaction wrapper;
concurrent index construction must not be wrapped in BEGIN/COMMIT. It can wait for
old transactions and requires normal index-build disk/IO capacity. An interrupted
build can leave an invalid index: inspect validity and migration state before any
operator-approved retry. No production migration is executed during development.

Rollback the complete application patch together, not only the increment or its
callers (which would double-count or lose counts). The additive index may remain;
if removal is required, DROP INDEX CONCURRENTLY is the isolated index rollback.
Do not reverse timestamps, rewrite history or re-send a provider message. During a
mixed-version rollout old instances/tabs remain susceptible to the old race until
replaced; refresh the client and revalidate afterward.

Existing drift is not repaired globally. Receipts that arrive before local message
history exists still have no new durable receipt inbox in this patch; no delivery
or read evidence is invented for them. SSE/Socket.IO architecture, chatbot/AI
authority, commercial operations and OpenCredit capture settings are unchanged.
Tests use synthetic data, disposable databases and simulated/blocked transport.

The current UI requests `X-Qevora-Read-Ack: compact-v1`. The response contains only
read metadata and never hydrates message history. The client applies this metadata
without replacing contact, assignment or messages, rejecting older sequence/read
snapshots. Headerless legacy clients retain their detailed response outside the
read transaction; refresh old tabs to use the bounded acknowledgment path.

The existing full campaign-analytics volume suite hits its 20s transaction timeout
in the local Windows/PostgreSQL environment (27/28 pass). The same failure was
reproduced from the original origin/main snapshot without this index; the volume
case alone passes with unchanged limits. This preexisting local limitation is not
fixed or hidden by extending timeouts; the complete suite remains enabled in CI.
