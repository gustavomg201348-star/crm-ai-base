# Agent availability and distribution consistency

## Root cause and scope

The previous availability writer returned the requested state with `fallback=true`
after failed persistence. The header optimistically selected that state, ignored
the HTTP outcome, and availability listing could read the process-local fallback.
Neither was a reliable indication of eligibility on another process or replica.

Availability now uses only UserAvailability. Its existing updatedAt is an
optimistic version; no schema, index, migration, provider or business rule changes
are required. The old exported setAttendantStatus remains available to internal
callers; the HTTP boundary always requires a confirmed version.

## HTTP and transaction contract

- GET /api/users/me/status returns the authenticated user's persisted snapshot.
- GET /api/users/[id]/status uses the existing ADMIN/SUPERVISOR permission and
  company scope. AGENT still cannot manage another user's status.
- Both PATCH routes accept only status and expectedUpdatedAt. Status is one of
  ONLINE, PAUSED, OFFLINE, BUSY. expectedUpdatedAt is an exact ISO millisecond
  version or null, meaning the observed absence of a row. Missing/malformed
  versions and unknown fields/statuses return 400, never silently OFFLINE.
- A successful PATCH returns the row read inside the committed transaction,
  including updatedAt, lastSeenAt and fallback=false. GET/list responses are
  no-store. No response can claim a requested status based on an in-memory write.
- The existing Serializable authority-storage transaction/retry mechanism validates
  the target User/company, checks availability binding/version, and updates exactly
  the observed version. A first row is created only for the validated User/company.
  Existing updatedAt advances strictly, including same-millisecond edits.
- A stale version returns 409 CONFLICT. Missing target returns 404; unauthorized
  access remains 401/403. Persistence/read/commit ambiguity returns 503 without a
  requested status. Safe project error logging is isolated from this response.
- A retry inside the DB-only transaction rechecks the original expected version.
  No transport/provider operation or external effect is inside it.

## Distribution and ordering

The distribution algorithm is unchanged: ROUND_ROBIN, existing operational roles,
current capacity/workload semantics, no reassignment of owned conversations, and
the current authority/chatbot guards. PAUSED/OFFLINE/BUSY never receive automatic
work, including with onlineOnly=false, exactly as before. Manual assignment and
transfer policies are not converted into automatic-eligibility policies.

The existing final PostgreSQL FOR SHARE presence-row lock coordinates with the
availability UPDATE. If pause commits first, Serializable retry/revalidation cannot
assign from stale ONLINE. If assignment already holds that lock, it may complete
before pause commits; pausing stops subsequent assignments and does not remove
the existing owner. A click is not a committed pause. Concurrent-capacity and
native-authority regressions remain enabled. No table lock is introduced.

## UI and synchronization

The header no longer selects a requested state optimistically. It displays only
confirmed availability, disables a pending write, and shows "Não confirmado" when
reading fails. Unknown availability cannot issue a write. On any PATCH outcome,
the client performs GET reconciliation and never automatically repeats PATCH.
An acknowledged commit with a lost response can therefore be discovered safely.
Failure/conflict is displayed even when a subsequent read succeeds.

Request generations, strictly ordered persisted versions, and per-session client
disposal reject late responses. A company/user change cannot apply the previous
client's late result. Team writes invalidate existing reads before dispatch and
reload on success and failure. Team/list failures do not retain cached ONLINE.

Header, Team, Lead Distribution and Control Center reread on focus, reconnect,
offline/visibility events, and every 30 seconds while visible. Cross-tab storage
and same-tab events are invalidation hints only: they contain no user ID, company
ID, status or authorization. A hint always triggers an authenticated database read.
Local-storage failure falls back to focus/online/visible polling. Timers/listeners
are removed on cleanup. Network reads/writes in the availability controller have
a 10-second timeout. No read updates lastSeenAt or writes a heartbeat.

This is bounded eventual synchronization, not a distributed presence bus. Other
devices become visible within the next successful 30-second refresh while visible;
hidden/offline views reconcile on return. Team refresh is deferred during edits or
mutations and resumes afterward. Distribution always uses its own transaction,
not any displayed snapshot. ONLINE remains an explicit persisted business setting:
closing a browser/network loss does not automatically persist OFFLINE.

Cost: own status uses two small scoped reads per refresh. Team keeps its existing
bounded-frequency refresh; the two administrative monitors refresh their existing
bounded, repeatable-read/read-only snapshots only while mounted/visible. There is
no new per-message query, heartbeat, notification, socket or provider call.

## Validation and reversal

Synthetic PostgreSQL tests use transaction barriers and pg_stat_activity lock
observations, not sleep-only race assertions. They cover failed writes rolling
back, temporary database errors, lost response after real commit, concurrent CAS
and first creation, monotonic versions, permissions/tenant binding, both orders
of the pause/assignment race, and Team/Control Center indicator consistency.
Client tests cover response order, double click, two tabs, unknown/fallback states,
reconciliation, disposal and listener/timer cleanup. Existing capacity, distribution,
chatbot, AI/human authority, SSE, safe-send and delivery/unread regressions remain.

Publish all application instances together and refresh old tabs. Old HTTP clients
without expectedUpdatedAt intentionally receive 400 and must reload; silently
accepting a blind write would reintroduce cross-tab overwrite. Internal trusted
callers can omit a version, preserving the existing programmatic API, but must not
expose that bypass in an HTTP handler.

Rollback: revert the complete isolated application commit and redeploy through the
normal approved process. No migration or data rollback is necessary. Existing
availability rows and individual settings remain; do not rewrite users in bulk.
Rollback restores the old fallback/concurrency weaknesses until corrected again.
No production operation, deployment or availability change is part of this PR.

## Independent existing limitations

LeadAssignmentSetting read/write still has a separate memory fallback. It is not
an availability snapshot and is intentionally unchanged here; false-success
handling of assignment-configuration writes deserves a separate scoped PR.
No TTL-based offline policy, automatic redistribution on disconnect, historical
binding repair, multi-tenant schema migration or assignment-rule redesign is added.
OpenCredit capture settings and all financial/AI/chatbot activation controls remain
untouched.
