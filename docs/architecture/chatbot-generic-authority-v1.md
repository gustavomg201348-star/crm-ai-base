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

### CLT lock-order correction after the first remote CI

Run `47396301361` passed Verify and the new sandbox PostgreSQL authority suite,
but the real-campaign CLT test failed with SQLSTATE 55P03 in
`campaigns.ts` (Contact history update). This run is retained as failed evidence,
not rerun or treated as approval.

The conflicting transactions were:

| Path | Blocking row order before correction |
| --- | --- |
| beginCltCampaignSend | Contact FOR UPDATE -> Conversation FOR UPDATE -> Authority -> OutboundOperation |
| finishCltCampaignSend / outbound.finish(persist) | Conversation FOR UPDATE -> Authority -> OutboundOperation -> Message/history -> Contact UPDATE -> recipient |

The second preparation could hold Contact while waiting for the conversation
already held by the first send's finalizer. The finalizer then needed that same
Contact for lastMessage: a circular wait. Both arrival orders reproduced 55P03
using the actual begin/finish services and a real PostgreSQL database. The
preparation file was byte-identical to the pre-PR base `a1b21da` (Git blob
`661ac4ad6acd1fc7d4fb4f167e3281f8ab98532c`); this is not a claim of rerunning the
entire old application's CI.

The production correction splits the short database preparation into two phases:

1. Contact FOR UPDATE -> validate candidate -> locate/create conversation -> COMMIT.
   This phase never locks an existing Conversation or Authority row.
2. Conversation FOR UPDATE -> revalidate open state, company/channel/contact,
   binding, actor, destination and PENDING recipient -> Authority -> operation -> COMMIT.

Finalization keeps Conversation -> Authority -> operation -> history/Contact ->
recipient. When phase 2 waits for Conversation, it no longer holds Contact, so
the finalizer can complete. The strong Contact lock is deliberately retained in
the creation phase to preserve existing serialization with inbound contact
updates. An intermediate advisory-lock alternative was discarded because it
would coordinate campaign preparations but not those other creation paths.
All role, generation, token and dispatch revalidations remain intact.

Foreign-key checks remain important: Conversation/Authority/Session inserts can
take key-share locks on their referenced Contact/Conversation. A non-key Contact
history update (lastMessage/updatedAt) is compatible with Contact key-share,
unlike the removed FOR UPDATE. The inbound Contact update commits before its
atomic message/runtime transaction; CLT admission then uses Conversation, the
company/binding gates, Authority and Session. Session FK checks do not reintroduce
the removed exclusive Contact lock. Closure keeps its conversation-first order,
canceling only future work; DISPATCHING/UNKNOWN stay protected. See the official
[PostgreSQL row lock semantics](https://www.postgresql.org/docs/18/explicit-locking.html).

The permanent regressions extend the existing CLT CI suite, without changing
its previous assertions. Controlled database-only barriers exercise both arrival
orders, preserve one receipt/history and verify idempotent completion. A signed
inbound arriving while the simulated provider response is pending returns the
existing transient response, then an identical inbound replay succeeds after
receipt persistence without a second provider call. pg_stat_activity confirms
no idle transaction is held while waiting for that simulated provider response.
Only diagnostic before/after runs use name filtering; complete validation runs
execute every CLT scenario without skips. No lock/statement/transaction timeout,
retry budget, commercial eligibility or provider call is changed.

Post-creation-commit barriers also close the conversation or disable the binding
before phase 2. Both cases must reject without creating an operation, history or
provider call. The existing CI CLT step executes all these tests automatically.

One exploratory local batch ran several regression groups concurrently: CLT
finished 22/23 with P2034 during reservation; authority/closure finished 107/110
TAP checks (two leaf lock-timeout errors plus their failed parent). Manual delivery
45/45, generic authority 21/21, generic persistence 6/6 and campaign/inbound units
131/131 passed. These failures are retained, not converted to passes. The new
circular-wait regressions passed in that batch. Subsequent comparison uses the
CI's sequential suite order without changing limits or assertions; timing/load
alone is not asserted as a proven root cause of those additional failures.

The Windows comparison itself was mixed: one sequential CLT run passed 23/23;
the next stopped at 22/23 with 55P03 in a chatbot reservation authority lock,
not the original Contact history update. No further Windows reruns were used to
claim stability. Linux validation uses Node 20.20.2, Prisma 5.22 and PostgreSQL
18.6, a fresh disposable CLT database for EACH repetition, and identical limits.
The original helper reproduced both controlled 55P03 failures on Linux too.
The corrected helper then passed three complete runs: 23/23, 23/23 and 23/23,
zero skips. The new inbound fixture explicitly closes its pending CLT_START so
a later test's intentionally global drain cannot consume that fixture's work.
This comparison does not prove that every Windows failure was environmental.

Residual limits: ordinary hot-key contention can still reach the existing lock
budget; Serializable pre-effect retries remain bounded. Phase 2 can reject a
candidate changed after the creation commit; no permit is issued and no provider
call occurs. As with a later reservation/authorization failure, a newly prepared
empty conversation can remain without a send. Mixed deployments with old
preparation code can retain the old lock pattern until
old requests/processes drain. No deployment or production change is performed.

Follow-up Linux validation (same local files, SHA-256 checked against the runner):

- CLT: 3 x 23/23 on fresh PostgreSQL databases; both controlled lock orders,
  early signed inbound, post-creation closure/disable and all 18 original cases.
- PostgreSQL CI order: authority 36/36, human 24/24, closure 11/11, AI 39/39.
- Generic authority 21/21, previous generic persistence 6/6, manual delivery
  45/45 and campaign/inbound/provenance units 131/131.
- SQLite: authority/human 51/51, generic persistence 1/1 and generic authority 21/21.
- Verify (SQLite Prisma validate, typecheck, strict lint), production build and
  PostgreSQL Prisma validate passed. Full remote CI remains required before acceptance.

### Initial 06D package (b327a0d)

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
