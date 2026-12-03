# Chatbot visual simulator V1

Base: `90174898f74890c605263d0d61f366bfc2204f26` (PR #269).
Branch: `codex/chatbot-visual-simulator-v1`.
Preflight: post-merge run `47012876983` completed successfully in both jobs.

## Execution boundary

The simulator is an in-memory adapter of `planChatbotExecution`, not another
execution engine. It supplies synthetic START/reply events, prompt deliveries,
scopes and inbound receipts. Only the planner selects destinations, captures
variables, evaluates conditions, enforces ordering/limits and closes a run.

Synthetic references use the explicit `simulation-only:` namespace and a fresh
run ID. No real company, channel, customer, contact, conversation, session,
published version, message or provider identifier is used. The planner's
PUBLISHED input is a synthetic projection required by its existing contract,
not a persisted version and never publication permission.

All plans retain `executable: false`. HANDOFF only renders the inert DEFAULT
queue plan, with no assignee and no transfer. Activation assessment remains
unconditionally blocked. No commercial runtime, authority service, worker,
foundation service, transport, bank, AI or persistence module is imported by
the simulation adapter or panel. No APIs, migrations or server handlers are
added. Existing ADMIN and company-scoped Central/draft access is unchanged.

## Snapshot and interaction

Test flow validates the selected editor document, then validates the executable
definition again in the adapter. Invalid drafts cannot start; diagnostics remain
available and locate affected blocks. Published originals, saved drafts and local
unsaved edits use the same entry point, without saving as a side effect.
Published definitions also have a Central shortcut that opens an in-memory copy
directly in simulation, without creating a persisted draft first.

The definition is cloned and recursively frozen at start. Its isolated layout
is copied separately. While the panel is open, editing, draft saving, reloading,
mode changes and block movement are disabled. The editor's pre-test viewport is
restored before draft viewport tracking resumes. Restart uses the tested snapshot
with a fresh synthetic run ID; returning to the editor discards the run. Closing
the editor also discards simulation state. Nothing is stored in browser storage.

### Viewport restoration lifecycle

React Flow 13 queues fitView internally; canceling an outer animation frame does
not cancel an already submitted fit. Restoring before this work completes can
overwrite the restored transform and mark a clean draft dirty.

`chatbot-simulation-viewport.ts` coordinates editor, simulation and restoring
phases. Every editor-owned fit/zoom operation is tracked through its public
Promise. A phase change invalidates queued application callbacks. Closing removes
the simulator and reinstates the previous editor panes/selection while interaction
and viewport tracking remain suspended. The coordinator drains submitted work,
observes three matching layout frames, applies the exact pre-test viewport once,
then checks layout stability and the actual transform before resuming tracking.
Layout observation has a 60-frame safety bound; there is no retry of viewport
writes. Failure keeps editing/saving locked and reports an error, not success.

The draft viewport reducer, its saved baseline and editor history are never reset
by simulation. Saved and unsaved pre-test geometry are both preserved. Real zoom
changes after restoration still mark a draft dirty. React Flow's implicit fitView
prop is replaced with tracked initial fitting so there is no unowned fit queue.
Resize observers, animation frames and key listeners are cleaned up on unmount;
effect replay in development Strict Mode does not dispose a live coordinator.
Escape exits the simulator before closing the editor, including when focus was on
a now-disabled Stop button. Selection notifications from drained simulation work
cannot replace the editor's restored selection.

BUTTONS and LIST pass the actual option ID from the immutable snapshot. INPUT
and free-text invalid replies pass their exact local values to the planner.
Every response carries the currently rendered logical prompt ID. An old/double
click cannot answer the next prompt, even when it reuses an option ID. Prompt
deliveries and context IDs are visibly synthetic, not fabricated Meta evidence.

The panel projects returned commands as virtual messages. Variables, outcomes,
visited steps and condition destinations come from planner output. It never
uses presentation matching to select execution targets or normalize CLT text.
Consequently a phrase only matches CONDITION according to the planner's exact
contract, not according to additional commercial-runtime interpretation.

Canvas edges follow the planner's ordered source/target decisions. Visual ports
are matched to the accepted option identity or observed condition value, always
against that already returned destination. This presentation metadata never
changes a planner result. Multiple exits sharing a destination do not all become
highlighted; an unprovable port is omitted rather than guessed.

## Browser-compatible fingerprints

The planner previously depended on Node's synchronous createHash. Browser
simulation needs the same deterministic synchronous SHA-256, so only its hashing
calls now use `chatbot-sha256.ts`, backed by pinned `@noble/hashes` 2.4.0.
The dependency has no dependencies and requires Node >=20.19.0; CI uses Node 20.
No Node crypto polyfill, server API or asynchronous alternate planner is added.

Tests compare hexadecimal hashes against Node for UTF-8, Unicode, lone
surrogates and long inputs. Definition fingerprints, logical prompt identities,
receipt fingerprints and command idempotency keys are compared to the original
Node formula. Existing planner security/activation tests remain mandatory.
The static import boundary also checks the portable hashing module's imports.
Legacy-state regressions independently construct waiting states with Node's
createHash and resume them in the current planner on Node and in a browser
bundle without Node capabilities. They verify original receipts, definition/event
fingerprints, prompt identities, command keys, Unicode and idempotent replays.

## Resource and privacy limits

The existing executable definition limits remain unchanged (100 steps, 64 KiB).
Simulation caps are 100 events, 100 executed steps, 100 commands, 200 messages
and 512 KiB of transcript plus diagnostic history. A projected result exceeding
the history cap is not committed; the previous run becomes locally BLOCKED.
Planner errors expose only their fixed error code, never a native error or stack.
No automatic timers, retries, workers or animation-driven execution are used.

Diagnostic content and typed values are rendered only inside the local panel.
No console logging, telemetry, network call or persistence is performed. Use
synthetic data only; do not enter customer or financial data into a demo.

## Verification and limitations

The dedicated CI step runs the new simulator suite, including a real browser
bundle evaluated without Node, network or storage capabilities. Tests cover all
seven types, CLT paths, otherwise, invalid/ambiguous/stale input, freeze/restart,
terminal states, independent scopes and resource limits. Browser checks use
synthetic definitions/drafts and verify zero API requests, unchanged originals,
restored draft viewport, current-block/path highlighting and responsive layout.
Deterministic scheduler tests cover delayed native fits, cancellation, failed
writes, mismatched transforms, unstable layout, disposal and repeated lifecycles
without real sleeps. Browser regression includes saved `(120,80,0.6)`, changed
content with undo/redo, unsaved viewport, repeated opening, restart, node lookup,
resize, button/Escape exit and post-restoration dirty tracking on desktop/tablet/
mobile. Browser tests remain synthetic and separate from database integrations.

LIST and END are supported by the planner but retain runtime CLT warnings.
Simulation success does not prove production transport, authority, durable
correlation, Meta constraints or commercial-runtime execution. There is no
publication, activation, real handoff or Stage 06 functionality.

Rollback is code-only: remove the launch/panel/adapter and its optional render
metadata/styles. The SHA-256 call substitution can be independently reverted
with its dependency if necessary; its output contract is unchanged. No stored
simulation state, migration or data rollback exists.
