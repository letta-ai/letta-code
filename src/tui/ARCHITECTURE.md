# Terminal frontend

The interactive client mounts a single pi-tui alternate screen after startup selects a conversation. Embedded and attached clients share the renderer. Each connection owns its TerminalSession, which resumes the SDK session, reduces transcript events, and publishes immutable snapshots. The renderer subscribes before connecting and reads the current snapshot on every update.

The screen places the transcript above a height-limited dock. The dock gives pending approvals priority over dialogs and the composer. Each approval action captures its request object and checks the head of the live queue before resolving it. The composer retains the draft as focus moves. Dialog actions call the session APIs so switching targets, changing models and editing skills follow the same server protocols across connection modes.

One input listener handles global shortcuts and discards key releases. The focused pi-tui widget handles the remaining input. Shutdown removes the subscription, restores terminal modes and logging, and releases the connection in the caller.
