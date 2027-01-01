# Handoff

Hand off a task to a subagent running on this or a remote machine: coding and PRs, multi-step investigations, audits and analysis, training runs, and anything else that needs a repository checkout, installs, builds, or another computer. The subagent inherits your secrets and MCP tools. Use Agent for bounded work that needs this conversation, local files or state, or memory and recall.

On a connected desktop computer, external harnesses with built-in computer use (such as `codex`) can operate local apps and signed-in browsers through their computer-use tools; keep existing sandbox browser sessions on the machine that owns them. Prefer `gpt-6.1-terra` for visual or GUI-heavy `codex` tasks when available.

Each Handoff starts a new worker. To steer or continue one you already launched, even after it finishes, use SendAgentMessage with its Agent ID from the launch receipt, completion notice, or ListAgents. Continue your own work until notified, then relay the result. Report pending work as still running.

Set `reasoning_effort` to choose the harness’s reasoning level.

Progress and history:
- `Output file`: readable progress log.
- `Event log`: complete JSONL record of tool calls, tool results, messages, and reasoning.

Use `file_paths` to send local images or files with the turn. The recipient gets a path on its own computer.
