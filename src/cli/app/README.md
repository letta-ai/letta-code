# Interactive terminal

The default interactive entry point mounts `TerminalSessionHost`, which exits the Ink startup screen and hands the terminal to the `src/tui/` frontend. It starts the embedded app server and connects the SDK session. `letta --cloud` and `letta --connect <ws-url>` use the same store and renderer with an existing WebSocket endpoint.

`terminal-session.ts` owns the server connection, transcript accumulator, optimistic input, pending approvals, queue and device status. The listener executes turns and tools. Rendering, input routing, and dialogs live in `src/tui/`; see `src/tui/ARCHITECTURE.md`.
