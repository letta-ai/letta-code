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

## Rendering and input

`tui-app.ts` subscribes to session snapshots and mounts a pi-tui `VStack`.
The transcript occupies a trailing-follow `ScrollView`. The dock reserves
space for the editor or active dialog, the queue, and a two-line footer.
`chat-layout.ts` computes the row budget from the terminal height.

`transcript.ts` renders assistant output and expanded reasoning with
`Markdown`. User messages and tool calls use padded `Box` components.
Tool panels show server diff previews when available and can derive a
preview from edit, write, or patch arguments. Ctrl+T, Ctrl+R, and Ctrl+O
toggle reasoning, reminders, and tool details respectively.

`composer.ts` reads the expanded draft before submission. The submit path
preserves leading whitespace, retains an offline draft, and restores a failed
send when the editor is empty. `session-autocomplete.ts` uses the server
file search for `@` and pi-tui command completion for slash commands.

## Dialogs

`picker.ts` combines `Input`, `fuzzyFilter`, and `SelectList`, with nested
pages for reasoning effort and memory contents. `session-pickers.ts`
provides model selection, paginated agent and conversation selection, help,
memory files, and a `SettingsList` for skills. The agent list supports
switching. Agent creation, deletion, unpinning, and collection tabs are absent
from this frontend.

The dock gives the first pending approval priority. An approval captures the
request object used by `TerminalSession.decide`. A picker retains its search
while an approval preempts it. Blocking and posted questions share
`QuestionDialog`, which returns answers keyed by question text.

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

Not in this directory yet:

- Image paste (`Ctrl+V`) and image rendering in the transcript.
- Bash mode (`!` prefix) and the `Ctrl+D` queue hold toggle.
- Mod panels, mod status lines, and mod dialogs.
- Opening the memory viewer in a browser.
- Commands the app server does not list in `supported_commands`. They are not
  offered in completion; typing one keeps the draft and shows a notice.
- The startup agent and conversation selection screens, which still run in the
  Ink bootstrap before the handoff.
