# Agent

Delegate a specific task with a verifiable finish line to a worker that can run on another computer. External harnesses use their own sessions and memory.

Use SendAgentMessage to steer the worker. Continue your own work until the result arrives, then relay it to the user. Report pending work as still running.

Progress and history:
- `Output file`: readable progress log.
- `Event log`: complete, untruncated JSONL record of tool calls, tool results, messages, and reasoning.
- Letta agents: `letta messages list --agent <agent_id> --conversation <conversation_id>` reads the full conversation, including later turns.
