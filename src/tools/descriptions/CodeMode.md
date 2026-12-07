Run a JavaScript async function body that calls tools and returns only the results you need.

Call built-in and server-side tools with `await tools.<name>(args)` and MCP tools with `await tools.mcp__server__tool(args)`; `listTools()` and `describeTool(name)` list tools and their schemas. Failed calls throw. `args` holds optional input, `process.env` holds the variables a shell command sees plus the agent's secrets, and `console.log()` output is captured.

When a shell is available, use `await sh(command)` or a tagged template. A command that exits with a non-zero status returns its output with the exit code. Use `await sleep(ms)` to pause a script. In a conversation, use `store(key, value)` and `load(key)` to reuse JSON data across calls in the same process.

`await decide(state, questions, options?)` makes one typed model decision. `questions` is an object of id → `{ type, instructions, criteria }`: `choice` takes a criteria map of id → description, `score` a criteria array, `noul` no criteria. It resolves to `{ answers }` keyed by question id (`.choice`, `.score`, or `.noul` in 0–1), or `null` after an invalid answer.

Returns `{ result, output }`. Like a shell command, a script still running after a brief wait continues in the background and its result arrives as a task notification; `run_in_background: true` returns the task ID immediately. Set `yield_time_ms` to choose how long to wait and `max_output_chars` to limit the result. Use CodeModeWait with the task ID to read new output, wait for completion, or terminate the script. TaskStop also aborts it.

Nested calls follow permission rules. A call that needs approval waits for the interactive client to approve or deny it. This is not a security sandbox.
