# Agent

Delegate a specific task with a verifiable finish line to a worker that can run on another computer. External harnesses use their own sessions and memory.
On a connected desktop computer, harnesses with built-in computer use (such as Codex) can also operate local apps and signed-in browsers through their computer-use tools.

Use SendAgentMessage to steer the worker. Continue your own work until the result arrives, then relay it to the user. Report pending work as still running.

For Codex and Claude Code, set `reasoning_effort` when you want a specific level of reasoning. Asking for more reasoning in the prompt does not set the harness option.

Progress and history:
- `Output file`: readable progress log.
- `Event log`: complete, untruncated JSONL record of tool calls, tool results, messages, and reasoning.
- Letta agents: `letta messages list --agent <agent_id> --conversation <conversation_id>` reads the full conversation, including later turns.
