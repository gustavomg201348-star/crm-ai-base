# Notification SSE authorization and stability

The notification stream now uses `validateSessionToken` on its captured cookie,
both at connection and every 25 seconds (the existing heartbeat interval).
It deliberately does not reuse `getSessionFromRequest`: that helper caches the
authentication Promise on the request, which is appropriate for REST but cannot
revalidate a long-lived connection. The existing validator checks expiry and the
current user/security stamp, including role, company, email and password changes
or user deletion. Stream scope also remains bound to the initial user/company/role.
No additional role, assignment or notification visibility policy is introduced.

## Authorization bound and failures

The maximum authorization age is **30 seconds**, measured from the start of the
last successful validation using a monotonic clock. A refresh has a **5-second**
deadline. Invalid authentication, error or timeout closes/unregisters the stream;
there is no fail-open grace period after the deadline. A separate expiry timer
and a synchronous check before every enqueue enforce the bound even if refresh
or timer callbacks are delayed. A late result cannot reopen a closed stream.
This is bounded revalidation, not instantaneous revocation. Data already queued,
buffered by the network/browser or delivered cannot be recalled. Timer execution
also depends on the Node event loop; no new notification is enqueued after the
authorization deadline even if the close timer itself runs late.

At connection, invalid credentials return 401 and temporary errors/timeouts return
a sanitized 503. During streaming they close the response. The existing browser
EventSource error/reconnection behavior and REST notification loading remain
unchanged; a reconnect performs fresh authentication. Logout only removing a
browser cookie does not revoke a previously captured token on the server: the
stream follows the same security-stamp/expiry semantics as REST, and browser
cleanup closes its EventSource. This PR does not add a session revocation store.

## Resource and performance bounds

Each live connection makes one user lookup at admission and at most one additional
lookup per 25 seconds. There is no lookup per notification or overlapping refresh
within a connection. Invalid/expired tokens can be rejected before a database read.
For C healthy connections the steady additional rate is C/25 queries per second:
100 connections = 4/s, 300 connections = 12/s. Multiple tabs count independently;
no token cache extends the revocation window. Large operator/tab populations need
capacity monitoring. A timed-out lookup cannot be cancelled inside Prisma by this
patch; late results/rejections are ignored and cannot restore access.

Abort, reader cancellation, authorization failure, timeout, enqueue failure and
backpressure all share idempotent cleanup: subscription, heartbeat, expiry,
pending-auth timeout and abort listeners are removed. Up to 32 SSE chunks can be
queued; a non-consuming reader is disconnected rather than growing an unbounded
queue. This may cause a slow browser to reconnect and refresh via the existing
REST path. Each publisher callback has its own exception/rejection boundary;
failed clients are removed and cleanup failure cannot interrupt other clients.
No payload, token, user record or exception diagnostic is logged by this code.

## Current deployment limits and rollback

The subscription registry is process-local, as before. With multiple processes
or replicas an event only reaches SSE clients registered in its publishing
process. There is no durable SSE replay, cross-replica bus or guaranteed delivery
added here. Existing REST refresh remains the recovery path; Socket.IO is untouched.

No schema, migration, visual interface, worker or operational configuration change
is required. Rollback is an application revert only, followed by reconnecting
streams; it restores the original weaker authentication/fan-out behavior, so it
should be used only for a confirmed regression with security impact assessed.
No data deletion, provider request or production action is part of this PR.
