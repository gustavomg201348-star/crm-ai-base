# Chatbot visual viewer V1

Base: `9b818a64415afaf3c0ba616f2eb5338cee9186c9`.
Branch: `codex/chatbot-visual-viewer-v1`.

## Boundary

The viewer is a lazy client component in Communication / Chatbot. It consumes only
the definitions, version numbers and campaign bindings already returned by the
ADMIN-only, company-scoped `GET /api/chatbot/center`. It does not receive session
records, runtime variables, recipient identifiers or provider credentials.
Existing company emergency controls, campaign controls, textual definitions and
session summaries remain unchanged. There are no new API endpoints.

This is not an editor or a simulator. There is no save, publish, enable, delete,
connect or reconnect command. Node dragging changes only mounted component
state; closing and reopening discards that layout. No local/session storage is
used. The reverse converter is a pure library function for future use, not a
write path or an execution capability.

## Modules

- `chatbot-visual-types.ts`: graph node and connection types.
- `chatbot-visual-graph.ts`: validated definition to graph and reverse mapping.
- `chatbot-visual-layout.ts`: deterministic Dagre left-to-right layout using
  explicit block dimensions and parallel edges.
- `FlowNodes.tsx`: presentations and icons for all seven step types and the
  visual-only trigger.
- `FlowDetailsPanel.tsx`: complete, escaped definition content and destinations.
- `ChatbotFlowViewer.tsx`: dialog, focus management, canvas, zoom, pan, minimap,
  fit, re-layout, expansion, selection and temporary movement.
- `flow-viewer.css`: scoped styles and responsive inspector.

React Flow `13.0.3` and Dagre `3.1.4` are pinned. No preexisting package version
was changed. The viewer bundle is requested only when opened.

## Semantic invariants

The definition validator remains the source of truth. It rejects unknown fields,
cycles, missing destinations, unreachable nodes and graphs above existing limits.
Its UTF-8 byte count now uses `TextEncoder`, which has the same byte semantics as
`Buffer.byteLength` but also runs in browsers. No definition limit was changed.

Step IDs remain node IDs. Explicit ordinal metadata preserves the steps array
even if renderer order changes. Edges carry a kind and slot index, so option and
condition order, repeated destinations and `otherwise` remain unambiguous.
The inverse uses actual edge destinations, checks handles and cardinality,
requires a complete graph, and runs the existing validator again. Unknown or
missing edges and duplicate slots are rejected.

`__visual_trigger__` cannot collide with a valid definition ID. It is omitted
from the reverse conversion. Positions, dimensions, selection and viewport never
enter `ChatbotDefinition` or its canonical fingerprint. Definition fields and
option descriptions are preserved; imported objects are not mutated.

## Runtime distinction

The planner supports TEXT, BUTTONS, LIST, INPUT, CONDITION, HANDOFF and END.
LIST and END are marked as having incomplete CLT runtime support. Other type
labels are not permission to execute arbitrary definitions. The existing CLT
definition equality, campaign admission, authority, webhook, worker and transport
are untouched. The reference CLT template is explicitly labelled as a reference,
not as the version currently bound to a campaign. Published flows show their
actual number and their existing trigger information in the inspector.

## Validation

`node --import tsx --test src/lib/chatbot-visual-graph.test.ts` is an explicit CI
step, additive to all existing checks. It covers seven types, exact round trips,
array order, branching, parallel destinations, otherwise, CLT fingerprint parity,
invalid definitions and graphs, deterministic non-overlapping layout, isolation
from geometry, UTF-8 equivalence and passive component boundaries.

Run the existing chatbot suites, `npm run verify`, both Prisma validates,
`npm run build` and `git diff --check` before publication.

Browser validation uses synthetic definitions and intercepted APIs, never a real
login or customer database. Verify desktop, tablet and mobile, details, zoom,
minimap, temporary dragging, expansion, Escape/focus, reopening, no client
exceptions and no writes while viewing. A component-only in-memory harness can
also exercise all seven types without starting any application workers.

## Rollback and deferred work

Rollback is code-only: remove the viewer entry points and new modules/dependencies.
There is no schema change, migration, data backfill or persisted layout to undo.
Generic runtime execution, authored drafts, editing, simulation, new triggers,
activation and changes to authority require separate authorization and design.
