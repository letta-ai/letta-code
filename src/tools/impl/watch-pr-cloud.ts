import { actingUserRequestOptions } from "@/agent/acting-user";
import { ApiRequestError, apiRequest } from "@/backend/api/request";
import { isCloudServerUrl } from "@/backend/api/server-url";
import { resolveBackendMode } from "@/backend/backend-mode";
import { experimentManager } from "@/experiments/manager";
import { isManagedCloudRuntime } from "@/managed-cloud-runtime";
import { resolveNotificationScope } from "@/utils/task-notifications";
import {
  type CloudPullRequestSnapshot,
  toClientSnapshot,
} from "./github-pull-request-cloud";
import type { PullRequestEventKind } from "./github-pull-request-diff";
import { describeGitHubPullRequestSnapshot } from "./github-pull-request-state";
import { parseGitHubPullRequestUrl } from "./github-pull-request-watch";
import { isCloudMonitorId } from "./monitor-url-cloud";

interface Args {
  list?: "self" | "all";
  resume?: string;
  toolCallId?: string;
  url?: string;
  note?: string;
  notify_on?: PullRequestEventKind[];
  parentScope?: { agentId: string; conversationId: string };
}
interface Deps {
  enabled?: () => boolean;
  request?: typeof apiRequest;
}

interface CloudPullRequestWatch {
  id: string;
  expires_at?: string;
  conversation_id?: string;
  channel_name?: string;
  owner?: string;
  repo?: string;
  number?: number;
  source?: { type: string; owner?: string; repo?: string; number?: number };
}

function cloudWatchEnabled(deps: Deps): boolean {
  return deps.enabled
    ? deps.enabled()
    : experimentManager.isEnabled("cloud_watch_pr") &&
        isManagedCloudRuntime() &&
        resolveBackendMode() === "api" &&
        isCloudServerUrl();
}

function cloudWatchTarget(watch: CloudPullRequestWatch) {
  if (watch.source && watch.source.type !== "github_pull_request")
    return undefined;
  const owner = watch.source?.owner ?? watch.owner;
  const repo = watch.source?.repo ?? watch.repo;
  const number = watch.source?.number ?? watch.number;
  if (!owner || !repo || typeof number !== "number") return undefined;
  return { owner, repo, number };
}

function describeCloudWatches(
  watches: readonly CloudPullRequestWatch[],
  options: {
    conversationId: string;
    ref?: { owner: string; repo: string; number: number };
    showConversation?: boolean;
  },
): string[] {
  const lines: string[] = [];
  for (const watch of watches) {
    const target = cloudWatchTarget(watch);
    if (!target) continue;
    const { ref } = options;
    if (
      ref &&
      (target.owner.toLowerCase() !== ref.owner.toLowerCase() ||
        target.repo.toLowerCase() !== ref.repo.toLowerCase() ||
        target.number !== ref.number)
    )
      continue;
    const details = [
      `${target.owner}/${target.repo}#${target.number}`,
      watch.expires_at && `expires ${watch.expires_at}`,
    ];
    if (options.showConversation) {
      const here =
        !watch.conversation_id ||
        watch.conversation_id === options.conversationId;
      details.push(
        here ? "this conversation" : `conversation ${watch.conversation_id}`,
        watch.channel_name && `#${watch.channel_name.replace(/^#/, "")}`,
      );
    }
    lines.push(`- ${watch.id}: ${details.filter(Boolean).join(", ")}`);
  }
  return lines;
}

export async function listCloudPullRequestWatches(
  args: Args,
  deps: Deps = {},
): Promise<string | undefined> {
  if (!args.list || !cloudWatchEnabled(deps)) return undefined;
  const scope = resolveNotificationScope(args.parentScope);
  if (!scope || scope.conversationId === "default") return undefined;
  const ref = args.url ? parseGitHubPullRequestUrl(args.url) : undefined;
  const query = new URLSearchParams({
    type: "github_pull_request",
    scope: args.list,
    ...(ref && {
      owner: ref.owner,
      repo: ref.repo,
      number: String(ref.number),
    }),
  });
  const watches = await (deps.request ?? apiRequest)<CloudPullRequestWatch[]>(
    "GET",
    `/v1/conversations/${encodeURIComponent(scope.conversationId)}/cloud-monitors?${query}`,
    undefined,
    actingUserRequestOptions(scope.actingUserId),
  );
  const all = args.list === "all";
  const lines = describeCloudWatches(watches, {
    conversationId: scope.conversationId,
    ref,
    showConversation: all,
  });
  const where = all ? "visible from this conversation" : "in this conversation";
  return lines.length
    ? `Active WatchPRs ${where} (${lines.length}):\n${lines.join("\n")}`
    : `No active WatchPRs ${where}${ref ? ` for ${ref.owner}/${ref.repo}#${ref.number}` : ""}.`;
}

export async function startCloudPullRequestWatch(args: Args, deps: Deps = {}) {
  const resuming = Boolean(args.resume && isCloudMonitorId(args.resume));
  if (args.resume && !resuming) return undefined;
  if (!resuming && !cloudWatchEnabled(deps)) return undefined;
  if (!resuming && args.url?.includes("/actions/runs/")) return undefined;
  const scope = resolveNotificationScope(args.parentScope);
  if (!scope || scope.conversationId === "default") return undefined;
  const path = `/v1/conversations/${encodeURIComponent(scope.conversationId)}/cloud-monitors`;
  const request = deps.request ?? apiRequest;
  if (resuming) {
    const record = await request<{
      id: string;
      status: string;
      source: { type: string; owner: string; repo: string; number: number };
    }>(
      "GET",
      `${path}/${encodeURIComponent(args.resume ?? "")}`,
      undefined,
      actingUserRequestOptions(scope.actingUserId),
    );
    if (record.source.type !== "github_pull_request")
      throw new Error("Use Monitor for this cloud monitor.");
    const { owner, repo, number } = record.source;
    return {
      content: [
        {
          type: "text" as const,
          text: `WatchPR ${record.id} is ${record.status}. Cloud watches continue between sessions; start a new watch after it stops.`,
        },
      ],
      taskId: record.id,
      url: `https://github.com/${owner}/${repo}/pull/${number}`,
      headSha: "",
      persistent: false,
    };
  }
  if (typeof args.url !== "string") throw new Error("WatchPR url is required");
  const ref = parseGitHubPullRequestUrl(args.url);
  const note = args.note?.trim();
  let created: {
    id: string;
    expires_at?: string;
    initial_snapshot?: CloudPullRequestSnapshot;
    evicted?: { monitor_id: string; target: string }[];
    active_watches?: CloudPullRequestWatch[];
  };
  try {
    created = await request<typeof created>(
      "POST",
      path,
      {
        description: `PR ${ref.owner}/${ref.repo}#${ref.number} checks, reviews, and mergeability`,
        source: {
          type: "github_pull_request",
          owner: ref.owner,
          repo: ref.repo,
          number: ref.number,
          ...(args.notify_on && { notify_on: args.notify_on }),
        },
        ...(note && { note }),
        ...(args.toolCallId && { tool_call_id: args.toolCallId }),
      },
      actingUserRequestOptions(scope.actingUserId),
    );
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 400) {
      let body: { errorCode?: string } = {};
      try {
        body = JSON.parse(error.responseText);
      } catch {}
      if (
        body.errorCode === "REPOSITORY_INACCESSIBLE" ||
        body.errorCode === "CLOUD_WATCH_PR_DISABLED"
      )
        return undefined;
    }
    throw error;
  }
  const initial = created.initial_snapshot
    ? toClientSnapshot(ref, created.initial_snapshot)
    : undefined;
  const currentState = initial
    ? `Current state:\n${describeGitHubPullRequestSnapshot(initial)}`
    : "The current PR state will arrive with the first event.";
  const evictionNotice =
    created.evicted
      ?.map(
        ({ monitor_id, target }) =>
          `\nEvicted quiet monitor ${monitor_id} (${target}) to make room for this watch. At the watch limit, re-arming it may evict another monitor.`,
      )
      .join("") ?? "";
  const active = created.active_watches
    ? describeCloudWatches(created.active_watches, {
        conversationId: scope.conversationId,
      })
    : [];
  const activeText = active.length
    ? `\n\nActive WatchPRs in this conversation (${active.length}):\n${active.join("\n")}`
    : "";
  const expiry = created.expires_at
    ? `when it expires at ${created.expires_at}`
    : "when it expires";
  return {
    content: [
      {
        type: "text" as const,
        text: `WatchPR started (task ${created.id}). You will be notified on PR events. It stops when the PR merges/closes, on TaskStop, or ${expiry}. Keep working — do not poll or sleep.\n\n${currentState}${evictionNotice}${activeText}`,
      },
    ],
    taskId: created.id,
    url: ref.url,
    headSha: initial?.headSha ?? "",
    persistent: false,
  };
}
