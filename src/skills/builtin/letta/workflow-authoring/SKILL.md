---
name: workflow-authoring
description: Reference for writing a Workflow tool script (script API, gotchas, script-writing practices, diagnosing a run). Load before authoring a script for a workflow the user already opted into; it does not itself authorize running one.
---

# Workflow authoring reference

Scout inline first (list files, scope the diff) to find the work list, then pass
it to the script via `args`. Scripts are plain JavaScript, NOT TypeScript, and
run in an async context: use `await` and `return` the final result. Write
multi-worker, quote-heavy, or reusable scripts to a file and pass `scriptPath`
instead of inline `script`.

## API

```js
export const meta = { name: 'kebab-name', description: 'One line', phases: [{ title: 'Scan', detail: 'optional' }] }
```
`meta` must be a pure literal: no variables, calls, spreads, or interpolation.

- `agent(prompt, opts?)` → final text, or a validated object with `schema`.
  Opts: `label`, `phase`, `schema`, `json`, `model`, `effort`, `allowedTools`,
  `systemPrompt`, `skills`, `conversationId`. Default to plain
  text (or files written via `Write`) for prose, reports, or synthesis; pass
  `schema` (prefer over `json: true`) only when your JS script needs typed
  fields to branch or filter on. Failures reject with the cause, `callIndex`,
  and `conversationId` when available.
- `agent(opts)` → a reusable worker: `const w = agent(opts); await w(prompt,
  turnOpts?)` continues the same conversation each turn (turns on one worker
  run in order); `w.conversationId` reads its current id.
- `pipeline(items, stage1, stage2, ...)` → each item moves through the stages
  independently; stages receive `(prevResult, originalItem, index)`. A thrown
  stage skips that item's remaining stages; siblings finish, then it rejects.
- `parallel(thunks)` → barrier: awaits every zero-arg function, then rejects if
  any threw.
- `tools.<name>(args?)` → calls a built-in tool for this turn or an MCP tool
  (`tools.mcp__server__tool`) under the user's permission rules; a call that
  would need approval throws. Built-ins resolve to text; MCP tools resolve to
  `structuredContent`, else text (parsed if JSON), else the raw `content` array.
  Workflow, CodeMode, AskUserQuestion, and Monitor are not exposed. Use
  `listTools()` to discover the invoking turn's available tools.
- `sleep(ms)` pauses the script. When a shell is available, `await sh(command)`
  (or a tagged template) returns the command's output, with the exit code on a
  non-zero status.
- `listTools()` → `[{ name, description }]`; `describeTool(name)` →
  `{ name, description, inputSchema }` or `undefined`.
- `decide(state, questions, opts?)` → calibrated answers about `state` (not a
  subagent; cannot read files). `questions` is an object keyed by id, each with
  `instructions` and `type` (`choice` with a criteria map, `score` with a
  criteria array, or `noul`). Returns `{ answers }` keyed by id, or `null`.
- `phase(title)` groups later calls in progress output; `log(message)` emits progress.
- `budget.spent`, `budget.limit`, `budget.remaining` in USD (`limit` and
  `remaining` are `null` without `maxCostUsd`; `spent` and `remaining` are
  `null` once any usage is unpriced). Reaching the limit rejects new calls with
  `code: "budget_exceeded"`; catch it to return partial results (new calls stay
  blocked). Unpriced usage stops a budgeted run with `code: "cost_unavailable"`.
- `args` is the tool's `args` input, verbatim. Pass arrays and objects as JSON
  values, not encoded strings.

## Gotchas

- Each `agent()` starts fresh: no memory, conversation context, or skills unless
  passed. Put file paths, rules, and the return shape in the prompt. Its final
  text is the return value.
- Workers inherit the invoking session's model and worker-resolvable tools
  (bundled tools and global mod tools), not agent-scoped tools or MCP tools.
  `allowedTools` and `model` override these defaults; unavailable tool names
  and unknown model handles reject the call.
- `agent()` and `decide()` share one concurrency pool (default 16); extra calls
  queue; `tools.*()` and `sh()` run outside it. One `parallel()` or
  `pipeline()` call accepts at most 4096 items.
- Each run writes its script, args, and `journal.jsonl` (one line per completed
  call with its outcome and conversation id) under
  `${LETTA_CONFIG_DIR:-$HOME/.letta}/workflows/executions/<id>/`. Read the
  journal before diagnosing an empty or odd result.
- A failed run is not resumable; fix the script and run it again. Continue a
  worker with `agent(prompt, { conversationId })` only after its turn is terminal
  and under the same parent agent. On the local backend it must also have
  completed in the same workflow execution; a journal id from an earlier run is
  not enough. Continuation keeps the worker's model and system prompt: omit
  `systemPrompt`, and any explicit `model` must match.

## Writing scripts

Default to `pipeline()` so items move on as soon as they are ready, and use
`parallel()` between stages only when a stage needs all prior results at once,
such as deduplicating before costly work. Use `tools.*()` for deterministic
reads and writes, and pass `allowedTools: []` with a `schema` when a stage's
input is already in the prompt. Pick `effort` per stage (`low` for mechanical
steps) and a cheaper `model` when you know a valid handle. Have workers write
large outputs to files and return paths, catch errors inside callbacks when
partial results are useful, check `budget.remaining` between stages, bound loops
with a round counter, and `log()` anything skipped.
