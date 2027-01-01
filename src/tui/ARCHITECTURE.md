# `src/tui/` architecture

`src/tui/` is the terminal chat frontend. It renders with
`@earendil-works/pi-tui` (`TuiAltScreen`) and talks to the app server through
the React-free session core in `src/cli/app/`. It serves local `letta`,
`letta --cloud`, and `letta --connect <ws-url>`.

Chat composes the message, tool execution, editor, model and thinking selector,
and footer components from the pinned pi-coding-agent development dependency.
The build bundles the imported modules. The Letta session supplies model
catalog entries, approvals, tool arguments, and snapshots.

## Session boundary

```
src/cli/app/run-tui.ts ──▶ TuiApp (src/tui) ──▶ TuiSession ──▶ TerminalSession (src/cli/app)
                                                            ├─ openEmbeddedTerminal()   local
                                                            └─ createAttachedClient()   --cloud / --connect
```

- `session-port.ts` declares `TuiSession`: the public surface of
  `TerminalSession` minus transport events. Tests use a fake
  (`src/test-utils/tui-fake-session.ts`) and a headless xterm
  (`src/test-utils/tui-virtual-terminal.ts`).
- `TerminalSession` owns history reconciliation, optimistic echoes, the
  approval FIFO, queue events, and model catalog state. Nothing here
  re-implements those.
- `src/cli/app/run-tui.ts` builds the client and session, starts `TuiApp`, and
  redirects `console.*` to a log file (`src/utils/console-sink.ts`) while
  pi-tui owns the terminal.
- `src/cli/app/terminal-view-model.ts` holds the pure snapshot helpers the app
  uses: submission intent, queued rows, approved tool arguments, mode cycling.

### Import rule (enforced by `scripts/check-layer-boundaries.js`)

Files under `src/tui/` must not import `ink`, `react`, `@/cli/components/*`,
`@/cli/hooks/*`, or any `.tsx` module, directly or transitively.

## Modules

| File | Responsibility |
| --- | --- |
| `tui-app.ts` | `TuiApp`: layout (`ScrollView` transcript over a `VStack` dock), welcome header, queue and status lines, session-backed footer, submit, and the sync loop from snapshot to screen. |
| `transcript.ts` | One cached component per transcript row: upstream user and assistant message components for prose and thinking, tool panels, notices. |
| `tools.ts` | Tool panels: `ToolExecutionComponent` tinted by status (pending, success, error), headers, clipped output, and diffs from server previews or tool arguments. |
| `picker.ts` | `Picker`: the dialog for Letta-specific choices. Top and bottom rules around an optional body, an `Input`, and a `SelectList`. |
| `dialogs.ts` | Upstream model and reasoning selectors plus Letta pickers (approvals, questions, `/agents`, `/resume`, `/memory`, `/help`, `/login`) plus `/skills` on `SettingsList`, and the priority-ordered registry the app walks. |
| `composer.ts` | `ComposerEditor` on pi-coding-agent's `CustomEditor`, with `CombinedAutocompleteProvider` for slash commands and session-backed `@` file search. |
| `key-router.ts` | Global shortcuts as a pure input listener; key releases never act. |
| `theme.ts` | Letta palette for dark and light terminals and the pi-tui component themes. |
| `sanitize.ts` | Strips terminal control sequences from untrusted text. |

## Invariants

- Only key presses act; Kitty key releases pass through untouched.
- Submit sends `getExpandedText()`, and a draft the server rejects is restored.
- An approval dialog answers only the request it was built for, and only while
  that request is first in the queue.
- A dialog keeps its state while a higher-priority dialog owns the dock.
- Every string from the model, tools, or the server is sanitized before it is
  drawn.
