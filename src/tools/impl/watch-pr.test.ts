import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import Letta from "@letta-ai/letta-client";
import * as clientApi from "@/backend/api/client";
import type { apiRequest } from "@/backend/api/request";
import * as serverUrl from "@/backend/api/server-url";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { experimentManager } from "@/experiments/manager";
import {
  clearPendingMessages,
  setMessageQueueAdder,
} from "@/utils/message-queue-bridge";
import type { GitHubPullRequestSnapshot } from "./github-pull-request-types";
import * as github from "./github-pull-request-watch";
import { backgroundProcesses } from "./process_manager";
import { task_stop } from "./task-stop";
import { watch_pr } from "./watch-pr";
import { startCloudPullRequestWatch } from "./watch-pr-cloud";

const url = "https://github.com/letta-ai/letta-code/pull/42";
let previousManagedCloud: string | undefined;
let previousBackendMode = resolveBackendMode();
let previousMonitorMaxTimeout: string | undefined;
beforeEach(() => {
  previousBackendMode = resolveBackendMode();
  setConfiguredBackendMode("local");
  previousMonitorMaxTimeout = process.env.LETTA_MONITOR_MAX_TIMEOUT_SECONDS;
  delete process.env.LETTA_MONITOR_MAX_TIMEOUT_SECONDS;
  previousManagedCloud = process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
});

function snapshot(
  overrides: Partial<GitHubPullRequestSnapshot> = {},
): GitHubPullRequestSnapshot {
  return {
    ref: { owner: "letta-ai", repo: "letta-code", number: 42, url },
    headSha: "a".repeat(40),
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    readinessConfirmed: true,
    checks: [],
    checkAttempts: [],
    comments: [],
    reviews: [],
    reviewThreads: [],
    ...overrides,
  };
}

afterEach(() => {
  setConfiguredBackendMode(previousBackendMode);
  if (previousMonitorMaxTimeout === undefined)
    delete process.env.LETTA_MONITOR_MAX_TIMEOUT_SECONDS;
  else
    process.env.LETTA_MONITOR_MAX_TIMEOUT_SECONDS = previousMonitorMaxTimeout;
  if (previousManagedCloud === undefined)
    delete process.env.LETTA_MANAGED_CLOUD_RUNTIME;
  else process.env.LETTA_MANAGED_CLOUD_RUNTIME = previousManagedCloud;
  setMessageQueueAdder(null);
  clearPendingMessages();
  for (const process of backgroundProcesses.values()) {
    try {
      process.process.kill("SIGTERM");
    } catch {}
    if (process.outputFile && existsSync(process.outputFile)) {
      rmSync(process.outputFile, { force: true });
    }
  }
  backgroundProcesses.clear();
});

describe("WatchPR background lifecycle", () => {
  test.each([true, false])(
    "Cloud deadline aborts an in-flight poll and sends one scoped notification (metadata: %s)",
    async (withMetadata) => {
      process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
      process.env.LETTA_MONITOR_MAX_TIMEOUT_SECONDS = "86400";
      const realSetTimeout = globalThis.setTimeout;
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(
        Object.assign(
          (...[callback, ms, ...args]: Parameters<typeof setTimeout>) =>
            realSetTimeout(callback, ms === 86_400_000 ? 50 : ms, ...args),
          { __promisify__: realSetTimeout.__promisify__ },
        ),
      );
      const queued: Array<{
        text: string;
        agentId?: string;
        conversationId?: string;
      }> = [];
      setMessageQueueAdder((message) => queued.push(message));
      let calls = 0;
      let pollSignal: AbortSignal | undefined;
      try {
        const result = await watch_pr(
          {
            url,
            parentScope: {
              agentId: "agent-cloud",
              conversationId: "conv-cloud",
            },
          },
          {
            wait: async () => {},
            fetchSnapshot: async (_ref, { signal }) => {
              if (++calls === 1) {
                return snapshot(
                  withMetadata
                    ? {
                        createdAt: new Date(
                          Date.now() - 5 * 86_400_000,
                        ).toISOString(),
                        submittedReviewCount: 0,
                      }
                    : {},
                );
              }
              pollSignal = signal;
              return new Promise((_resolve, reject) =>
                signal?.addEventListener(
                  "abort",
                  () => reject(new Error("aborted")),
                  { once: true },
                ),
              );
            },
          },
        );
        expect(result.persistent).toBe(false);
        expect(result.content[0]?.text).toContain("24-hour");
        await Bun.sleep(150);
        expect(pollSignal?.aborted).toBe(true);
        expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
        expect(calls).toBe(2);
        expect(queued).toHaveLength(1);
        expect(queued[0]).toMatchObject({
          agentId: "agent-cloud",
          conversationId: "conv-cloud",
        });
        expect(queued[0]?.text).toContain("24-hour Cloud sandbox limit");
        expect(queued[0]?.text).toContain("re-arm it by calling WatchPR again");
        expect(queued[0]?.text).not.toContain("Wake or cron");
        if (withMetadata) {
          expect(queued[0]?.text).toContain(
            "Last known PR state: letta-ai/letta-code#42 is open 5d, 0 submitted reviews.",
          );
        } else {
          expect(queued[0]?.text).not.toContain("Last known PR state");
        }
      } finally {
        timers.mockRestore();
      }
    },
  );

  test("requires a second same-head read before announcing readiness", async () => {
    const queued: string[] = [];
    setMessageQueueAdder((message) => queued.push(message.text));
    const snapshots = [
      snapshot({ readinessConfirmed: false }),
      snapshot({ readinessConfirmed: false }),
      snapshot({ state: "MERGED", readinessConfirmed: false }),
    ];

    await watch_pr(
      { url },
      {
        fetchSnapshot: async () => snapshots.shift() ?? snapshot(),
        wait: async () => {},
      },
    );
    await Bun.sleep(250);

    expect(queued.join("\n")).toContain(
      "PR is merge-ready on head aaaaaaaaaaaa after a fresh read",
    );
  });

  test("does not carry old mergeability onto a new head", async () => {
    const queued: string[] = [];
    setMessageQueueAdder((message) => queued.push(message.text));
    const snapshots = [
      snapshot(),
      snapshot({
        headSha: "b".repeat(40),
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
        readinessConfirmed: false,
      }),
      snapshot({
        headSha: "b".repeat(40),
        state: "MERGED",
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
        readinessConfirmed: false,
      }),
    ];

    await watch_pr(
      { url },
      {
        fetchSnapshot: async () => snapshots.shift() ?? snapshot(),
        wait: async () => {},
      },
    );
    await Bun.sleep(250);

    expect(queued.join("\n")).toContain("mergeability still unknown");
    expect(queued.join("\n")).toContain("PR is no longer merge-ready");
  });

  test("TaskStop aborts the watch without a completion notification", async () => {
    let waitStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      waitStarted = resolve;
    });
    const result = await watch_pr(
      { url },
      {
        fetchSnapshot: async () => snapshot(),
        wait: async (signal) => {
          waitStarted?.();
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        },
      },
    );
    await started;

    await expect(task_stop({ task_id: result.taskId })).resolves.toEqual({
      killed: true,
    });
    expect(backgroundProcesses.get(result.taskId)?.status).toBe("failed");
    await expect(task_stop({ task_id: result.taskId })).resolves.toEqual({
      killed: false,
    });
  });
});

test("workflow completion stops the background task and records failed jobs and steps", async () => {
  const { workflowRunSnapshot, parseGitHubWorkflowRunUrl } = await import(
    "./github-workflow-run"
  );
  const ref = parseGitHubWorkflowRunUrl(
    "https://github.com/owner/repo/actions/runs/42",
  );
  let reads = 0;
  const result = await watch_pr(
    { url: ref.url },
    {
      fetchSnapshot: async () =>
        workflowRunSnapshot(ref, {
          headSha: "abc",
          status: ++reads === 1 ? "in_progress" : "completed",
          conclusion: reads === 1 ? null : "failure",
          jobs: [
            {
              name: "build",
              conclusion: "failure",
              steps: [{ name: "compile", conclusion: "failure" }],
            },
          ],
        }),
      wait: async () => {},
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  const task = backgroundProcesses.get(result.taskId);
  expect(task?.status).toBe("completed");
  expect(reads).toBe(2);
  expect(readFileSync(task?.outputFile ?? "", "utf8")).toContain(
    "Failed jobs/steps: build (compile)",
  );
});

test("WatchPR uses local gh for an inaccessible Cloud PR only on the non-managed runtime with cloud_watch_pr disabled", async () => {
  setConfiguredBackendMode("api");
  const client = spyOn(clientApi, "getClient").mockResolvedValue(
    new Letta({
      apiKey: "test-key",
      fetch: async () =>
        Response.json({
          snapshots: [
            { ...snapshot().ref, inaccessible: true, snapshot: null },
          ],
        }),
    }),
  );
  const cloudUrl = spyOn(serverUrl, "isCloudServerUrl").mockReturnValue(true);
  const flag = spyOn(experimentManager, "isEnabled").mockReturnValue(false);
  const gh = spyOn(github, "fetchGitHubPullRequestSnapshot").mockResolvedValue(
    snapshot({ state: "CLOSED" }),
  );
  try {
    await expect(watch_pr({ url })).rejects.toThrow("is already closed");

    process.env.LETTA_MANAGED_CLOUD_RUNTIME = "1";
    await expect(watch_pr({ url })).rejects.toThrow("Cloud could not access");
    expect(gh).toHaveBeenCalledTimes(1);
  } finally {
    gh.mockRestore();
    flag.mockRestore();
    cloudUrl.mockRestore();
    client.mockRestore();
  }
});

test("cloud WatchPR reports evicted monitors inline", async () => {
  const request: typeof apiRequest = async <T>() =>
    ({
      id: "cloud-monitor",
      evicted: [
        {
          monitor_id: "old-monitor",
          target: "https://github.com/letta-ai/letta-code/pull/41",
        },
      ],
    }) as T;
  const result = await startCloudPullRequestWatch(
    {
      url,
      parentScope: { agentId: "agent-test", conversationId: "conv-test" },
    },
    { enabled: () => true, request },
  );
  const text = result?.content[0]?.text;
  expect(text).toContain(
    "Evicted quiet monitor old-monitor (https://github.com/letta-ai/letta-code/pull/41)",
  );
  expect(text).toContain("re-arming it may evict another monitor");
});
