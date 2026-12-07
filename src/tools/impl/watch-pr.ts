import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { updateMonitorState } from "@/backend/api/monitors";
import { experimentManager } from "@/experiments/manager";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import {
  getCurrentWorkingDirectory,
  getRuntimeActingUserAttribution,
  getRuntimeContext,
} from "@/runtime-context";
import WatchPRSchema from "@/tools/schemas/WatchPR.json";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { reminderAgeLines } from "@/utils/reminder-age";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { resolveNotificationScope } from "@/utils/task-notifications";
import {
  createGitHubPullRequestSnapshotFetcher,
  GitHubPullRequestSnapshotPending,
} from "./github-pull-request-cloud";
import {
  diffGitHubPullRequestSnapshots,
  type PullRequestEventKind,
} from "./github-pull-request-diff";
import {
  describeGitHubPullRequestSnapshot,
  githubPullRequestAgeSummary,
  hasGitHubPullRequestReadyConditions,
} from "./github-pull-request-state";
import type {
  GitHubPullRequestRef,
  GitHubPullRequestSnapshot,
} from "./github-pull-request-types";
import { parseGitHubPullRequestUrl } from "./github-pull-request-watch";
import {
  createGitHubWorkflowRunFetcher,
  describeWorkflowRun,
  parseGitHubWorkflowRunUrl,
} from "./github-workflow-run";
import {
  installMonitorProcessExitCleanup,
  MonitorOutputWriter,
  markMonitorFinished,
  queueMonitorEvent,
} from "./monitor";
import {
  createMonitorEventStream,
  truncateMonitorBatch,
  truncateMonitorLine,
} from "./monitor-event-stream";
import { readResumableMonitor } from "./monitor-resume";
import { withMonitorState } from "./monitor-state";
import {
  getMonitorMaxTimeoutMs,
  getMonitorTimeoutEvent,
} from "./monitor-timeout";
import {
  assertBackgroundProcessCapacity,
  type BackgroundProcess,
  backgroundProcesses,
  backgroundScopeKey,
  createBackgroundOutputFile,
  notifyBackgroundProcessStateChanged,
  unrefTimer,
} from "./process_manager";
import {
  listCloudPullRequestWatches,
  startCloudPullRequestWatch,
} from "./watch-pr-cloud";

const WATCH_POLL_MS = 30_000;
const WATCH_MAX_POLL_MS = 5 * 60_000;
const WATCH_FRESH_SNAPSHOT_NOTIFY_AFTER_MS = 30 * 60_000;

interface WatchPullRequestArgs {
  toolCallId?: string;
  list?: "self" | "all";
  resume?: string;
  url?: string;
  note?: string;
  notify_on?: PullRequestEventKind[];
  parentScope?: { agentId: string; conversationId: string };
  signal?: AbortSignal;
}

interface WatchPullRequestResult {
  content: Array<{ type: "text"; text: string }>;
  taskId: string;
  url: string;
  headSha: string;
  persistent: boolean;
}

interface WatchPullRequestDeps {
  fetchSnapshot?: (
    ref: GitHubPullRequestRef,
    options: { cwd: string; signal?: AbortSignal },
  ) => Promise<GitHubPullRequestSnapshot>;
  now?: () => number;
  wait?: (signal: AbortSignal, milliseconds: number) => Promise<void>;
  createOutputWriter?: (path: string) => { append(text: string): boolean };
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecretsFromString(message, {})
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function pollDelayMs(failedPolls: number): number {
  return Math.min(WATCH_POLL_MS * 2 ** failedPolls, WATCH_MAX_POLL_MS);
}

async function defaultWait(
  signal: AbortSignal,
  milliseconds: number,
): Promise<void> {
  await delay(milliseconds, undefined, { signal });
}

function saveSnapshot(
  path: string | undefined,
  snapshot: GitHubPullRequestSnapshot,
): void {
  if (!path) return;
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    if (snapshot.state !== "OPEN") {
      rmSync(path, { force: true });
      return;
    }
    mkdirSync(dirname(path), { recursive: true });
    const compact = {
      ...snapshot,
      ref: undefined,
      readinessConfirmed: false,
      checks: snapshot.checks.map(({ key, phase }) => ({ key, phase })),
      checkAttempts: snapshot.checkAttempts.map(({ key }) => ({ key })),
      comments: snapshot.comments.map(({ id, updatedAt }) => ({
        id,
        updatedAt,
      })),
      reviews: snapshot.reviews.map(({ id, updatedAt, state }) => ({
        id,
        updatedAt,
        state,
      })),
      reviewThreads: snapshot.reviewThreads.map(
        ({ id, isResolved, comments }) => ({
          id,
          isResolved,
          comments: comments.map(({ id, updatedAt, outdated }) => ({
            id,
            updatedAt,
            outdated,
          })),
        }),
      ),
    };
    writeFileSync(
      temporary,
      JSON.stringify({ savedAt: Date.now(), snapshot: compact }),
      { mode: 0o600 },
    );
    renameSync(temporary, path);
  } catch {
  } finally {
    try {
      rmSync(temporary, { force: true });
    } catch {}
  }
}

function resumedChanges(
  path: string | undefined,
  initial: GitHubPullRequestSnapshot,
  notifyOn?: readonly PullRequestEventKind[],
): string {
  if (!path) return "";
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const age = Date.now() - saved.savedAt;
    if (!Number.isFinite(age) || age < 0 || age > 7 * 24 * 3_600_000) return "";
    const changes = diffGitHubPullRequestSnapshots(
      saved.snapshot,
      initial,
      notifyOn,
    ).events;
    if (!changes.length) return "";
    const text = truncateMonitorBatch(
      changes.map(truncateMonitorLine).join("\n"),
    );
    return `\n\nChanges since the previous watch ended:\n${text}`;
  } catch {
    return "";
  }
}

function watchParentScope(parentScope: WatchPullRequestArgs["parentScope"]) {
  const runtimeContext = getRuntimeContext();
  return (
    parentScope ??
    (runtimeContext?.agentId
      ? {
          agentId: runtimeContext.agentId,
          conversationId: runtimeContext.conversationId ?? "default",
        }
      : undefined)
  );
}

function localPullRequestWatchLines(
  parentScope: WatchPullRequestArgs["parentScope"],
  url: string | undefined,
): string[] {
  const scope = resolveNotificationScope(watchParentScope(parentScope));
  const scopeKey = scope
    ? backgroundScopeKey(scope.agentId, scope.conversationId)
    : undefined;
  const lines: string[] = [];
  for (const [taskId, process] of backgroundProcesses) {
    const processKey = process.runtimeScope
      ? backgroundScopeKey(
          process.runtimeScope.agentId,
          process.runtimeScope.conversationId,
        )
      : undefined;
    if (
      process.kind !== "monitor" ||
      process.monitorSource !== "github_pull_request" ||
      process.status !== "running" ||
      processKey !== scopeKey ||
      (url && process.command !== url)
    )
      continue;
    const since = process.startTime
      ? `, since ${process.startTime.toISOString()}`
      : "";
    lines.push(`- ${taskId}: ${process.command}${since}`);
  }
  return lines;
}

async function listPullRequestWatches(
  args: WatchPullRequestArgs,
): Promise<WatchPullRequestResult> {
  if (args.list !== "self" && args.list !== "all")
    throw new Error('WatchPR list must be "self" or "all".');
  if (args.list === "all" && !args.url)
    throw new Error(
      'WatchPR list "all" requires url: pass the PR to see which conversations are watching it.',
    );
  if (args.resume || args.note !== undefined || args.notify_on)
    throw new Error(
      "WatchPR list cannot be combined with resume, note, or notify_on.",
    );
  const url = args.url ? parseGitHubPullRequestUrl(args.url).url : undefined;
  const cloud = await listCloudPullRequestWatches(args);
  const local = localPullRequestWatchLines(args.parentScope, url);
  const localText = local.length
    ? `Local WatchPRs in this session (${local.length}):\n${local.join("\n")}`
    : "No local WatchPRs in this session.";
  const text =
    cloud === undefined
      ? `${args.list === "all" ? "Listing other conversations needs cloud watches; showing this session only.\n\n" : ""}${localText}`
      : `${cloud}${local.length ? `\n\n${localText}` : ""}`;
  return {
    content: [{ type: "text", text }],
    taskId: "",
    url: url ?? "",
    headSha: "",
    persistent: false,
  };
}

export async function watch_pr(
  args: WatchPullRequestArgs,
  deps: WatchPullRequestDeps = {},
): Promise<WatchPullRequestResult> {
  if (args.list !== undefined) return listPullRequestWatches(args);
  const maxNoteLength = WatchPRSchema.properties.note.maxLength;
  if (
    args.note !== undefined &&
    (typeof args.note !== "string" || [...args.note].length > maxNoteLength)
  ) {
    throw new Error(
      `WatchPR note must be a string of at most ${maxNoteLength} characters.`,
    );
  }
  const cloud = await startCloudPullRequestWatch(args);
  if (cloud) return cloud;
  const resumeRecord = args.resume
    ? await readResumableMonitor(args.resume, args.parentScope)
    : undefined;
  if (resumeRecord) {
    if (resumeRecord.kind !== "github_pull_request")
      throw new Error("Use Monitor to resume this monitor.");
    args = {
      ...resumeRecord.args,
      resume: resumeRecord.monitor_id,
      parentScope: args.parentScope,
      signal: args.signal,
    };
  }
  const noteWrittenAt = resumeRecord?.started_at
    ? Date.parse(resumeRecord.started_at)
    : Date.now();
  const note = typeof args.note === "string" ? args.note.trim() : "";
  args.signal?.throwIfAborted();
  if (typeof args.url !== "string") {
    throw new Error("WatchPR url is required");
  }
  const isRun = args.url.includes("/actions/runs/");
  const ref = isRun
    ? parseGitHubWorkflowRunUrl(args.url)
    : parseGitHubPullRequestUrl(args.url);
  const describe = isRun
    ? describeWorkflowRun
    : describeGitHubPullRequestSnapshot;
  const cwd = getCurrentWorkingDirectory();
  const fetchSnapshot =
    deps.fetchSnapshot ??
    (isRun
      ? createGitHubWorkflowRunFetcher()
      : createGitHubPullRequestSnapshotFetcher({
          allowInaccessibleFallback:
            !isManagedCloudRuntime() ||
            experimentManager.isEnabled("cloud_watch_pr"),
        }));
  const parentScope = watchParentScope(args.parentScope);
  const scope = resolveNotificationScope(parentScope);
  let snapshotPath: string | undefined;
  try {
    snapshotPath =
      scope && !isRun
        ? join(
            resolveGlobalConfigDir(),
            "cache",
            "watch-pr",
            `${createHash("sha256")
              .update(
                JSON.stringify([
                  scope.agentId,
                  scope.conversationId,
                  ref.owner.toLowerCase(),
                  ref.repo.toLowerCase(),
                  ref.number,
                ]),
              )
              .digest("hex")}.json`,
          )
        : undefined;
  } catch {}
  const initial = await fetchSnapshot(ref, { cwd, signal: args.signal });
  args.signal?.throwIfAborted();
  const changesSincePreviousWatch = resumedChanges(
    snapshotPath,
    initial,
    args.notify_on,
  );
  if ((isRun || resumeRecord) && initial.state !== "OPEN") {
    if (resumeRecord)
      await updateMonitorState(resumeRecord.monitor_id, {
        status: "completed",
        exit_code: 0,
        output_file: resumeRecord.output_file,
      });
    return {
      content: [{ type: "text", text: describe(initial) }],
      taskId: resumeRecord?.monitor_id ?? "",
      url: ref.url,
      headSha: initial.headSha,
      persistent: false,
    };
  }
  if (initial.state !== "OPEN") {
    saveSnapshot(snapshotPath, initial);
    throw new Error(
      `WatchPR did not start because ${ref.url} is already ${initial.state.toLowerCase()}.`,
    );
  }

  assertBackgroundProcessCapacity(parentScope);
  installMonitorProcessExitCleanup();
  const description = isRun
    ? `Workflow run ${ref.owner}/${ref.repo}#${ref.number}`
    : `PR ${ref.owner}/${ref.repo}#${ref.number} checks, reviews, and mergeability`;
  const persistent = !resumeRecord?.expires_at && !isManagedCloudRuntime();
  return withMonitorState<WatchPullRequestResult>(
    {
      description,
      persistent,
      resumeRecord,
      timeoutMs: persistent ? 0 : getMonitorMaxTimeoutMs(),
      args: {
        url: args.url,
        ...(note && { note }),
        ...(args.notify_on ? { notify_on: args.notify_on } : {}),
      },
      command: ref.url,
      kind: "github_pull_request",
      parentScope,
      signal: args.signal,
    },
    (taskId) => {
      const outputFile = createBackgroundOutputFile(taskId);
      const output =
        deps.createOutputWriter?.(outputFile) ??
        new MonitorOutputWriter(outputFile);
      if (
        !output.append(
          `[initial snapshot]\n${describe(initial)}${changesSincePreviousWatch}\n`,
        )
      ) {
        rmSync(outputFile, { force: true });
        throw new Error(
          `WatchPR could not write its output file: ${outputFile}`,
        );
      }
      saveSnapshot(snapshotPath, initial);
      const actingUserId = getRuntimeActingUserAttribution();
      const controller = new AbortController();
      const secrets: Readonly<Record<string, string>> = {};
      let processState: BackgroundProcess;
      const maxTimeoutMs = resumeRecord?.expires_at
        ? Math.max(1, Date.parse(resumeRecord.expires_at) - Date.now())
        : getMonitorMaxTimeoutMs();
      let timeout: ReturnType<typeof setTimeout> | undefined;

      const notify = (event: string) => {
        queueMonitorEvent({
          taskId,
          event: note
            ? `${event}\n\n${[...reminderAgeLines("Note", noteWrittenAt, Date.now()), `Note: ${note}`].join("\n")}`
            : event,
          scope,
          actingUserId,
          secrets,
        });
      };
      const events = createMonitorEventStream({
        emit: notify,
        stopSource() {
          if (!processState || processState.status !== "running") return;
          processState.completionNotificationSuppressed = true;
          output.append("\n[stopped: output rate too high]\n");
          markMonitorFinished(taskId, processState, "failed", null);
          controller.abort();
        },
      });

      const emit = (lines: readonly string[]): void => {
        if (lines.length === 0 || processState.status !== "running") return;
        const text = scrubSecretsFromString(`${lines.join("\n")}\n`, {});
        if (!output.append(text)) {
          processState.completionNotificationSuppressed = true;
          markMonitorFinished(taskId, processState, "failed", null);
          controller.abort();
          return;
        }
        events.onData(text);
      };

      processState = {
        process: {
          kill() {
            clearTimeout(timeout);
            events.cancel();
            controller.abort();
          },
        },
        command: ref.url,
        status: "running",
        exitCode: null,
        startTime: new Date(),
        outputFile,
        runtimeScope: scope,
        actingUserId,
        kind: "monitor",
        description,
        monitorSource: "github_pull_request",
        persistent,
        secrets,
      };
      backgroundProcesses.set(taskId, processState);
      notifyBackgroundProcessStateChanged(scope);

      let previous = initial;
      if (!persistent) {
        timeout = setTimeout(() => {
          if (processState.status !== "running") return;
          events.finish();
          if (processState.status !== "running") return;
          const timeoutEvent = getMonitorTimeoutEvent(maxTimeoutMs, "WatchPR");
          const age = isRun ? undefined : githubPullRequestAgeSummary(previous);
          const event = age
            ? `${timeoutEvent} Last known PR state: ${ref.owner}/${ref.repo}#${ref.number} is ${age}.`
            : timeoutEvent;
          output.append(`\n${event}\n`);
          notify(event);
          processState.completionNotificationSuppressed = true;
          markMonitorFinished(taskId, processState, "expired", null);
          processState.process.kill();
        }, maxTimeoutMs);
        unrefTimer(timeout);
      }

      const wait = deps.wait ?? defaultWait;
      const now = deps.now ?? Date.now;
      void (async () => {
        let lastFreshSnapshotAt = now();
        let freshnessNoticeSent = false;
        let nextPollMs = WATCH_POLL_MS;
        let failedPolls = 0;
        while (processState.status === "running") {
          try {
            await wait(controller.signal, nextPollMs);
            if (processState.status !== "running") return;
            const current = await fetchSnapshot(ref, {
              cwd,
              signal: controller.signal,
            });
            if (processState.status !== "running") return;
            lastFreshSnapshotAt = now();
            if (freshnessNoticeSent) {
              emit(["WatchPR is receiving PR updates again."]);
              freshnessNoticeSent = false;
            }
            nextPollMs = WATCH_POLL_MS;
            failedPolls = 0;
            const sameHead = current.headSha === previous.headSha;
            const stableCurrent = { ...current, readinessConfirmed: false };
            stableCurrent.readinessConfirmed = Boolean(
              sameHead &&
                hasGitHubPullRequestReadyConditions(previous) &&
                hasGitHubPullRequestReadyConditions(stableCurrent),
            );
            saveSnapshot(snapshotPath, stableCurrent);
            const diff = isRun
              ? {
                  events:
                    previous.workflowRun?.status !==
                      current.workflowRun?.status ||
                    previous.workflowRun?.conclusion !==
                      current.workflowRun?.conclusion
                      ? [describe(current)]
                      : [],
                  terminal: current.state !== "OPEN",
                }
              : diffGitHubPullRequestSnapshots(
                  previous,
                  stableCurrent,
                  args.notify_on,
                );
            emit(diff.events);
            previous = stableCurrent;
            if (diff.terminal) {
              events.finish();
              if (processState.status === "running") {
                markMonitorFinished(taskId, processState, "completed", 0);
              }
              return;
            }
          } catch (error) {
            if (
              controller.signal.aborted ||
              processState.status !== "running"
            ) {
              return;
            }
            if (
              !freshnessNoticeSent &&
              now() - lastFreshSnapshotAt >=
                WATCH_FRESH_SNAPSHOT_NOTIFY_AFTER_MS
            ) {
              emit([
                "WatchPR hasn't received fresh PR data for 30 minutes; still watching.",
              ]);
              freshnessNoticeSent = true;
            }
            if (error instanceof GitHubPullRequestSnapshotPending) {
              nextPollMs = WATCH_POLL_MS;
              if (
                !output.append("[poll pending] Waiting for fresh PR data\n")
              ) {
                processState.completionNotificationSuppressed = true;
                markMonitorFinished(taskId, processState, "failed", null);
                controller.abort();
                return;
              }
              continue;
            }
            failedPolls += 1;
            nextPollMs = pollDelayMs(failedPolls);
            const message = errorText(error);
            if (!output.append(`[poll error ${failedPolls}] ${message}\n`)) {
              processState.completionNotificationSuppressed = true;
              markMonitorFinished(taskId, processState, "failed", null);
              controller.abort();
              return;
            }
          }
        }
      })()
        .catch((error: unknown) => {
          if (processState.status !== "running") return;
          emit([
            `WatchPR stopped after an unexpected error: ${errorText(error)}`,
          ]);
          events.finish();
          if (processState.status === "running") {
            markMonitorFinished(taskId, processState, "failed", null);
          }
        })
        .finally(() => clearTimeout(timeout));

      return {
        content: [
          {
            type: "text",
            text: isRun
              ? `WatchPR started (task ${taskId}). It reports workflow run status changes and completion with conclusion and failed jobs/steps.\n\n${describe(initial)}\n\nOutput file: ${outputFile}`
              : `WatchPR started (task ${taskId}). ${args.notify_on ? `It will report ${args.notify_on.join(", ")} and watcher errors.` : "It will keep watching after CI finishes and report new failures, reviews, comments, conflicts, head changes, merge-state changes, and watcher errors."} It stops when the PR merges/closes, on TaskStop, or when this session ends.${persistent ? "" : ` A hard ${maxTimeoutMs / 3_600_000}-hour limit applies in this Cloud sandbox; call WatchPR again to re-arm it, or use Wake or cron for much longer waits.`}\n\nCurrent state:\n${describe(initial)}${changesSincePreviousWatch}\n\nOutput file: ${outputFile}`,
          },
        ],
        taskId,
        url: ref.url,
        headSha: initial.headSha,
        persistent,
      };
    },
  );
}
