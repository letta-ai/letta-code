# Terminal frontend

The interactive client mounts a single pi-tui alternate screen after startup selects a conversation. Embedded and attached clients share the renderer. Each connection owns its TerminalSession, which resumes the SDK session, reduces transcript events, and publishes immutable snapshots. The renderer subscribes before connecting and reads the current snapshot on every update.

The screen places the transcript above a height-limited dock. A focused overlay handles the first pending approval before other dialogs. The dock stays pinned beneath the transcript. Each approval action captures its request object and checks the head of the live queue before resolving it. The composer retains the draft as focus moves. Dialog actions call the session APIs so switching targets, changing models and editing skills follow the same server protocols across connection modes.

One input listener handles global shortcuts and discards key releases. The focused pi-tui widget handles the remaining input. Shutdown removes the subscription, restores terminal modes and logging, and releases the connection in the caller.

## Input and layout

| Focus | Input | Action |
| --- | --- | --- |
| Any | Key release | Consume before dispatch |
| Approval or dialog | Escape or Ctrl+C | Dismiss the focused request |
| Composer | Ctrl+C | Interrupt the active turn or close the client |
| Composer | Shift+Tab | Cycle the server permission mode |
| Composer | Tab | Cycle reasoning effort when enabled and completion is closed |
| Composer | Ctrl+T / Ctrl+R | Toggle reasoning / system reminders |
| Composer | Escape twice | Clear the draft |
| Offline composer | r | Reconnect |
| Empty composer | Up | Recall a queued message when available |
| Composer | Enter | Submit the expanded draft, preserving whitespace |
| Transcript | Wheel or page keys | Scroll the primary viewport |

The primary scroll view holds conversation history. Bordered overlays own memory and approval previews, including server-supplied diff hunks. Page Up and Page Down scroll the preview independently. The bottom dock limits its height to half the terminal, up to fourteen rows. Shortcuts use the app server for session state and file completions. The model picker filters the server catalog and preserves the selected provider handle when applying a configuration.
