# Chatbot visual editor V1 - temporary local documents

Base: `c95e53a32050c5ca45ccf20b100cde0a02f9b8df` (PR #267).
Branch: `codex/chatbot-visual-editor-v1`.

## Boundary and entry

Communication / Chatbot retains the existing viewer and adds Edit copy next to
each reference/published definition. Both components are lazy. The existing
ADMIN-only, company-scoped Central supplies all input data. No API, authorization,
database, dependency, migration, campaign or runtime change is introduced.

The editor receives only the definition and display metadata. It does not receive
session variables, customer records, credentials or an execution capability.
There is no save, import, export, publish, activate, simulation or CRM action.
No browser storage is used. Unmounting discards the entire document and history.

## Original versus local document

`createEditorHistory` validates and clones its input. The original document is
retained separately from the editable present and history. Switching to
Visualization displays that original, not a conversion of the modified copy.
Switching back to Editing retains local work. Moving blocks in Visualization
changes only renderer state; it does not modify either document.

An `EditorDocument` is NOT a `ChatbotDefinition`: it has blocks, separate positions,
a nullable initial block and a visual trigger position. Mandatory text and targets
may be empty while editing. There is no executable schemaVersion on this type.
Only the final validation result may contain a valid `ChatbotDefinition`.

## Reuse and graph structure

The editor reuses the seven node presentations, handles, graph types, connection
slots, Dagre layout, visual converter and definition validator from the viewer.
The existing edge factory is exported without changing its output.

Destinations are stored with their semantic slot (next, option, branch, otherwise)
inside each temporary step. Rendered edges are derived from those slots, avoiding
a second competing copy of connectivity. Reordering an option moves its ID, title,
description and destination together. The same applies to condition branches.
Each slot has one target, which is replaced on reconnect. Invalid cycles may be
drawn but remain visibly invalid. The trigger only selects entryStepId.

Removing a block clears incoming destinations and, when necessary, the initial
block. Duplicating creates a new unique block ID and copies content/outgoing
destinations; it does not invent incoming links. Internal option IDs are preserved
within their separate block scope. New blocks use free, bounded positions.

## Commands and history

`reduceEditor` applies pure, atomic commands: add, remove, duplicate, update, move,
entry, connect, disconnect, reconnect, arrange, empty, restore, undo and redo.
No command mutates its input. A failed command does not record a partial result.

History keeps at most 60 snapshots. Typing within a focused field is coalesced;
blur, selection and structural changes end that group. Redo is cleared after a
new change. Positions and initial-step selection participate in undo/redo.
Original restoration and creation of an empty local flow are also undoable.

There are at most 100 blocks, 12 temporary options/branches per block and 512 KiB
per local document. These are resource guards, not relaxed execution limits.
The original contract still allows only 3 buttons, 10 list options/conditions and
64 KiB per executable definition. Form controls also bound individual input size.

## Validation

Detailed diagnostics identify required/oversized fields, missing destinations,
option limits, duplicate conditions, disconnected/unreachable blocks, cycles,
missing initial steps and missing reachable terminal steps. Nodes and mandatory
form fields display invalid states. The library lists diagnostics and can focus
the affected block. This diagnostic layer does not grant execution eligibility.

`validateChatbotDefinition` is always the final authority. Failure not already
covered by a detailed diagnostic produces a generic contract error and no valid
definition. Positions, viewport, selection, issues and editor flags are excluded
from that conversion. No caller publishes or executes its result in this stage.

LIST and END keep the existing CLT runtime warnings. No new block or trigger type
is introduced; equality with `buildCltQualificationDefinition` is untouched.

## Interaction and lifecycle

The toolbar exposes original/copy modes, undo/redo, empty flow, restore, deletion
and expansion. Library, canvas and inspector form separate panes. On narrow
screens, library and inspector become switchable lower panes. The inspector
provides destinations as selects in addition to mouse/touch canvas connections.
This makes every connection possible without precise dragging.

Closing a dirty copy or replacing it with original/empty requires confirmation.
Before-unload is registered only while dirty. Escape respects that confirmation.
Focus is contained in the dialog and restored on close. Keyboard undo/redo is
scoped to the editor. Viewport updates wait for container measurements; animation
frames and observers are cleaned up on unmount. Block bodies are above edges so
crossing lines do not intercept block selection.

## Validation and rollback

CI runs `src/lib/chatbot-visual-editor.test.ts` in a new explicit step, preserving
all viewer, chatbot, OpenCredit and PostgreSQL checks. Unit tests cover commands,
history, incomplete graphs, original immutability, semantic round trips, resource
limits and passive boundaries. Browser tests use synthetic data, real React Flow
handles, intercepted Central responses and no customer database.

Rollback is code-only: remove the editor entry point and its modules and revert
the optional renderer flags/shared factory export. No persisted state exists to
recover or migrate. Do not use foundation session/authority services to save a
draft; persistent authoring and execution require a separately approved stage.
