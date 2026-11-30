---
name: workflow-authoring
description: Reference for writing a Workflow tool script (script API, gotchas, delegation and cost rules, diagnosing a run). Load before authoring a script for a workflow the user already opted into; it does not itself authorize running one.
---

# Workflow authoring reference

Scout inline first (list files, scope the diff) to find the work list, then pass
it to the script via `args`. Scripts are plain JavaScript, NOT TypeScript, and
run in an async context: use `await` and `return` the final result.

## API

```js
export const meta = { name: 'kebab-name', description: 'One line', phases: [{ title: 'Scan', detail: 'optional' }] }
```
`meta` must be a pure literal: no variables, calls, spreads, or interpolation.

- `agent(prompt, opts?)` → final text, or a validated object with `schema`.
  Opts: `label`, `phase`, `schema`, `json`, `model`, `effort`, `allowedTools`,
  `systemPrompt`, `skills`, `timeoutMs` (default 10 min), `maxToolCalls`,
  `conversationId`. Failures reject with the cause, `callIndex`, and
  `conversationId` when available.
- `pipeline(items, stage1, stage2, ...)` → each item moves through the stages
  independently; stages receive `(prevResult, originalItem, index)`. A thrown
  stage skips that item's remaining stages; siblings finish, then it rejects.
- `parallel(thunks)` → barrier: awaits every zero-arg function, then rejects if
  any threw.
- `tools.<name>(args?)` → calls a built-in tool for this turn or an MCP tool
  (`tools.mcp__server__tool`) under the user's permission rules; a call that
  would need approval throws. Built-ins resolve to text; MCP tools resolve to
  `structuredContent`, else text (parsed if JSON), else the raw `content` array.
  Agent, Workflow, AskUserQuestion, and SendAgentMessage are not exposed.
- `listTools()` → `[{ name, description }]`; `describeTool(name)` →
  `{ name, description, inputSchema }` or `undefined`.
- `decide(state, questions, opts?)` → calibrated answers about `state` (not a
  subagent; cannot read files). `questions` is an object keyed by id, each with
  `instructions` and `type` (`choice` with a criteria map, `score` with a
  criteria array, or `noul`). Returns `{ answers }` keyed by id, or `null`.
- `phase(title)` groups later calls in progress output; `log(message)` emits progress.
- `budget.spent`, `budget.limit`, `budget.remaining` in USD (`limit` and
  `remaining` are `null` without `maxCostUsd`). Reaching the limit rejects new
  calls with `code: "budget_exceeded"`.
- `args` is the tool's `args` input, verbatim. Pass arrays and objects as JSON
  values, not encoded strings.

## Gotchas

- Each `agent()` starts fresh: no memory, conversation context, or skills unless
  passed. Put file paths, rules, and the return shape in the prompt. Its final
  text is the return value.
- Workers inherit the invoking session's tools and model unless `allowedTools`
  or `model` is set. An unknown `model` handle rejects the call.
- `agent()` and `decide()` share one concurrency pool (default 16); extra calls
  queue. One `parallel()` or `pipeline()` call accepts at most 4096 items.
- Each run writes its script, args, and `journal.jsonl` (one line per completed
  call with its outcome and conversation id) under
  `${LETTA_CONFIG_DIR:-$HOME/.letta}/workflows/executions/<id>/`. Read the
  journal before diagnosing an empty or odd result.
- A failed run is not resumable; fix the script and run it again. A finished
  worker can continue with `agent(prompt, { conversationId })` using an id from
  the journal.

## Delegation and cost

- Every `agent()` call spawns a full model session and multiplies cost and
  latency. Do single lookups, small edits, and sequential work inline instead
  of delegating.
- Scale spawns to the task: simple work runs inline or in 1 agent; a small
  task or comparison uses 2-4 subagents; a larger fan-out is only for many
  genuinely independent items that each need their own context.
- Prefer 1-2 phases: parallel workers, then at most one organize or synthesize
  step. Avoid multi-stage chains.
- No roster of extra solvers, checkers, voters, critics, or auditors that redo
  or grade the same answer unless the user asks; each extra pass multiplies cost.
- Default to `pipeline()`. Use `parallel()` between stages only when a stage
  needs all prior results at once, such as deduplicating before costly work.
- Use `tools.*()` for deterministic reads and writes; pass `allowedTools: []`
  and a `schema` when a stage's input is already in the prompt.
- Pick `effort` per stage (`low` for mechanical steps) and a cheaper `model`
  when you know a valid handle.
- Have workers write large outputs to files and return paths. Catch errors
  inside callbacks when partial results are useful, check `budget.remaining`
  between stages, bound loops with a round counter, and `log()` anything skipped.
