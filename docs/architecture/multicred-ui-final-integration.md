# Multicred - final UI integration, PR #296

Integrated main: `c92aaefcef3cbcd570a0abe9e47faa8599f22031`.
Branch: `codex/multicred-ui-modernization-v1`, same draft PR #296.
Previous UI head: `b2ff6fd5ff313fb498fd780eb1e9ab02abd2bf81`.

## Reconciliation

Main includes the completed integrity PR #295, message history #294, webhook
reliability #293 and tag export #297. No other worktree or PR is modified.

Two files required conflict resolution:

- `.github/workflows/ci.yml`: retained every main step, including all three
  Multicred integrity suites and the history/tag-export/OpenCredit checks;
  retained the UI unit suite and its isolated PostgreSQL pagination database,
  with UTC/Sao Paulo calendar checks. No retry, skip or timeout change.
- `src/app/page.tsx`: retained main's unrelated changes; kept Multicred extracted
  into `components/multicred/Multicred.tsx`, rather than restoring the duplicate
  legacy component. Mutation callbacks retain both the #295 confirmation/public
  message contract and the UI branch's session/company projection fences.

The proposal GET merged cleanly: existing UI pagination/search/calendar behavior
coexists with the exact #295 POST, money/term parsers and transactional identity
logic. AST comparison confirmed POST and `buildMetrics` are identical to main.
The integrity services, client parsers, client routes, proposal PATCH, contact
picker and identity helper are byte-for-byte identical to main.

## Preserved business integrity in the extracted UI

- Both full and quick registration use the original explicit contact picker.
  Same-phone/no-CPF registration is rejected without operator confirmation;
  verified CPF reuse remains possible. No automatic phone association.
- Both client selection and quick-save use `proposalClientIdentity`; missing
  links clear the previous contact instead of inheriting it.
- Opening quick registration clears the full editor's target and closes it;
  opening the full editor closes quick registration. Unsaved values cannot be
  submitted against an older customer's ID.
- Failed registration preserves fields and inline guidance. API public messages
  are retained. Proposal forms close only after confirmed successful mutations.
- Financial editing preserves the separate meanings of `amount`,
  `financedAmount` and `releasedAmount`, exact cents and server audit history.
- The selected client's authorized linked contact is shown as an option even
  when absent from the contacts currently loaded. This fixes an observed empty
  select display without fetching, creating or guessing a different contact.

The original #295 frontend tests now inspect the extracted component, keeping
their identity, field-binding and context-isolation assertions. Their runtime
helper and picker tests remain unchanged. The labels use the approved UI's
accented spelling, not a different financial field.

## Layout

Dashboard remains separate; Propostas remains the initial tab, with Clientes as
the third tab. Existing eight indicators and calculations, blue alternating
rows, CPF, dates, search, filters, 25/50/100 pagination, status, three-dot menu,
details/edit/history panels and dynamic pagination behavior remain intact.

No invented gross amount, endorsement date, attachment count or inoperable action
is added. No new financial fields, schemas, migrations or dependencies.

## Validation

- 16 UI/frontend tests passed (11 UI + 5 tests ported from #295).
- 17 real PostgreSQL integrity scenarios passed, including detachment/reassociation,
  no-CPF confirmation, concurrent creation/editing, exact cents and financial audit.
- 7 real PostgreSQL pagination/calendar scenarios passed separately in UTC and
  America/Sao_Paulo, using their own disposable database.
- 306 selected parser/contact/Attendance/history/inbound/tag-export/campaign/
  chatbot/OpenCredit regressions passed without external transport.
- Verify (SQLite Prisma, TypeScript, ESLint), PostgreSQL Prisma, production build
  and diff checks were executed locally. Only the existing migration chain was
  applied to an authorized disposable database, not production.
- Actual browser validation uses another synthetic company (`ui-final`) and
  preview on loopback port 3111, separate from PR #295's fixture/preview.
- Quick/full registration passed for new clients, CRM contacts with CPF and
  contacts without CPF. No-CPF cases were blocked before confirmation and saved
  after explicit selection. An oversized CPF was rejected without truncation.
- Actual browser checks confirmed A-to-B contact clearing, cancellation of a
  quick form without contaminating A's full editor, multiple proposals, rejection
  of negative values without closing the edit panel, exact successful edits,
  visible financial history, inline status changes and shared Dashboard filters.
- The final read-only persistence check passed: 8 clients, 5 proposals, one
  exact financial change event, no duplicate contacts or conversation/outbound
  effects. CPF-less CRM contacts were not silently changed.
- Desktop 1440x1000 and mobile 390x844 were exercised. A mobile history check
  identified horizontal overflow from the unchanged financial JSON; only its
  text wrapping was adjusted (`overflow-wrap:anywhere`), preserving every value.

The remote CI result is tracked for the published head on PR #296; older CI
successes do not approve the integrated head.

Final synthetic screenshots:

- [Proposals desktop](../evidence/multicred-ui-final/proposals-desktop.jpg)
- [Clients desktop](../evidence/multicred-ui-final/clients-desktop.jpg)
- [Financial history mobile](../evidence/multicred-ui-final/history-mobile.jpg)
- [Explicit contact picker mobile](../evidence/multicred-ui-final/contact-picker-mobile.jpg)
- [Dashboard mobile](../evidence/multicred-ui-final/dashboard-mobile.jpg)

The final mobile history measurement found zero overflowing descendants inside
the details panel. The final browser viewport override was reset after testing.
The database verifier was rerun after mobile status changes and again passed.

## Limits and rollback

All #295 application-level history/legacy-data limits remain: this does not add
DB append-only enforcement or repair prior inconsistent identities. Offset
pagination is dynamic, not a snapshot; indicator aggregation still has the
previous full-filtered-set cost. Client listing/history limits remain unchanged.

Revert this UI integration at application level without schema or data rollback.
Any deployment rollback must retain #295 integrity services/validators; do not
restore an older complete proposal route or delete audit records. No merge,
deploy, production access, external message or automation activation was done.
