# Multicred proposal wizard: explicit final confirmation

Base: `aee6dec3b381f3e7ff1fbd318ade40ef83b9a819` (main after PR #296).
Branch: `codex/multicred-proposal-wizard-fix`.

## Cause and scope

The creation form submitted from any step. Its last navigation button could also
be reconciled into the final implicit submit button during the same interaction.
The baseline component loaded from main, without editing it, failed the new
browser regression: one proposal request was observed before final confirmation.

The creation form now cancels native submission. Only the final button invokes
creation, with an explicit button type, step-four check, existing identity and
in-flight guards, and native field validity. Distinct React keys keep navigation
and confirmation buttons separate. Bank selection updates the selected bank and
advances to Dados; typing a custom bank does not advance on every character.

Form values stay in the same state object across navigation. No endpoint,
financial parser, contact picker, permission, schema, migration or other module
is changed. The existing financial payload semantics and failure handling remain.

## Permanent browser regression

`scripts/test-multicred-proposal-wizard.cjs` bundles the real React component with
synthetic props and project styles. A loopback-only HTTP server records real POST
requests from its creation callback; no CRM database or external service is used.

The matrix covers responsive 1440x1000 and 390x844 viewports (touch enabled at
390px), each with direct success and a deliberately rejected save followed by a
second explicit confirmation. Assertions cover:

- No client: disabled save, including native submit attempts.
- Enter, requestSubmit, synthetic submit, product/bank selection and navigation:
  zero creation requests before explicit final confirmation.
- Bank selection advances to Dados without saving.
- Client, product, bank, contract, amounts, term and notes survive back/forward.
- Double activation: exactly one POST while the request is pending.
- Direct success: exactly one POST total, followed by form closure.
- Simulated 503: retained values and error, no closure or automatic retry.
- Explicit confirmation after failure: exactly one additional POST.
- Preserved payload identity, bank, product and comma-decimal values.
- No page errors or external requests; browser, server and temporary files close.

CI installs a pinned Playwright into RUNNER_TEMP, outside project dependencies,
then runs this matrix without skips or retries. Existing checks remain intact.

Local execution uses PLAYWRIGHT_MODULE_PATH when the browser library is provided
by the desktop runtime. MULTICRED_WIZARD_EVIDENCE_DIR optionally writes synthetic
screenshots; MULTICRED_UI_BROWSER_CHANNEL optionally selects an installed browser.

## Validation and limitations

Local: 16 Multicred UI/identity tests and 34 financial-integrity tests passed.
Verify (Prisma SQLite, TypeScript and ESLint), Prisma PostgreSQL, production build
and diff-check passed. The first build stopped with ENOSPC; rerunning the same
build with only its ignored cache relocated to disk E succeeded. No tracked
configuration or other worktree was changed for that workaround.

Initial device-emulation attempts widened the standalone fixture layout viewport
to 1094px and failed pointer interaction. These failures are not counted as
passes. Final responsive tests explicitly assert the requested innerWidth before
interaction; no forced clicks, widened timeouts or ignored failures are used.
Physical Android/iOS and real keyboard/IME testing remain separate homologation.

The HTTP server simulates production callback success/failure. It does not claim
new server-side idempotency across reloads, tabs or ambiguous network outcomes.
Database integrity remains covered by existing suites and the complete remote CI.

Evidence: [desktop](../evidence/multicred-proposal-wizard/desktop.png) and
[mobile responsive](../evidence/multicred-proposal-wizard/mobile.png).

## Rollback

Revert this isolated UI/test commit. No database operation or data repair is
required. No merge, deployment, production access or real message is authorized.
