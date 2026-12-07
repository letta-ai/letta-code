Watch one open github.com PR until merge, close, TaskStop or timeout; local watches also stop at session end.

Cloud watches (task ids starting `cmon-`) run for up to 7 days and then stop silently; call WatchPR again if you still need to watch. Other watches in managed Cloud stop after {{MONITOR_MAX_TIMEOUT}} (the monitor cap) with a timeout notification. For longer waits, use Wake or cron (which does not keep the sandbox running between turns) and combine it with shorter watches. Outside managed Cloud, local watches have no duration limit.

Use WatchPR instead of writing a Monitor or shell polling loop when you need ongoing notifications about a PR: checks, comments, reviews, review threads, pushes, conflicts, merge state, merge, and close. Start at most one watch per PR.

Pass `list: "self"` to see the active PR watches in this conversation; add `url` to check one PR. Pass `list: "all"` with a PR `url` (required) to see which of this agent's conversations that this conversation is allowed to see are already watching that PR, before starting a duplicate watch. A cloud watch's start result also lists this conversation's active PR watches.

The initial result includes current blockers. Local watches also compare a saved snapshot up to seven days old. The first snapshot is never merge-ready: readiness requires a second consecutive read on the same head, so `awaiting a second same-head readiness read` is expected at startup. Later changes arrive as task notifications in this conversation. Cloud watches run remotely when enabled; others poll locally via the Cloud GitHub integration or `gh`. It keeps watching green PRs for feedback, conflicts and pushes. Green checks are not the same as a mergeable PR, so report the PR as ready, green, or mergeable only once the watcher reports it merge-ready.

Pass a URL ending at the PR number, such as `https://github.com/owner/repo/pull/123`. Remove `/files`, `/commits`, `/checks`, and other suffixes. The watcher is read-only and errors if the PR is already merged or closed.

Use `notify_on` to limit PR notifications (for example `["merged", "closed", "conflict"]` or `["checks_done"]`); watcher errors still report. Workflow run URLs (`https://github.com/owner/repo/actions/runs/123`) report status changes and completion with conclusion and failed jobs/steps, including runs without a PR. Reruns remain a separate action.

Write `note` as a note to your future self, not a script: why you are watching, what you planned, or which tracker or follow-up depends on the result. When an event arrives, the situation or people's wishes may have changed since you wrote it. Re-check current state before acting.

Pass `resume` with a local paused monitor id to restart it; a cloud id returns status only, without replaying a PR snapshot. Cloud watches continue between sessions.
