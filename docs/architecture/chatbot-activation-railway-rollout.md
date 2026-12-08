# 07D Railway rollout: plan only

No step below was executed. No real gate, deployment, variable, production
migration, customer record or provider request was changed by this audit.

## Read-only evidence

Inspected on 2026-12-08 using authenticated Railway metadata queries only:

| Item | Observed value |
| --- | --- |
| Project / environment / service | adorable-patience / production / crm-ai-base |
| Repository / trigger branch | gustavomg201348-star/crm-ai-base / main |
| Auto-deploy | enabled |
| Trigger checkSuites | false: this trigger does not wait for GitHub CI |
| Latest deployment | 9653c27d-1a11-4ec6-be26-53988701aba7, SUCCESS |
| Deployed/config-resolved commit | dcc332eed7321f0f534791af0507d2c00f181270 |
| Effective start command | node scripts/railway-start.mjs |
| Effective pre-deploy command | absent |
| Effective healthcheck | /api/health, 300 seconds |
| Effective replicas | 1 |
| Explicit overlap / draining overrides in service manifest | null / null |

The instance API separately reports healthcheckTimeout=30 and no start override;
the resolved railway.toml and deployed serviceManifest provide 300 and the start
command above. Do not mistake the unmerged instance fields for effective file
configuration. No environment variable values were requested; variable-based
platform overrides or external consumers were not independently inventoried.

The versioned start wrapper applies migrations before starting Next and its
existing preload. /api/health only executes SELECT 1: a 200 is not proof that
administrative audit, control epochs, cleanup or CLT admission are correct.

Railway normally keeps the previous deployment until the new one is healthy.
This creates an old-writer/new-schema interval while the new startup applies
the migration. Moving migration to pre-deploy alone does not prove quiescence
of old writers. Null overlap overrides do not prove there is no overlap.

References: [deployment lifecycle](https://docs.railway.com/deployments/reference),
[pre-deploy commands](https://docs.railway.com/deployments/pre-deploy-command).

## Required operational decision

Do not merge while the currently enabled auto-deploy could apply this migration
without coordination. Disabling auto-deploy or changing rollout settings needs
separate explicit operational authorization; this document is not execution
permission. CI green is not an automatic Railway safety interlock here.

This patch cannot guarantee both uninterrupted human HTTP availability and zero
old writers during schema change on the current single-service deployment.
An operational promise to avoid clicks is not an enforced write barrier. Choose
either a short, approved maintenance window with old processes stopped, or a
separately reviewed backward-compatible writer rollout before this migration.
The latter is not implemented or authorized by 07D. No healthcheck or overlap
setting alone supplies that application compatibility.

## Proposed maintenance sequence, requiring later authorization

1. Approve a window, responsible operators, escalation and abort criteria.
   Suspend main auto-deploy before integration and verify it is really suspended.
   Inventory every old replica, scheduled consumer and worker capable of writing
   these controls, including consumers outside this Railway project.
2. While the old app is still available, legitimate tenant ADMINs use its existing
   emergency control to stop CLT. Record administrative intent without exporting
   customer messages, tokens or financial data. Drain existing sessions and
   pending HANDOFF intents through supported mechanisms. Do not turn off normal
   template campaigns or human assignment as a substitute for chatbot shutdown.
3. Keep human service available until the cutover. Then explicitly quiesce new
   traffic and drain/stop every old writer, with a short, announced HTTP pause
   if necessary. Preserve committed inbound/history and verify recovery for
   requests interrupted at the boundary. A provider's retry is not proof that
   every interrupted request has been recovered. Do not retry accepted outbound
   sends to fill a perceived gap. Document and reconcile uncertainty instead.
4. Confirm quiescence before the authorized new application startup applies the
   single additive migration. Do not concurrently invoke another migration path.
   Keep tenant gates closed and the additional pilot function false. If startup
   or migration fails, keep gates closed; do not revive old automated writers
   against a partially validated schema.
5. Check migration status, expected immutable guards/function and commit identity
   through separately authorized read-only checks, not just SELECT 1. Require
   application readiness and a controlled synthetic tenant check of ADMIN ACL,
   CAS, audit receipts and a complete OFF/cleanup cycle. Do not change real tenant
   controls or send WhatsApp as a readiness shortcut. Reopen human HTTP service
   as soon as application/storage checks pass; verify ownership/history with
   minimum authorized access. Preserve existing human assignments.
6. Before any CLT restoration, confirm no pending old bindings or sessions and no
   stale HANDOFF intent. Reenable the general switch and explicitly reauthorize
   each intended legacy campaign through the existing ADMIN workflow. Prior
   enabled flags are not restoration permission. New enabledAt prevents stale
   campaign replies from admitting sessions. Generic pilot remains sealed.
7. Validate that ordinary templates and authorized manual sending keep their
   original policies, initially with synthetic transport checks. Any real smoke
   message requires separate authorization. Do not release 07E. Resume automatic
   deployment only after acceptance and separate operational approval.

## DISPATCHING and UNKNOWN

An OFF fence only prevents future authorization. A request already committed as
DISPATCHING may have reached the provider; shutdown is not external cancellation.
Keep operation IDs, tokens, generation, active slots and receipt evidence intact.
Expired/inconclusive dispatch is UNKNOWN, never silently FAILED for convenience.
Use the existing authenticated reconciliation path. Do not clear slots, delete
rows, replay sends, assign a new actor to old evidence or restore old authority.
Do not keep a database transaction open while waiting for a provider result.

## Recovery when the shutdown ADMIN is no longer ADMIN

Automatic discovery uses the persisted shutdown event, not a guessed ADMIN.
Legacy bindings are revoked before isolated-session cleanup; one session lacking
authorization must not strand those bindings. Legacy sessions use their existing
runtime actor for release, with no broadened authority transition permissions.

An isolated shared session still requires a current ADMIN. If that requirement
cannot be met by the historical actor, cleanup stays pending and reenable is
blocked. A different, real tenant ADMIN must explicitly repeat GENERAL OFF,
creating a new immutable NOOP recovery receipt, then verify cleanup completion.
There is no automatic actor substitution. Normal user deletion is protected by
audit FKs; demotion remains possible and does not erase historical authorship.

## Rollback limits

Prefer a reviewed roll-forward. An image rollback does not revert the database,
and this migration deliberately makes unaudited old administrative writers fail.
An older image is therefore not a fully functional administrative rollback.

Before an approved image rollback, use the new audited app to close gates, drain
sessions and retire pending generic HANDOFF; preserve DISPATCHING/UNKNOWN. Stop
new writers before starting old processes. Keep the additive schema and all
audit/operation rows. Old administrative enable operations must stay blocked;
do not remove triggers, drop columns, fabricate audit, backfill approvals or
erase slots to make them work. The old application's human/template behavior
must be revalidated on a disposable migrated database first. A controlled pause
may be required; do not promise continuous availability for this sequence.

If cleanup needs a new privileged actor, record the explicit recovery action
before rollback. If approved rollback cannot meet these limits, remain on the
audited application with gates closed and escalate. Never reopen automation
merely to recover the user interface.
