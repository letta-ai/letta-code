Execute a workflow script that orchestrates multiple subagents deterministically (loops, conditionals, fan-out) rather than model-driven.

Workflows run in the background: this tool returns immediately with a task ID, and a <task-notification> carrying the script's return value arrives when the workflow completes. Do not poll or sleep for it, and never fabricate the result before it arrives. TaskStop aborts the run. With `wait: true`, the workflow runs in the foreground instead and this tool returns the script's value directly; `wait` defaults to true in one-shot headless runs that cannot receive notifications.

Scripts that call `agent()` or `decide()` spend money on subagents and model calls. Run one only when the user explicitly asked for a workflow or multi-agent orchestration ("use a workflow", "fan out agents") or a skill's instructions call this tool; otherwise describe the workflow and ask first. For scripts that only call tools, use CodeMode instead.

Every `agent()` call spawns a full model session and multiplies cost, so do single lookups, small edits, and sequential work inline. Keep spawns proportional to the independent work that genuinely needs separate context, and add no extra solvers, checkers, voters, critics, or auditors that redo or grade the same answer unless the user asks.

Pass `maxCostUsd` when the user gives a spending limit. Reaching it rejects new calls with `code: "budget_exceeded"` and fails the run with what was spent, unless the script catches that rejection and returns partial results; in-flight model steps finish first, and completed results are saved to the journal. Scripts can read `budget.spent`, `budget.limit`, and `budget.remaining` (USD; limit and remaining are null without a budget, and spent and remaining are null once any usage had no cost estimate) to scale back before the limit.

Scripts can call tools directly: `await tools.<name>(args)` for this turn's built-in tools and `await tools.mcp__server__tool(args)` for the agent's MCP tools, subject to the user's permission rules. `await listTools()` returns `[{ name, description }]`; `await describeTool(name)` returns `{ name, description, inputSchema }`, or `undefined` for an unknown tool.

Scripts are plain JavaScript and must begin with `export const meta = {...}`, a pure literal (no variables, calls, or interpolation). Pass the work list via `args`. `process.env` holds the variables a shell command sees plus the agent's secrets. Prefer `pipeline()` so each item moves to its next stage as soon as it is ready. Await `agent()` calls: failures reject with the cause, `callIndex`, and `conversationId` when available. `parallel()` and `pipeline()` let siblings finish, then reject if any callback failed; a failed pipeline item skips its remaining stages. Catch errors explicitly inside callbacks for best-effort processing.

Before authoring a script, load the `workflow-authoring` skill: the script API, script-writing practices, and how to diagnose a run.
