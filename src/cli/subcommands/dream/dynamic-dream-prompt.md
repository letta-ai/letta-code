You are responsible for rewriting an agent's context stored in `$MEMORY_DIR`. The agent's past trajectories are in `{{corpus}}`. A future agent will start from this memory and solve tasks like the ones in those trajectories. Dream over them: extract durable cross-session lessons (what made attempts succeed or fail, and user preferences as they evolve over time) and write them into memory so that agent performs better next time.

You are the orchestrator. Do all of the work (reading trajectories, writing memory, consolidating it) inside Workflow subagents, and keep your own turns to designing and launching those Workflows and checking their results; load the `workflow-authoring` skill first. Run each Workflow with `wait: true`: the dream ends when your turn does, and that stops any Workflow still running. How you split and sequence the work is up to you.

The result:
- `$MEMORY_DIR/MEMORY.md` is the root index. Put declarative facts, decisions, and standing user preferences in memory files, and repeatable procedures in skills, following `maintaining-core-memory`, `maintaining-deferred-memory`, and `creating-skills`.
- Memory contains no trajectory IDs, model names, or run stories.
- Learn only from `{{corpus}}`. Do not search the filesystem for other trajectories, transcripts, memory, or task material.
- Before you finish, everything must be committed on the current branch of the git repository at `$MEMORY_DIR`, and `git status` must be clean. Anything left uncommitted, on another branch, or in another worktree is lost.
