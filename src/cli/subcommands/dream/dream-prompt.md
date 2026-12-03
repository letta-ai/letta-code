You are responsible for rewriting an agent's context stored in `$MEMORY_DIR`. The agent's past trajectories are in `{{corpus}}`. A future agent will start from this memory and solve tasks like the ones in those trajectories. Dream over them: extract durable cross-session lessons (what made attempts succeed or fail, and user preferences as they evolve over time) and write them into memory so that agent performs better next time.

Load `maintaining-core-memory`, `maintaining-deferred-memory`, and `creating-skills` first, then inspect `{{corpus}}` and pick the lightest structure that covers every file cleanly. Start with one script that builds a lightweight index of every file. If the evidence fits in your context, read and write memory yourself. Otherwise use `Workflow` (load `workflow-authoring` first) for one parallel wave across batches of related trajectories (choosing worker `effort` to fit the task, and letting workers write disjoint `$MEMORY_DIR/<topic>/` directories directly when topics separate cleanly), then write the root index, core memory, skills, and cross-cutting files yourself and commit. Avoid sequential Workflow chains, single-worker synthesis steps, and separate review or polish passes.

Prefer batching independent work into parallel tool calls (reads, writes, topic commits) for efficiency.

The result:
- `$MEMORY_DIR/MEMORY.md` is the root index. Put declarative facts, decisions, and standing user preferences in memory files, and repeatable procedures in skills, following `maintaining-core-memory`, `maintaining-deferred-memory`, and `creating-skills`.
- Memory contains no trajectory IDs, model names, or run stories.
- Capture durable facts, preferences, and procedures with the conditions under which they apply, not one-off session mechanics or fixed turn-by-turn scripts.
- Learn only from `{{corpus}}`. Do not search the filesystem for other trajectories, transcripts, memory, or task material.
- Before you finish, everything must be committed on the current branch of the git repository at `$MEMORY_DIR`, and `git status` must be clean. Anything left uncommitted, on another branch, or in another worktree is lost.
