# Visual chatbot trigger bindings V1 (07B)

## Boundary

These records configure, but never activate, a campaign-template quick-reply trigger.
`CONFIGURED` and `ARCHIVED` are administrative states, not execution permissions.
Every API response to a mutation explicitly returns `executable: false`. No runtime,
webhook, worker, authority, transport, outbox or session consumes these tables.
The existing CLT matcher, canonical definition, admission and lock order are unchanged.

The Central and the existing campaign CLT control expose the same independent panel.
There is no activation switch. The notice is: "Salvar esta vinculacao nao ativa o
atendimento automatico." The bound version is shown separately from the latest
published version; publishing a newer version never rewrites a binding.

## Persistence and scope

`ChatbotTriggerBinding` belongs to a company, channel and campaign, and references
one immutable published version of a visual flow. Composite FKs enforce these
relationships and the company of administrative actors. Template name, language,
WABA identity, physical button index, technical payload and configuration fingerprint
are snapshots. The template cache is deliberately not a historical parent: resync,
template replacement or disappearance invalidate the diagnostic, not the audit.

`ChatbotTriggerBindingEvent` records CREATE, EDIT and ARCHIVE, previous/next revisions,
actor, request key, operation fingerprint, and before/after business snapshots.
Dates live in the row/event; snapshots omit database-maintained timestamps so the
same business state has a deterministic representation. Events retain their own
campaign/version FKs, protecting references even after a binding changes target.

All queries are company-scoped. The API derives company and actor from the
authenticated ADMIN session, never from the body. No client-supplied owner, channel,
template identity, payload or execution flag can override server resolution.
Lists are paginated at 20 rows. Mutation bodies are limited to 16 KiB.

## Technical trigger identity

The current campaign sender uses `normalizeButtonPayload(button.text, index)` for
QUICK_REPLY buttons unless its caller supplies a payload override. The current
campaign path supplies no override. This implementation derives that exact payload,
retains the physical index (including preceding non-quick-reply buttons), and rejects
colliding payloads. It does not match incoming replies by display text.

The fingerprint covers template WABA/name/language/provider ID and canonical full
components. Changes produce TEMPLATE_CHANGED or an unavailable-template diagnostic.
There is no automatic remapping. Unsupported button types are not offered.

Templates must be locally READY, APPROVED and active; the campaign must still match
the channel and template. Completed/canceled/failed campaigns cannot receive new
configuration. Invalid existing records remain visible with an explicit diagnostic.
A conflicting CLT binding prevents the generic write. If CLT is configured later,
the generic row reports CLT_CONFLICT; it never affects the legacy control or sends.

## Transactions and idempotency

All writes use a short SERIALIZABLE transaction, authenticated actor revalidation,
expected revision CAS, and an atomic event insert. A unique request key per company
plus canonical operation fingerprint separates a replay from conflicting reuse.
Replays return the original administrative receipt without advancing revision.
Serialization/uniqueness conflicts return 409; the service does not blindly retry.
A unique partial index prevents two CONFIGURED records for one scoped technical
trigger. Archiving frees the trigger without erasing its history.

PostgreSQL validates the before/after audit chain, stamps events with the top-level
transaction ID (not xmin), and defers the mandatory audit check until transaction
completion. The service flushes deferred constraints before returning success,
avoiding the Prisma 5.22 rejected-COMMIT false-success failure mode. Events and
bindings cannot be physically deleted or truncated; events cannot be updated.

SQLite installs idempotent guards before this feature's first database operation,
using a per-client promise shared by concurrent initialization. Guards enforce
uniqueness, revision/state transitions and immutable event history. SQLite has no
equivalent deferred cross-table commit trigger: completeness of each mutation's
audit is enforced by the service transaction, while PostgreSQL additionally enforces
it on direct SQL. Direct SQL by database administrators remains outside application
authorization; SQLite guards must also be installed for any non-application tooling.

## Deletion and rollback audit

RESTRICT remains after archive. Both current rows and historical events protect
campaigns, their channels/company, selected flows/versions, and responsible users.
Binding scope/creator/creation time and archived state cannot be rewritten to release
history. There is no administrative hard-delete endpoint for these records.

At this base there is no campaign/channel/company/flow/version hard-delete API.
Campaign cancellation and pause are updates and are not blocked. The scoped
`requireUnreferencedTriggerCampaign` precondition raises a clear 409 domain conflict
for administrative campaign deletion callers; the FK is authoritative under races.
Do not create a new campaign deletion API just to expose this helper.
The existing user DELETE route checks only these new protected references and returns
USER_HAS_PROTECTED_CHATBOT_HISTORY (409). Unreferenced users retain prior behavior.

Rollback deploys the previous application without dropping tables or performing a
backfill. Old CLT APIs still work and no generic execution is introduced. The new FKs
remain: older delete code may return its generic FK failure instead of the new clear
409 message. Operators must retain referenced records; never disable constraints or
delete history to work around rollback. No down migration is run automatically.
Apply the additive migration before deploying this application version. Starting the
new administrative routes against the old schema is not a supported mixed-schema
rollout; no missing-table fallback may silently bypass retention checks.

## Verification and next stage

CI adds contract/SQLite tests, PostgreSQL concurrency/retention tests, and a fresh
database upgrade test that migrates the pre-07B chain, creates populated CLT records,
then applies this migration and compares all legacy records. Existing CI steps remain.
Tests use synthetic records and simulated/local HTTP requests, never Meta transport.

07C must independently authorize commercial admission and arbitrate CLT/generic
conflicts, revalidate template/version/scope against authenticated durable correlation,
and use the shared authority/outbound infrastructure. A valid configuration alone
must never be treated as permission to execute. No such consumer exists in 07B.
