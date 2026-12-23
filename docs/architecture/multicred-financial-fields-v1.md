# Multicred: dedicated gross amount and endorsement date

Base: `dcfd005ffff0350ba13c1c0f1c548e0b4f19f2fa`, main after #295/#296/#298.
Branch: `codex/multicred-financial-fields-v1`. Draft PR; no production migration,
merge, deployment or external message is authorized by this implementation.

## Contract and isolation

- `grossAmount`: optional independent Decimal. No fallback from/to amount,
  financedAmount or releasedAmount. Existing monetary parser accepts canonical
  decimal strings, comma decimals and unambiguous Brazilian grouped decimals;
  rejects negatives, excessive fractional digits and unsafe magnitudes. JSON
  output is a Decimal string or null. The new amount is formatted without a
  floating-point round trip, including its supported upper bound.
- `endorsementDate`: optional civil `YYYY-MM-DD` string in both schemas, not an
  instant or JavaScript Date. Years 0001-9999, valid Gregorian month/day and leap
  years only. Timestamps, offsets and overflowing dates are rejected. Presentation
  reverses date components; no timezone conversion or midnight normalization.
- On PATCH, omission preserves either field; null/empty string explicitly clears
  it. Zero is a real gross amount, not an absent value. Existing field semantics,
  amount fallbacks, commission formulas and ADMIN permissions remain unchanged.
- GET accepts optional inclusive `endorsementFrom`/`endorsementTo`; invalid and
  inverted ranges return 400. These AND with the existing creation period and
  all tenant filters. The complete filtered set still drives existing metrics,
  independently of page size. Gross is not added to any indicator formula.
- Changes and audit entries commit in the existing Serializable transaction.
  Gross joins FINANCIAL_CHANGED before/after values; the civil date has a distinct
  ENDORSEMENT_DATE_CHANGED event. Actor and company come from authentication.
  Creation history includes the supplied new values. No-op changes add no events.

## UI

The fourth wizard step, edit form, details and compact table expose the fields.
Missing legacy values show a dash; amount is never relabeled as gross. The
three-dot menu opens a dedicated date dialog; clearing requires saving. Failure
keeps the dialog and value. Focus does not scroll the action menu out of place.
Existing blue rows, CPF, Dashboard, status, filters and pagination are preserved.
Attachments remain unsupported and are not introduced.

The #298 protections remain: native submissions cannot create proposals, only
the explicit fourth-step save can; back/forward retains values, and an in-flight
guard prevents double activation. No new financial module or shared dispatcher.

## Additive migrations

- PostgreSQL: `20261223180000_add_multicred_proposal_fields/migration.sql` adds
  nullable DECIMAL(18,2) and TEXT columns, nonnegative/safe-range and civil-date
  checks, plus `(companyId, endorsementDate)` index. No defaults, UPDATE, table
  replacement or backfill. PostgreSQL rejects impossible dates on direct writes.
- SQLite existing database: `prisma/sqlite/multicred-proposal-fields.sql` adds the
  same nullable columns/index and equivalent civil-calendar/value checks, using
  additive ALTER TABLE. It is a one-time migration, not an idempotent bootstrap.
- The SQLite Prisma schema also supports fresh databases. Prisma schema creation
  alone does not express custom CHECK constraints; use the approved migration
  path to retain these DB checks. Application validation applies to both providers.
  Do not run the ALTER script after schema creation already added the columns.

## Deployment plan - pending explicit operator approval

1. Review the draft, migration SQL and complete CI. Inventory the actual provider
   and migration status, volume, write activity and maintenance window. Take and
   validate a fresh backup using the approved operational procedure.
2. Apply only the reviewed additive migration, before exposing the new UI. Use a
   low-traffic window and monitor locks. ALTER TABLE/check validation and the
   regular index creation can briefly block writes; no production timing claim
   is inferred from the tiny synthetic database. Abort safely on lock failure;
   do not raise application timeouts or silently bypass constraints.
3. Existing application processes can continue using old columns after the
   additive migration. Deploy the reviewed application by the approved process;
   drain old processes before exposing the new UI/allowing new-field writes.
   Old API versions ignore unknown optional fields, so mixed new-UI/old-API
   traffic must not be treated as supported persistence of the new fields.
4. Check readiness/version consistency and migration success. In an authorized
   homologation, verify null legacy values, distinct gross/net cents, civil date,
   editing/clearing, audit and independent date filters. No customer data or
   production writes were used to execute this plan during development.
5. Retain backup and monitor normal errors and query/lock latency. No automatic
   historical repair, import or value inference is part of deployment.

## Reversal plan - preserve financial history

Rollback the application to the preceding compatible release and retain the two
nullable columns, constraints, index and recorded history. The old release does
not require these columns to be absent. Freeze new-field edits during rollback;
they will not be shown by the older UI but must remain stored. Do not drop the
columns or delete audit events. Any later physical schema removal or restoration
from backup requires separate review and authorization because it can lose data.
There is no automatic destructive down migration.

## Evidence and validation

- Applied all 51 preceding PostgreSQL migrations to a new isolated local database,
  inserted a legacy synthetic proposal, then applied the 52nd migration. Its old
  amounts/commission stayed exact and both new values were null.
- SQLite smoke test migrates a separate temporary legacy database, checks nulls,
  exact cents and civil dates, rejects invalid writes and verifies clearing.
- Ten PostgreSQL scenarios run independently in UTC and America/Sao_Paulo:
  FGTS/CLT/INSS portabilidade, legacy nulls, distinct values, invalid inputs, zero
  and maximum supported cents, civil boundaries, audit/no-op/clearing, rollback on
  audit failure, company/ADMIN isolation, combined filters/unchanged metrics,
  direct-write constraints and concurrent audited updates.
- Existing UI/identity and money tests remain intact. Additional pure tests cover
  civil parsing/filtering and exact gross presentation. Verify includes Prisma
  SQLite, TypeScript and ESLint; PostgreSQL Prisma and production build are also
  required. Complete remote CI preserves every previous job/step.
- Browser harness uses the real component with synthetic props and a loopback
  HTTP endpoint. Four desktop/mobile-responsive scenarios cover creation, Enter,
  option/navigation safety, retained values, failure/success, edit, details,
  date-menu changes/removal, history and filter request projection. Server
  integrity/audit is separately tested using the real PostgreSQL API routes.
  Responsive emulation is not physical Android/iOS homologation.
  Synthetic captures: [desktop](../evidence/multicred-financial-fields/desktop.png)
  and [mobile responsive](../evidence/multicred-financial-fields/mobile.png).
- The new indicator-equivalence test initially compared unordered group arrays.
  The aggregate findMany has no orderBy; Map insertion order is incidental.
  With explicit approval, only this newly added test sorts copies by group key
  before complete deep equality. Every metric/group value, count and integrity
  assertion is retained. No old tests or production formulas were changed.
- Earlier failures also included a new browser selector spelling mismatch,
  synthetic response projection and action-menu focus/scroll interaction; these
  were diagnosed, not masked with retries, skips or larger timeouts.
- Local ENOSPC blocked an earlier build. Dependencies/generated build output now
  use isolated E: storage. Only the two previously listed old viewer/simulator
  caches were removed, preserving their Git status and every source/worktree.
  The prior recovery backup on E: remains untouched.
- After cleanup: 21 UI/date/SQLite tests, 10 PostgreSQL scenarios in each timezone,
  111 existing money/contact/campaign/chatbot/inbound regressions and all four
  browser scenarios passed. Verify and both Prisma validations passed.
  The C:-to-E: dependency junction exposed a Windows-only Next build path issue;
  the production build passed in an isolated E: source snapshot whose 1086
  tracked/new files were byte-verified against the worktree before building.
  No project configuration, dependency version or application timeout changed.
  Remote CI must validate the published head independently on Linux/Node 20.

## Residual limits

Existing dynamic pagination, full-filtered-set aggregation cost, 12-event history
projection and application-level financial-history protections are unchanged.
This does not add cross-tab proposal idempotency or repair inconsistent legacy
identities. New fields are not consumed by commissions, automations or analytics.
No production benchmark, production rollout or real-device acceptance is claimed.
