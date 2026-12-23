# Multicred - final functional validation, PR #295

Branch: `codex/multicred-data-integrity-v1`.
Integrated main: `f8eeb3d49c34aa765e88fd0f9272006ec8b4fe1b`.
Main integration commit: `c804136` (no conflicts).

## Scope and isolation

Only PR #295 is updated. Changes from #293, #294 and #297 were integrated from
main without modification. PR #296 and its worktree are untouched. No redesign,
new schema, migration, financial product, provider call or production operation.
The existing 51 migrations were applied only to the authorized disposable local
database. Docker could not start, so tests used a separate PostgreSQL 17.10
cluster under a newly created temporary directory, listening only on 127.0.0.1
port 55432. The machine's existing PostgreSQL service was not accessed.

## Reproduced defects and corrections

### Contact identity

Both `saved.contactId ?? current.contactId` and
`client.contactId ?? current.contactId` retained the previous client's contact.
Both transitions now use `proposalClientIdentity`, which returns only the newly
selected client's identity and an empty contact ID when it has no link.

Quick and full registration now offer an explicit contact picker. It searches
the existing authenticated/company-scoped GET `/api/contacts`, projects only
id/name/phone/CPF, requires selection and confirmation, and performs no writes.
It never infers identity from a matching phone. Search failures preserve the
current selection; pending reads are aborted on unmount. The server remains the
authority for company, CPF, existing links and permission checks.

The API's public `message`, previously ignored in favor of its machine error
code, is now used by the four Multicred create/edit callbacks. Failed client
registration also retains inputs and shows inline guidance in both forms.

A final cross-mode check reproduced another legacy state leak without saving:
edit customer A, open a quick registration, enter temporary values, close that
modal, then return to Clients. A's full editor was still open with the quick
form's temporary values. Quick registration now clears the full editor's target
and closes it; starting full registration/editing closes the quick form. This
prevents shared temporary fields from being submitted against an old customer ID.

### Detached financial identity

Two deterministic PostgreSQL counterexamples returned 200 before correction:

1. Register a customer against a CPF-less contact, create a proposal, detach the
   proposal and contact, then change the customer's CPF.
2. After detachment, attach that proposal to a different customer through the
   same CPF-less contact.

The existing `CLIENT_CHANGED` audit records now participate in validation:
CPF changes also check prior client references in that company's history;
proposal association checks the proposal's prior client identities. Reassociation
to the original client remains valid. Another identity is rejected with 409.
Malformed identity evidence fails closed for manual review. These checks execute
inside the existing Serializable transactions, before writes. No rows are
rewritten, removed or backfilled.

This is application-level integrity, not a new DB append-only constraint. Existing
administrative deletion behavior is unchanged. Previously inconsistent records
and identity changes made before this protection require manual review. The
rare CPF-change lookup uses existing history text; no new index is claimed.

### Financial editing and confirmation

The legacy edit input labeled "Valor liberado" was bound to `amount`. It is
now labeled "Valor da operacao", and a separate existing-field input edits
`releasedAmount`. `amount`, `financedAmount` and `releasedAmount` retain their
server meanings. No formula or monetary parser was relaxed.

Proposal forms close/reset only on a confirmed successful response containing
the proposal ID. Invalid/network/error responses preserve inputs and show an
error. Post-confirmation refreshes are best effort, without retrying mutations.

## Functional evidence (synthetic browser workflow)

The actual local UI was exercised with the browser tool, not by posting fixtures
as a substitute for clicking forms. Six registration cases passed:

| UI path | New customer | Existing CRM contact with CPF | Existing CRM contact without CPF |
| --- | --- | --- | --- |
| Quick registration | Passed; oversized CPF first rejected without truncation | Passed, verified CPF reused | Blocked without confirmation; passed after explicit selection |
| Full registration | Passed with personal/address/bank/notes tabs | Passed, verified CPF reused | Blocked without confirmation; passed after explicit selection |

Additional observed results:

- Selecting A then unlinked B cleared the actual select value; B's proposal was
  successfully created with its own contact, not A's.
- Saving a new unlinked customer after A did not inherit A's contact.
- Five proposals were created, including two independent proposals for one client.
- Negative financial editing was rejected with the form and value preserved.
- Valid edits persisted `amount=1300.99`, `releasedAmount=1299.29` independently;
  financed amount, installment, commission and term remained unchanged.
- The UI displayed "Valores financeiros alterados" and exact before/after data.
- Read-only post-verification confirmed 8 clients, 5 proposals, one financial
  change event, no duplicate contacts and no conversation/outbound effects.
- Existing CPF-less contacts remained CPF-less: registration did not silently
  overwrite CRM identity fields. Screenshots were presented during validation;
  all names, identifiers, phones and values belonged to synthetic fixtures.

## Automated validation and execution notes

- 34 parser/CPF/history unit tests and 5 frontend identity/selection tests passed.
- 17 PostgreSQL integration scenarios passed, including the two new counterexamples,
  explicit confirmation, concurrent registrations/financial edits, history and scope.
- 272 selected regressions passed, including contacts, Attendance/history/media,
  inbound, tag export, campaigns, chatbot and OpenCredit validation.
- Verify (SQLite Prisma, TypeScript and ESLint), PostgreSQL Prisma validation,
  production build and diff-check passed locally. Full remote CI is tracked on
  the new PR head; the previous CI result does not approve the new SHA.
- One local fixture iterator failed the repository's ES5 TypeScript target and
  was changed to `Array.from`, without changing compiler options.
- An added integration fixture initially created proposals before an older test
  asserting zero proposals; it was moved after those original scenarios. All
  original assertions and timeouts were preserved. No retries were introduced.
- CI 51333957148 passed both jobs for 293f3fa. CI 51336783009 passed PostgreSQL
  but failed Verify at TS1252 for ce8f808: the added AST test declared a function
  inside a loop block, incompatible with strict ES5. The same error was reproduced
  locally. Only that declaration was changed to a function expression; assertions,
  compiler target, production code and timeouts were unchanged. Tests, verify and
  build were rerun sequentially after finalizing all source files. A new commit
  runs fresh complete CI; the failed execution is not being manually rerun.

Reproduce fixture setup with `scripts/multicred-functional-fixture.ts`, an explicit
synthetic password and a new `MULTICRED_FUNCTIONAL_RUN` value. The script rejects
nonlocal/non-test connections. `MULTICRED_FUNCTIONAL_VERIFY=1` runs read-only
assertions against the completed named browser workflow and does not recreate it.

## Remaining limits and rollback

General proposal pagination, aggregation, legacy administrative deletion and
historical retention remain outside this patch. Integration of #296 must retain
the picker, empty-contact transition, public messages, real field bindings and
success contract when moving the legacy Multicred UI into its extracted component.
No changes were made to that PR now.

Rollback is an application commit revert only, with no reverse migration or data
deletion. It reintroduces the demonstrated integrity/operational risks; do not
delete audit rows to make older behavior appear compatible. No merge or deploy.
