# Chatbot activation controls (07D)

Base: dcc332eed7321f0f534791af0507d2c00f181270.

## Authorization is not a commercial release

The four administrative approvals are cumulative: Company general,
Company generic-commercial, visual Flow, and TriggerBinding. Missing child
records deny execution. All new controls default to false; epochs/revisions
start at zero. Publication and CONFIGURED bindings do not authorize execution.
ChatbotFlow.isActive retains its existing meaning and is never used as a switch.

There is an additional sealed PostgreSQL function,
qevora_chatbot_pilot_released(), which returns false. There is no API, environment
variable, startup action or UI control that releases it. SQLite always returns
false and rejects commercial sessions/operations independently. Only a separately
authorized 07E release may change this contract. No commercial activation is
part of this delivery.

Disposable integration databases explicitly assert that function is false
before replacing it locally to exercise simulated dispatch. Their URL guards
require loopback and the exact synthetic database name. This is test setup,
not an application release mechanism.

## Persistence and evidence

The single additive migration adds two Company counters, two administrative
models, and a nullable immutable Session approval reference. No backfill,
previous migration edit, published-definition edit, or legacy-session conversion
is performed. Scope uses composite FKs for company/control/flow/binding/user.
Binding approval pins its immutable configuration event, not a mutable pointer.
Each Session pins the exact approval event and its original published version.

ChatbotActivationEvent is append-only, including DELETE/TRUNCATE protection.
Its request ID is unique within a company. Canonical fingerprints include the
authenticated company and actor, the requested target, revision and action.
Conflicting replay is rejected; exact replay does not increment counters.
NOOP records also preserve the logical request identity without advancing epochs.

PostgreSQL mutation guards require matching before/after snapshots in a
same-root-transaction event. Database-generated transaction stamps work with
savepoints. Event actors must be real ADMINs of that company. Authorship,
authorization timestamps, scope, revision and epoch transitions are checked.
Deferred audit constraints are explicitly flushed through SET CONSTRAINTS ALL
IMMEDIATE by the existing authority storage layer before Prisma handles COMMIT.
No xmin/subtransaction inference or commit-success assumption is introduced.

SQLite has no equivalent deferred trigger mechanism. It instead inserts the
audit event first, and an AFTER INSERT trigger applies the exact corresponding
state change atomically. Direct row changes require that matching event and
cannot reuse it at a later revision. Required guards are bootstrapped explicitly
through activationDatabase, following the existing SQLite trigger pattern.
Services fail closed if the marker guard is absent. Commercial execution stays
unavailable in SQLite; its checks do not claim PostgreSQL concurrency semantics.

## Epoch matrix

| Change | Immediate fence | Fresh approval required |
| --- | --- | --- |
| General OFF | Generic company flag false and company epoch advances | Company, flow and binding |
| Commercial OFF/ON | Company epoch advances on each change | Flow and binding |
| Flow OFF/ON | Only that flow epoch advances | Its bindings |
| Binding OFF/ON | Only that binding epoch advances | New binding approval |
| Binding edit/archive | Pinned configuration event no longer matches | Reapprove edited binding; archive cannot run |
| Publish another version | No automatic binding/version change | Explicit configuration/approval to use it |
| Exact replay/NOOP | No new epoch or revision | None |

Integers are checked before increment: signed int32 revisions and signed int64
epochs. Exhaustion denies mutation; wraparound is never allowed.

## Lock order and shutdown

Administrative mutations take Company FOR UPDATE before touching controls or
bindings. Execution retains Company SHARE before channel, conversation, authority,
session and outbound locks, and revalidates approvals at admission, reserve and
dispatch authorization. Child approval reads are locked flow then binding.
Binding configuration writes take the same Company fence before binding locks.
The new database admission/authority/dispatch guards independently enforce the approval proof.

Read-only administrative projections take no execution locks, so an open
dashboard does not acquire the Company fence needed by emergency shutdown.
They are not execution permits.

The epoch fence and audit commit before session cleanup. Cleanup is bounded and
uses the existing session store, preserving its original authority generation.
It cancels PREPARED/RESERVED and closes affected sessions without overwriting a
later human generation. DISPATCHING and UNKNOWN retain their ledger and slot
until a valid outcome is known. A late authenticated receipt may reconcile the
ledger and record the message, but cannot continue the old turn.

Invalid approval proofs are durable recovery markers. The existing commercial
drain picks them up after a crash; no new worker, dispatcher, queue or scheduling
mechanism is created. Stale HANDOFF intents become DEAD. Their consumer also
rechecks the approval before automatic distribution.

General shutdown also preserves the existing CLT emergency behavior and closes
isolated sessions. Re-enabling the general gate is rejected while affected
legacy/isolated sessions still need cleanup, preventing resurrection across
an OFF/ON cycle. Generic-only shutdown never disables legacy CLT bindings.

An operation that already reached DISPATCHING may complete externally. This
design does not simulate cancellation of an irreversible provider call and
does not promise exactly-once external delivery. UNKNOWN is never blindly resent.

## API and UI

GET/PATCH /api/chatbot/activation-controls require ADMIN from the authenticated
session. Company and actor are never accepted from the request body. Mutations
require expectedRevision and requestId; enabling also requires confirmed=true.
The bounded body limit is 8 KiB. No provider tokens, message content, session
variables or customer records are returned. Reads are private/no-store and paged.

The same component/API are used by the Central and Disparos. Configured and
effective state are separate; pinned and latest published version are shown
separately. Enabling requires confirmation; emergency disable does not. The UI
waits for a server receipt and reloads canonical state, rejects older read
responses, and explicitly says when shutdown was not confirmed. A successful
fence with incomplete cleanup is reported as such.

The legacy ADMIN-only general endpoint delegates to the same audited service.
It cannot grant generic approval or a pilot release. No public API gains a
commercial admission or dispatch capability.

## Retention and rollback

This is not a transparent mixed-writer rolling upgrade: the older application
does not emit the new administrative audit. Deployment planning must first use
the old application's emergency control to close gates, drain and stop old
writers, then apply the migration and start the audited application together.
That controlled change window can pause legacy CLT and requires separate
operator authorization. Do not keep old control writers active against the new
guards or advertise zero-downtime writer compatibility. No such rollout is
performed by this implementation task.

Control/event FKs deliberately restrict deletion of associated companies,
flows, bindings and authoring users. Campaign binding retention already existed.
The team deletion endpoint now detects activation history and returns its
existing protected-history 409 instead of relying on a database error. The
remaining hard FK remains authoritative during races; there is no partial
multi-step user deletion.

Before an application rollback: close the general and generic gates with the
current audited API, verify their receipts, drain active sessions and stop old
processes. Verify that no PENDING generic HANDOFF intent remains before starting
the older consumer, which does not understand the new approval proof. Inspect DISPATCHING/UNKNOWN using authorized operations without
resending them. Preserve the additive schema and all audit rows. Do not drop
guards, erase history, clear slots or restore old approvals. The old application
cannot perform unaudited gate changes after this migration; keep gates closed
until the audited control service is restored. This is a fail-closed limitation
of application rollback, not authorization to run a down migration.

## Operational limits

Cleanup batches are bounded; many sessions can require multiple existing drain
cycles. A successful fence does not guarantee that all cleanup finished within
the HTTP request. All timings and timeouts of the authority infrastructure
remain unchanged. Administrative list pages contain at most 20 items.

General recovery reuses the actor recorded in the audited shutdown, not an
arbitrary administrator. A legacy disabled company without that audit can be
explicitly disabled again by its ADMIN to create an idempotent shutdown receipt.
No fabricated actor or authorization is used as a recovery fallback.

General reenable checks both ACTIVE legacy/isolated sessions and enabled legacy
CLT bindings while holding Company FOR UPDATE. A crash after the OFF fence but
before binding cleanup therefore returns CLEANUP_PENDING, even without sessions.
Cleanup revokes those bindings under Company SHARE before processing sessions.
One failed session leaves cleanupPending true without preventing other legacy
bindings/sessions from being retired. SQLite uses the same binding barrier.

Recovery does not borrow another user's identity. A demoted actor can still be
the historical author of the immutable shutdown; legacy binding cleanup does not
grant that actor any permission. Legacy session release retains the existing
runtime-actor contract. If a shared sandbox session requires a current ADMIN,
recovery remains fail-closed until a real ADMIN explicitly repeats GENERAL OFF.
That NOOP has its own audit event and legitimately supplies the new cleanup actor.
Reenable remains denied while the session is pending. Historical actors cannot
be deleted through normal administrative deletion while referenced by audit FKs.

See [the Railway rollout runbook](chatbot-activation-railway-rollout.md) for the
read-only deployment audit and the operational approval required before merging.

Pending HANDOFF validation also requires the pinned binding event to match the
binding's current CONFIGURED revision. Editing or archiving the binding retires
the old intent even after its session has closed; an old approval alone cannot
authorize assignment. Disposable PostgreSQL regressions reproduce both stale
assignments before this check and require DEAD intents with no assignment after it.

Campaign source-template capture remains unchanged from 07C. A technical
snapshot is not permission to admit or dispatch a chatbot. The four-level
authorization and pilot fence apply to the generic session/commands, not to a
new business rule for ordinary source-template delivery.

No production/customer data, credentials, Meta calls, production migrations,
merge or deployment are part of the validation. Commercial pilot authorization
and real-device homologation remain separate activities.

## Validation note: preexisting analytics timing

Linux validation uses Node 20.20.2, Prisma 5.22.0, tsx 4.20.6 and disposable
PostgreSQL 18.6. The original analytics suite was also executed from an untouched
archive of origin/main (dcc332e) against a separate fresh 48-migration cluster.
It passed 27/28: the 3,000-recipient scenario exceeded the unchanged 20-second
transaction timeout (20,414 ms reported by Prisma). The initial integrated run
also observed that timeout.

After the authorized fixture correction, analytics passed 28/28; its volume
scenario took 4,086 ms including setup. No dataset reduction, assertion change,
timeout change, analytics-service edit, retry loop, or query tuning was used.
The timing root cause remains unidentified, and a passing run is not proof
that the preexisting intermittent performance risk has been resolved.

Analytics and monitoring fixtures that intentionally change the Company chatbot
flag now use its audited administrative service. Their original assertions and
unrelated AI-flag setup remain intact.
