# Handoff

Give a self-contained task to an external coding harness. State the goal, the context and paths the worker needs, and how to verify completion. Use Agent for parallel Letta Code work on this computer.

Use SendAgentMessage with the Agent ID from the launch receipt to steer or continue the worker. Continue your own work until notified, then relay the result. Report pending work as still running.

Set `reasoning_effort` to choose the harness’s reasoning level.

Progress and history:
- `Output file`: readable progress log.
- `Event log`: complete JSONL record of tool calls, tool results, messages, and reasoning.
