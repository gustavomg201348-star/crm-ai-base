# Multicred data integrity, stage 02

Base: `1f5d623e4b6384496d1bd45c9a9683dcb454c982`. No schema changes,
migrations, backfills, UI changes or external integration calls are required.

## Consumers and boundaries

- `src/app/page.tsx` calls the existing Multicred client and proposal APIs.
  Response shapes, ADMIN permissions and the current form remain unchanged.
- `src/lib/multicred-clients.ts` is consumed by the two Multicred client routes.
  Client detail now uses `Proposal.multicredClientId`, not a contact's proposals.
- `src/lib/proposals.ts` is shared with `api/clt/proposals/route.ts`.
  Neither the shared include/mapper nor the CLT simulation route is changed.
- Contact detail, Kanban, dashboard, `ai-response-context.ts`,
  `opportunity-summary-service.ts` and `opportunity-queue-service.ts` read proposals.
  Their fields, status meanings, amount semantics and policies are unchanged.
- The new integrity helper is only used by Multicred client routes and the
  general proposal POST/PATCH routes. No changes to OpenCredit, conversation
  assignment, chatbot runtimes, automation dispatchers or transport are included.

## Financial contract

POST and PATCH share the same parsers. Values are converted directly to decimal
strings, without floating-point arithmetic, rounding or punctuation stripping.

Accepted: nonnegative finite JSON numbers with at most two decimal places;
ungrouped strings `1234`, `1234.56`, `1234,56`; Brazilian grouped strings
`1.234,56` or `1.234,5`. Outer whitespace and leading zeroes are normalized.
Cent values are bounded by `Number.MAX_SAFE_INTEGER`, and input length by 32.
For large values use decimal strings, not already-rounded JSON numbers.

Rejected: negatives, excess fractional digits, scientific-notation strings,
currency symbols, mixed/invalid separators, booleans, arrays, objects and
ambiguous `1.234` / `1,234`. Write `1234` or `1.234,00` for a thousand value.
Empty string, null and omitted fields retain the existing omission behavior.
Whitespace-only strings are invalid. Numeric zero remains valid.

Installments accept only nonnegative integer values within PostgreSQL Int32;
`-12`, `1.5`, `1,5` and `2147483648` are rejected, never rewritten.

Existing creation semantics are intentionally retained:

```text
amount = supplied amount ?? releasedAmount ?? financedAmount ?? 0
releasedAmount = supplied releasedAmount ?? supplied amount
commission = supplied commission ?? 0
```

PATCH changes only supplied values; it does not recompute the other amounts.
Missing/null fields are not a new mechanism for clearing existing amounts.

## Identity and transactions

CPF accepts exactly 11 digits or the complete `000.000.000-00` format, with
checksum and repeated-digit rejection. No truncation or removal of arbitrary
letters is permitted. Uniqueness continues to use `(companyId, cpf)` in the DB.

Automatic contact selection is permitted only for a unique exact CPF match.
Multiple CPF matches require explicit operator selection. A phone-only match
returns 409, not an inferred merge. Explicit selection may link an unverified
contact with no CPF, but cannot override a different/invalid CPF, a client's
existing contact, another client's identity or conflicting linked proposals.
Selecting a contact does not write its CPF or change its identity.

All client writes and proposal writes perform identity checks in serializable
transactions. P2002/P2003/P2034 return 409 without automatic retries. Clients should
reload and review a conflict before an explicit new submission. These APIs do
not introduce general operation idempotency for repeated proposal POSTs.

Proposal contact creation (already supported) is now inside the same transaction
as proposal, existing contact stage/preview updates, activity and history.
Rollback cannot leave a new contact from a failed proposal transaction. These
are existing effects, not new conversation, message or assignment behavior.

Client CPF cannot change once directly linked proposals exist. Linking a client
to a contact inconsistent with its proposals is rejected. Identity corrections
that affect financial history require a separately reviewed operational process.

Serializable isolation protects checks during the transaction, not all future
writes by unrelated modules or direct SQL. No new global DB identity guard is
introduced. The unchanged CLT simulation/contact APIs remain separate consumers.

## History and legacy data

Financial edits append `FINANCIAL_CHANGED` containing exact before/after values
for six monetary fields and term, in the same transaction. Equivalent values do
not generate another event. Client reassociation appends `CLIENT_CHANGED`.
Status, assignment, bank and product history is retained. PATCH returns history
after append. The response still has the existing most-recent-12-events limit;
older events remain stored. There is no historical financial backfill.

Client detail lists only directly linked proposals from the same company with a
same-company contact. A client without a contact can still have direct history.
Unlinked legacy proposals are never inferred from phone/CPF or a shared contact.
No legacy rows are updated, merged, moved or deleted by this change.

Proposed **read-only inventory**, for a future separately authorized data review:

```sql
SELECT p.id, p."companyId", p."contactId", p."multicredClientId",
  CASE WHEN p."multicredClientId" IS NULL THEN 'UNLINKED'
       WHEN c.id IS NULL OR c."companyId" <> p."companyId" THEN 'CLIENT_SCOPE'
       WHEN ct.id IS NULL OR ct."companyId" <> p."companyId" THEN 'CONTACT_SCOPE'
       WHEN c."contactId" IS NOT NULL AND c."contactId" <> p."contactId"
         THEN 'CONTACT_LINK'
       ELSE 'REVIEW_IDENTITY' END AS reason
FROM "Proposal" p
LEFT JOIN "MulticredClient" c ON c.id = p."multicredClientId"
LEFT JOIN "Contact" ct ON ct.id = p."contactId"
WHERE p."companyId" = $1
  AND (p."multicredClientId" IS NULL OR c."companyId" <> p."companyId"
       OR ct."companyId" <> p."companyId"
       OR (c."contactId" IS NOT NULL AND c."contactId" <> p."contactId"));
```

This inventory deliberately omits CPF, phones and financial values. It is not
executed against production. A future operator must inspect evidence for each
record and authorize a distinct repair, not an automatic phone-based migration.
Existing general proposal listing, administrative deletion/cascade behavior,
financial aggregation and pagination are unchanged. This stage does not claim
DB-enforced append-only retention or solve those separate legacy limitations.

## Validation and rollback

Local validation: Node 24.14.1, Prisma 5.22.0, disposable PostgreSQL 18.6;
51 existing migrations applied. Passed: 34 new unit tests, 14 new PostgreSQL
scenarios, 248 related unit regressions and 33 OpenCredit/inbound PostgreSQL
regressions. Both schema validations, verify (TypeScript/ESLint), production
build and diff-check passed. CI additionally validates Node 20 on Linux.
The initial development runs exposed fixture collisions/contamination, which
were corrected without relaxing assertions or retrying failed business writes.

Independent execution of the base parsers confirmed `-1 -> -1`,
`"1234.56" -> 123456`, `"-12" -> 12` and `"1.5" -> 15`.
The shared parser and route regression cases now reject negatives/fractional
terms and persist `"1234.56"` as exactly 1234.56.

Unit tests cover accepted/rejected amounts, cents, Int32 terms, original CPF
inputs and direct-history projection. The dedicated PostgreSQL suite invokes
real authenticated route bodies against synthetic tenants; it covers permissions,
identity conflicts, concurrent registration/edits, exact persistence and history,
legacy exclusions, tenant isolation and absence of conversation/outbound effects.
It refuses nonlocal databases and requires `CI=true`, `MULTICRED_POSTGRES_TEST=1`
and database `qevora_multicred_test` with fixed synthetic CI credentials.
External fetch is replaced by a throwing function in the test process.
The existing migration chain is used without changes. Both suites run in CI;
the PostgreSQL suite has a database separate from all existing suites.

Rollback is an application-code revert only, with no reverse migration or data
deletion. Decimal fields and new history action strings use existing columns;
the older application can read them. Rolling back reintroduces permissive legacy
validation and indirect client history; keep this risk explicit. Never delete
new history rows or rewrite old amounts as part of rollback.
