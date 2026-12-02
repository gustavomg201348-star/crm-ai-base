# Durable manual text delivery

Both attendance text routes require a UUID v4 `intentId`. The browser creates
it once before a request, coalesces double clicks synchronously, and preserves
only that ID in sessionStorage scoped to tenant/operator/conversation. Retries
retain the ID. Success releases it: two deliberate identical messages have two
different intentions and remain allowed. An old browser tab must reload if the
server reports SEND_INTENT_REQUIRED; there is no unsafe compatibility fallback.

ManualTextSendIntent is necessary for legacy conversations: OutboundOperation
requires native authority and an exclusive HUMAN owner. Automatically adopting
that authority for every legacy send would change assignment/AI behavior.
The new receipt does not grant authority. Existing CLT/native human sends still
use withCltHumanSend/OutboundOperation with a stable internal attempt key and
the same guards. Media, templates and campaigns retain their existing paths.

## Protocol

- Creation and recipient/conversation preparation are atomic, with a unique
  (companyId,intentId), operator binding and immutable request fingerprint.
- PREPARED -> DISPATCHING is a conditional database update. Only its winner
  may attempt transport. No transaction retry encloses the provider request.
- Failure known to precede transport may restore PREPARED for the same intent.
- Once transport is invoked, timeouts, lost responses or missing provider IDs
  are UNKNOWN, never an automatic resend. The text request has a 15s timeout.
- A reliable provider ID is persisted as ACCEPTED before history finalization.
  Message, activity, conversation metadata and COMPLETED commit atomically.
- Replay/reconcileOnly uses the durable receipt to finalize local history,
  without calling Meta. A native OutboundOperation SENT receipt is also valid
  evidence. Its existing UNKNOWN reconciliation guards are not weakened.
- Late reconciliation does not replace a newer conversation preview, clear
  newer unread activity or restore an outdated assignment.
- A crash while DISPATCHING remains uncertain. Elapsed time is not evidence
  of rejection, and no maintenance worker reopens that intention.

If every database write fails after external acceptance, that acceptance may
not be durably recoverable. The preexisting DISPATCHING fence still prevents
redispatch. Exactly-once external delivery cannot be promised without a
provider-supported guarantee/transaction. No client-supplied acceptance or
provider ID is trusted as evidence.

## Operator workflow and privacy

The UI distinguishes not dispatched, accepted/history pending and uncertain.
“Verificar envio sem reenviar” performs reconciliation only. Creating a new
intention while one is pending requires explicit confirmation and does not send
anything by itself. It may represent a deliberate duplicate; check the history
and external evidence first. A different browser/device with no retained ID is
a separate intention, not content deduplication.

Receipts store the intended text and quoted context under the same tenant and
operator scope as attendance; browser storage contains no text/phone/secret.
Standalone channel sends may prepare the legitimate local Contact/Conversation
before transport; a later failure preserves those records rather than deleting them.
Credentials, signatures and raw provider responses are not stored in receipts
or logged. Retention of receipts is not automated by this patch.
Physical deletion of referenced actors, channels, contacts or history is restricted
by the receipt's foreign keys. A delivery-status webhook received before local
history reconciliation may not be associated retroactively; acceptance is not
presented as proof of delivery or reading.

## Migration and rollback

Deploy the additive migration before the new routes. PostgreSQL validates
tenant/actor/channel bindings, scope, receipt uniqueness, immutable intent and
state transitions; the service also enforces them for SQLite. No migration or
production configuration is executed by this PR's development procedure.

Before reverting to an older, unprotected sender, stop new text submissions and
reconcile all nonterminal intents using reliable evidence. Preserve the table,
receipts and history; do not drop them or reopen UNKNOWN automatically. Reverting
the application alone must not be used as a retry mechanism. Native UNKNOWN
operations may still require the existing audited administrative reconciliation.

Similar unprotected legacy media/template/standalone provider paths require
separate audits/PRs; this change does not claim to protect those transports.
