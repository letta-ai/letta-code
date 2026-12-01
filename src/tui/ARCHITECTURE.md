# `src/tui/` architecture

`src/tui/` is the terminal chat frontend. It renders with
`@earendil-works/pi-tui` (`TuiAltScreen`) and talks to the app server through
the existing React-free session core in `src/cli/app/`. It replaces the Ink
session host for local `letta`, `letta --cloud`, and `letta --connect <ws-url>`.

There is no renderer flag and no main-screen variant: `TuiAltScreen` is the
only chat renderer. pi-tui owns raw mode, bracketed paste, mouse, and Kitty
keyboard negotiation end to end, so the old Kitty preflight in `src/index.ts`
is removed.

## Session boundary

```
src/tui/  ──▶  TuiSession (session-port.ts)  ──▶  TerminalSession (src/cli/app/terminal-session.ts)
                                                    ├─ openEmbeddedTerminal()   local, in-process app server
                                                    └─ createAttachedClient()   --cloud / --connect
```

- `session-port.ts` declares `TuiSession`, the snapshot/actions interface the
  UI consumes: `snapshot()`, `subscribe()`, and the action methods (`send`,
  `decide`, `answer`, `interrupt`, `selectModel`, `select`, pickers, skills,
  memory, queue recall, permission mode, `connect`, `close`).
  `TerminalSession` satisfies it structurally; tests use a small fake
  (`src/test-utils/tui-fake-session.ts`) and a headless xterm
  (`src/test-utils/tui-virtual-terminal.ts`).
- `TerminalSession` keeps owning history reconciliation, optimistic echoes,
  approval FIFO, queue and subagent events, and model catalog state. Nothing in
  `src/tui/` re-implements those.
- Local mode keeps `openEmbeddedTerminal()` in-process so Cloud listener
  registration keeps working. While pi-tui owns the terminal, `console.*` is
  redirected to a log file (`console-sink.ts`).

### Import rule (enforced by `scripts/check-layer-boundaries.js`)

Files under `src/tui/` must not import `ink`, `react`, `@/cli/components/*`,
`@/cli/hooks/*`, or any `.tsx` module, directly or through relative paths. The
checker also walks the runtime import graph from every `src/tui/` file and
fails if any path reaches `ink`, `react`, or a `.tsx` file.

Allowed: `@earendil-works/pi-tui`, `@letta-ai/letta-agent-sdk`, the session
core in `@/cli/app/*.ts`, and pure `.ts` helpers (`@/cli/helpers/*`,
`@/agent/*`, `@/permissions/*`, `@/utils/*`, `@/types/*`).

Two pure functions move out of `.tsx` files so the session core and this
directory stay Ink-free:

| Function | From | To |
| --- | --- | --- |
| `sessionDiff()` | `src/cli/components/SessionDiff.tsx` | `src/cli/helpers/session-diff.ts` |
| `highlightCode()`, `highlightCommand()`, `languageFromPath()` | `src/cli/components/SyntaxHighlightedCommand.tsx` | `src/cli/helpers/syntax-highlight.ts` |

## Module layout

All files are `kebab-case.ts`, at most 1,000 lines, tests collocated.

| File | Responsibility |
| --- | --- |
| `run-tui.ts` | Entry points: `runAttachedTui()` (`--cloud`, `--connect`) and `runEmbeddedTui()` (local). Builds the client/session, starts `TuiApp`, awaits exit, closes everything. |
| `session-port.ts` | `TuiSession` interface and shared snapshot types. |
| `tui-app.ts` | `TuiApp`: constructs `TuiAltScreen`, layout, editor, key router; subscribes to the session and syncs views; start/stop lifecycle. |
| `chat-layout.ts` | Layout root: `VStack([ScrollView(transcript), dock])` and the dock height budget. |
| `key-router.ts` | The single input listener and its precedence table. |
| `presenter.ts` | Pure snapshot → transcript items, queue rows, status rows, footer model, submission intent. |
| `transcript-view.ts` | Keyed reconciliation of transcript items into components. |
| `message-rows.ts` | Welcome, user, assistant (streaming `Markdown`), reasoning, notice, error, command rows. |
| `tool-row.ts`, `tool-summary.ts` | Tool call rows; pure per-tool header/result summarization. |
| `diff-view.ts` | Unified diff rendering from server hunks or tool arguments. |
| `subagent-rows.ts` | Live and completed subagent groups. |
| `composer.ts` | `ComposerEditor` (extends pi-tui `Editor`) with safe submit. |
| `session-autocomplete.ts` | `AutocompleteProvider` over `sessionCommands()` and `searchFiles()`. |
| `status-bar.ts` | Streaming status line, queue banner, footer. |
| `dialog-frame.ts`, `list-dialog.ts` | Height-bounded dialog frame with its own scrolling; searchable list dialog base. |
| `approval-dialog.ts` | Tool approvals bound to one captured request. |
| `question-dialog.ts` | `AskUserQuestion`, blocking and posted. |
| `model-selector.ts` | Model picker and reasoning tier picker. |
| `agent-selector.ts`, `conversation-selector.ts` | `/agents`, `/resume`. |
| `skills-dialog.ts`, `memory-viewer.ts`, `help-dialog.ts`, `login-dialog.ts` | `/skills`, `/memory`, `/help`, `/login`. |
| `theme.ts` | Color functions and the pi-tui component themes. |
| `sanitize.ts` | Strips terminal control sequences from untrusted text. |
| `console-sink.ts` | `console.*` redirection while the alt screen is active. |

## Layout and dock bounds

```
┌ ScrollView(transcript)   basis 0, grow 1, minSize = transcriptMin ┐
│ welcome, messages, tool rows, live subagents                       │
├ dock (VStack)            basis auto, shrink 1                      ┤
│ queue banner             shrink 1, minSize 0                       │
│ status line              shrink 1, minSize 0                       │
│ slot: editor | dialog    shrink 1, minSize 3                       │
│ footer                   shrink 1, minSize 0                       │
└────────────────────────────────────────────────────────────────────┘
```

- The dock slot holds exactly one component: the editor, or the active
  approval/dialog. The editor instance is created once and is only detached
  from the slot, never recreated or re-seeded, so drafts, paste markers, and
  undo history survive every dialog.
- `transcriptMin = rows >= 16 ? 4 : 2`.
- `slotBudget(rows) = max(3, rows - transcriptMin - footerRows - statusRows - queueRows)`.
  Every dialog renders through `DialogFrame`, which is given the budget before
  each frame and never returns more lines than it. Content that does not fit
  (diff previews, lists, help text, memory previews) scrolls inside the frame
  and the frame consumes wheel events. The frame keeps its title row and its
  option/hint rows and gives the remainder to the scrollable body, so controls
  are never clipped.
- The queue banner is capped at 3 rows. On terminals shorter than 16 rows the
  queue banner and status line are hidden while a dialog owns the slot, so the
  dialog keeps its title and controls.
- `slotBudget` also caps a dialog at `max(8, floor(rows * 0.6))` rows so the
  transcript keeps context above it on tall terminals.
- Verified by headless tests at 80x24 and 60x10: the transcript keeps at
  least `transcriptMin` rows and the first and last dock rows are visible.
- Exit uses `tui.stop({ preserveScreen: true })`, which leaves the alternate
  screen and restores the shell without replaying the transcript.
- Selection copy uses `copySelection: copyToClipboard`.

## Input routing

One listener is registered with `tui.addInputListener`. It runs before focus
dispatch. Order of evaluation:

| # | Condition | Action |
| --- | --- | --- |
| 0 | `isKeyRelease(data)` | Ignore. No shortcut ever acts on a release. |
| 1 | Paste or mouse sequence | Pass through to the focused component. |
| 2 | A dialog owns the slot (approval, question, login, help, picker, skills, memory) | Pass through. The dialog handles `Esc`/`Ctrl+C` as cancel; no global shortcut runs. |
| 3 | `Ctrl+C` | Not online: exit. Editor has text: clear it. Otherwise first press arms exit and shows a hint; second press within 1s exits. |
| 4 | `Ctrl+D` on an empty editor | Exit. |
| 5 | `Esc` | Autocomplete open: pass through. Turn active: interrupt. Otherwise pass through. |
| 6 | `Shift+Tab` | Cycle permission mode. |
| 7 | `Tab` on an empty editor with reasoning cycling enabled | Cycle reasoning effort. Otherwise pass through (completion). |
| 8 | `Ctrl+T` / `Ctrl+R` / `Ctrl+O` | Toggle reasoning / reminder pill / tool output expansion. |
| 9 | `Up` on an empty editor with a queued user message | Recall the queued message into the editor. |
| 10 | Offline and editor empty: `r` | Reconnect. |
| 11 | Anything else | Pass through to the editor. |

Slot priority when several are pending: approval → posted question → login →
help → picker → skills → memory → editor. Dialog instances are cached while
their state is still present, so a picker that was preempted by an approval
returns with its search text and selection intact.

### Submit

`ComposerEditor` never uses the base `Editor` submit path, which trims and
clears before notifying. On Enter it reads `getExpandedText()`, applies
`trimEnd()` only, and hands the text to the app:

- Empty text: resume a paused queue if there is one, else nothing.
- Offline: keep the draft, show a notice.
- Text equal to `/exit` exactly: exit. `"   /exit"` is a normal message.
- Otherwise clear the editor, add to history, and send. If the session
  reports a new error and did not accept the message, the draft is restored
  when the editor is still empty.

## Approvals and questions

- `ApprovalDialog` is constructed with one `Approval` object and every
  decision calls `session.decide(thatObject, response)`. The session ignores
  the call unless that object is still the FIFO head, so a stale dialog can
  never answer a different request.
- The app replaces the dialog whenever `snapshot().approvals[0]` is not the
  object the current dialog holds. Later approvals show as pending rows.
- Options: allow, allow always (first server permission suggestion), deny
  with a typed reason, `Esc` to deny.
- File tools show the server-supplied diff previews from the request context.
  The UI never reads files from disk.
- `AskUserQuestion` arrives two ways: as a blocking approval (answered with
  `decide(..., { behavior: "allow", updatedInput })`) and as a posted receipt
  in `snapshot().question` (answered with `session.answer`). Both use
  `QuestionDialog`.
- On disconnect the session denies all pending approvals; the app drops the
  dialogs on the next sync.

## Untrusted text

Agent names, tool arguments, tool output, file paths, diff content, memory
files, and server command output pass through `sanitize.ts` before styling.
It removes escape/OSC/APC sequences and C0/C1 controls (keeping newlines and
tabs) so remote content cannot move the cursor or spoof UI.

## Entry wiring

- `--cloud` / `--connect`: `src/index.ts` calls `runAttachedTui()`.
- Local `letta`: the Ink loading bootstrap still resolves the agent and
  conversation. `TerminalSessionHost` becomes a handoff host that exits Ink,
  calls `process.stdin.ref()` (Ink unrefs stdin on unmount), installs the
  console sink, and calls `runEmbeddedTui()`.

## Parity checklist

| Surface | Status |
| --- | --- |
| Welcome header, resume hints, update and Cloud registration notices | Done |
| Streaming Markdown assistant output with code highlighting | Done |
| Reasoning (collapsed/expanded, `Ctrl+T`) | Done |
| User messages, reminder pill (`Ctrl+R`) | Done |
| Tool rows: shell, read, edit/write/patch diffs, search, todo/task, plan, memory, question, generic (`Ctrl+O` expands) | Done |
| Live and completed subagent groups | Done |
| Composer, slash and `@file` completion, history | Done |
| Queue banner, queued recall, `/queue` | Done |
| Status line, footer (agent, model, effort, permission mode) | Done |
| Approvals (allow / always / deny with reason), pending stubs | Done |
| `AskUserQuestion` (blocking and posted) | Done |
| `/model` with reasoning tiers | Done |
| `/agents` (pinned, cloud, shared, local, new, delete, unpin), `/resume` | Done |
| `/skills`, `/memory`, `/help`, `/login` | Done |
| Interrupt, reconnect, permission mode cycle, effort cycle | Done |
| Server-executed commands (`execute_command`) output | Done |
| Transcript search, text selection with clipboard copy, scrollbar | Done (pi-tui) |

Not in this directory yet:

- Image paste (`Ctrl+V`) and image rendering in the transcript.
- Bash mode (`!` prefix) and the `Ctrl+D` queue hold toggle.
- Mod panels, mod status lines, and mod dialogs.
- Opening the memory viewer in a browser.
- Commands the app server does not list in `supported_commands`. They are not
  offered in completion; typing one keeps the draft and shows a notice.
- The startup agent and conversation selection screens, which still run in the
  Ink bootstrap before the handoff.
