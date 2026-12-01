# Automatic AI dispatch and human priority

The automatic reply service captures the current authority generation before
preparing a response. Immediately before transport invocation it enters a
single, non-retrying Serializable dispatch transaction on either database provider.

On PostgreSQL the guard locks the conversation row in the same order as the
human adapter, then locks any existing authority row through `authorityStorage`.
It also takes shared row locks on the company, contact and selected channel.
These locks coordinate with human adoption/transitions, conversation pause/mode
updates, company configuration updates and destination/channel changes. There
is no table lock. SQLite reserves its writer before reading the policy.

Under these locks the guard checks company scope, current authority and its
generation, owner, conversation eligibility, effective AI policy, pause,
chatbot exclusion, channel binding, native destination where applicable, and
the current verified inbound. CHECK replies additionally recheck their existing
company override/environment policy. The existing native dispatch authorization
and financial validation remain in place.

Assignment alone does not prohibit AUTO: an assigned legacy conversation with
no exclusive human authority retains the existing policy. HYBRID, COPILOT, OFF,
conversation overrides and the fixed Conferir/Verificar policy are unchanged.
Unbound legacy conversations retain the existing single eligible Meta channel
fallback; ambiguity remains denied.

## Dispatch boundary and limitations

The transport callback must synchronously initiate the request, without an
await before invoking the transport. This is the dispatch linearization point:
a conflicting committed human/configuration transition before it denies the
reply; a competing transition waits only until the short dispatch transaction
releases its row locks. The callback's response Promise is carried out of the
transaction and awaited afterwards. Network response latency does not hold the
locks. No database authorization primitive can recall an HTTP request already
initiated before takeover or guarantee the order of arrival at the provider.

Each prepared dispatch can invoke transport at most once. Transaction/COMMIT
failure after invocation and provider failures are potentially ambiguous: the
guard never retries them. Existing native operations retain their UNKNOWN
handling. This patch does not add outbound reconciliation to the legacy path
or fix other delivery/unread/SSE issues.

The guard fails closed on authorization/database failure. Lock waits are bounded
to 1 second on PostgreSQL; the dispatch transaction has maxWait 2 seconds and
timeout 5 seconds. Temporary contention can therefore suppress an automatic
reply rather than let it bypass human authority. No lock or prepared response
is retained for a later automatic retry.

## Validation and rollback

The new PostgreSQL tests clone only an explicitly named loopback test database.
They use real human authority commands, configuration updates and PostgreSQL
lock-wait observation, with deferred Promises instead of timing-based races.
OpenAI and Meta are simulated; no real messages or financial calls are made.

Rollback is a code revert of this isolated change. There is no schema,
migration, credential, production flag or operational-data conversion.
