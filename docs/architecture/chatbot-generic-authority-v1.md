# Generic chatbot sandbox authority (06D)

## Boundary

Base: `a1b21da384bf5921105c490dff1b50d4382cff0f` (PRs 271-273).
This is an internal sandbox protocol, not commercial activation. There are no
HTTP endpoints, workers, transport calls or new dispatcher. The existing generic
session store, pure planner, ConversationAuthority and OutboundOperation ledger
are reused. The CLT dispatcher still excludes generic sessions/operations.

The existing company `cltChatbotEnabled` emergency gate also fences this protocol.
No flag is enabled by this change. Only an authenticated database ADMIN may use
the internal sandbox protocol. User permission, authority, assignment and an
operation reservation remain separate concepts.

## Admission and locks

`createIsolatedChatbotSessionStore(database, {actorUserId, receipts})` selects the
new protocol explicitly. Omitting the options retains the 06C synthetic fixture
protocol. A checkpoint pins which protocol owns a session; the two APIs cannot
finish each other's work.

Explicit `initialize` creates only an audited sandbox HUMAN_QUEUE. `create`
checks the company gate, sandbox channel, open/unassigned/non-paused conversation,
immutable published version and free authority slot. It creates the exclusive
session and admits CHATBOT with generation CAS in the same transaction.
The real ADMIN is the audit actor; runtimeActorId, campaignId and recipientId
remain NULL. There are no artificial users or campaigns.

New admission/reservation/authorization lock Company FOR SHARE, Channel FOR SHARE,
Conversation FOR UPDATE, then ConversationAuthority FOR UPDATE. Transactions use
the existing Serializable/short timeout/bounded pre-effect conflict policy;
SET CONSTRAINTS ALL IMMEDIATE checks deferred audits before Prisma COMMIT.
No retry policy or timeout is increased. Exhausted conflicts surface as errors,
never as a successful send.

`reserve` takes the first non-SENT command only, PREPARED -> RESERVED, with the
unique authority slot and a 30-second token lease. `authorize` independently
rechecks scope, company gate, session expiry, conversation status/assignment,
immutable version, causal prefix, token, slot and generation before DISPATCHING.
It returns an inert command, never calls a transport. Expired reservations are
canceled by explicit recovery, not dispatched. Expired DISPATCHING becomes
UNKNOWN, retaining its slot/token. There is no automatic resend.

## Human priority and emergency stop

The shared authority core remains the single transition/audit implementation.
A human transition revokes future operations and closes an active generic session.
It cannot undo an external action already initiated. DISPATCHING and UNKNOWN
are preserved; later receipts may settle only the ledger, never restore authority
or advance a closed/stale session.

Disabling the existing company gate closes generic ACTIVE sessions, clears their
activeConversationId, dead-letters pending events and cancels PREPARED/RESERVED
operations atomically with the flag. Re-enabling never resurrects these sessions.
The stop transaction deliberately does not acquire conversation/authority locks:
it must not invert their lock order. A fenced CHATBOT authority can therefore
remain until explicit per-session `recover`/`close` releases it with an audit and
generation CAS. This retained authority cannot authorize new work while disabled;
human takeover remains available. No new scheduler is introduced.

## Authenticated sandbox evidence

`createSandboxReceiptVerifier` takes an explicit server-only 32-256 byte key,
copies it and accepts only HMAC-SHA256 authenticated bounded JSON. There is no
environment/default key and no Meta issuer. Its non-serializable capabilities
belong to one verifier instance (WeakMap); constructing an object with evidenceId
or using another verifier cannot forge authentication.

The receipt binds issuer, evidenceId, company/channel/conversation/session,
operation, sequence, logicalKey, immutable payload fingerprint, generation,
reservation token, observedAt, outcome and synthetic provider ID. Timestamp is
bounded by operation creation and database now, not by a mutable recovery time.
The trusted sandbox adapter attests observation after authorization with that
token. This is NOT evidence of WhatsApp delivery. There is no real Meta adapter.

`finish` accepts SENT/FAILED evidence for DISPATCHING only. UNKNOWN additionally
requires explicit executorTerminated and a reconciliation idempotency key; it
records a scoped RECONCILE_UNKNOWN event atomically with settlement. The evidence
digest is the result fingerprint. Identical replay is a no-op; conflicting
outcomes/tokens/scopes fail. UNKNOWN is never returned to a dispatchable state.
Reference-only synthetic reconciliation and synthetic completion are forbidden
on shared-authority sessions.

The same server verifier/key must be retained during a test-adapter lifecycle;
after restart, authenticate the original signed bytes again. Capabilities are not
persisted. Keys and evidence are never logged. A future real provider adapter
requires separate authorization, provenance validation and security review.

## Finalization

Only all required causal SENT receipts permit semantic commitment. HANDOFF and
END close the session, clear its exclusive slot, mark the event PROCESSED, and
release its still-owned generation to HUMAN_QUEUE in the SAME transaction.
Both keep conversation status and assignment unchanged and set aiPaused=true.
HANDOFF targets the existing conceptual DEFAULT queue (no physical queue table,
no automatic employee assignment). END never resolves the conversation or
reactivates AI. A human/stale generation is never overwritten during recovery.

## Migration and SQLite

`20261204120000_chatbot_generic_authority_guard` replaces only
`qevora_authority_guard()` and adds three trigger bindings to that function. It
does not add tables/columns, backfill or edit previous migrations.

Before: CHATBOT admission requires the existing active CLT session with non-NULL
runtimeActorId. After: that exact branch remains, OR an exclusive ACTIVE,
unexpired GENERIC_ISOLATED_V1 session with NULL actor/campaign, semanticRevision
0..100, matching company/channel/contact/conversation and published version can
be admitted on sandbox. Existing matrix, scope, generation and audit guards stay.

The three additional bindings pin provider on generic session/operation INSERT
(FOR SHARE) and reject Channel.provider changes once any generic binding exists.
This covers the race that a provider check alone or FK key-share would not fence.
It deliberately also pins channels containing historical generic rows.

SQLite uses the same service protocol and explicit guard bootstrap from
`prisma/sqlite/conversation-authority-guards.sql` and `chatbot-generic-guards.sql`
after db push on a disposable database. Its added triggers enforce admission,
matrix/generation, provider pin, immutable binding, retained ledger and scoped
reconciliation fingerprint. SQLite serializes writers; it does not emulate
PostgreSQL row locks or deferred transaction-audit triggers. Production remains
PostgreSQL. SQLite guard installation is mandatory for this internal protocol;
Prisma db push alone does not install triggers.

## Rollback

Prefer application rollback while retaining the additive migration: legacy CLT
and old callers remain compatible, and old commercial dispatchers ignore generic
rows. Disable the gate, explicitly close/recover all sandbox sessions and
reconcile uncertain operations before any future sandbox reuse. Retain ledger,
audit and provider pins; do not delete UNKNOWN or fabricate FAILED outcomes.
Do not blindly restore the old function: its new trigger bindings must be handled
as well. A database rollback would require a separately authorized offline plan,
no active/uncertain generic work, and restoration of the previous function and
trigger bindings together. This delivery performs no production migration.

## Validation and remaining boundaries

Local Node 20.20.2 / Prisma 5.22 / PostgreSQL 18 validation:

- 21 sandbox-authority scenarios on PostgreSQL and the same 21 on SQLite.
- 60 shared-authority/human checks on PostgreSQL, 51 on SQLite.
- 18 complete CLT runtime scenarios with simulated transport.
- 50 conversation closure / automatic AI dispatch checks.
- 14 foundation, 30 durable correlation, 6 previous generic persistence checks.
- 76 planner/foundation/CLT contract checks, 199 inbound/correlation/OpenCredit
  units and 10 original OpenCredit PostgreSQL scenarios.
- Original 06C store source loaded from base via `git show` and executed in
  memory against the new migration: create, START, synthetic completion and END
  passed without any external call (application rollback compatibility probe).

The last lease-expiry scenario delays version validation inside the transaction
and confirms that expiry is checked again before authorization; no timeout was
increased. Test results are provider-specific runs, not a claim of 556 unique
business scenarios. Full remote CI remains a publication acceptance gate.

The same integration suite runs on separate disposable PostgreSQL and SQLite
databases in CI, including independent-client races, provider switch, shutdown,
late receipts, authenticated reconciliation and both finalizations. Existing
CLT/foundation/correlation/authority/OpenCredit CI steps are preserved.

During development, running 06C and 06D suites concurrently on one database
exhausted bounded Serializable retries in two cases. They now use separate CI
databases; intended same-conversation races remain explicitly tested. No timeout,
fixture size or assertions were weakened. The first draft-version fixture was
also corrected to create a DRAFT, not mutate an immutable published version.

There is no exactly-once external delivery claim, commercial generic admission,
real receipt issuer, worker, editor/simulator change or stage 06E implementation.
Independent review is required before merge; no deployment is authorized.
