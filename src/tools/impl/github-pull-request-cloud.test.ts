import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import Letta from "@letta-ai/letta-client";
import { __testOverrideGetClient } from "@/backend/api/client";
import {
  resolveBackendMode,
  setConfiguredBackendMode,
} from "@/backend/backend-mode";
import { telemetry } from "@/telemetry";
import {
  type CloudSnapshotResponse,
  createGitHubPullRequestSnapshotFetcher,
} from "./github-pull-request-cloud";
import type { GitHubPullRequestSnapshot } from "./github-pull-request-types";

const sha = "a".repeat(40);
const pullUrl = "https://github.com/letta-ai/letta-code/pull/42";
const ref = { owner: "letta-ai", repo: "letta-code", number: 42, url: pullUrl };
const key = { owner: ref.owner, repo: ref.repo, number: ref.number };
const comment = {
  id: "comment-1",
  author: "octocat",
  body: "Ready for review",
  url: `${pullUrl}#issuecomment-1`,
  updated_at: "2026-11-06T12:00:00Z",
};
const check = {
  key: "check:1",
  name: "test",
  phase: "success" as const,
  result: "SUCCESS",
  url: "https://github.com/letta-ai/letta-code/actions/runs/1",
};
const attempt = {
  key: "attempt:2",
  name: "test",
  phase: "failure" as const,
  result: "FAILURE",
};

function wireResponse(): CloudSnapshotResponse {
  return {
    snapshots: [
      {
        ...key,
        inaccessible: false,
        stale: false,
        snapshot: {
          ref,
          head_sha: sha,
          state: "OPEN",
          is_draft: false,
          merged: false,
          merged_by: null,
          mergeable: "MERGEABLE",
          merge_state_status: "CLEAN",
          review_decision: "APPROVED",
          readiness_confirmed: true,
          checks: [check],
          check_attempts: [attempt],
          comments: [comment],
          reviews: [
            {
              ...comment,
              id: "review-1",
              body: "Approved",
              url: `${pullUrl}#pullrequestreview-1`,
              state: "APPROVED",
              commit_sha: sha,
            },
          ],
          review_threads: [
            {
              id: "thread-1",
              is_resolved: true,
              comments: [
                {
                  ...comment,
                  id: "inline-1",
                  body: "Updated",
                  url: `${pullUrl}#discussion_r1`,
                  path: "src/index.ts",
                  line: 12,
                  outdated: false,
                  commit_sha: sha,
                },
              ],
            },
          ],
        },
      },
    ],
  };
}

const clientComment = {
  id: comment.id,
  author: comment.author,
  body: comment.body,
  url: comment.url,
  updatedAt: comment.updated_at,
};
const expected: GitHubPullRequestSnapshot = {
  ref,
  headSha: sha,
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  reviewDecision: "APPROVED",
  readinessConfirmed: false,
  checks: [check],
  checkAttempts: [attempt],
  comments: [clientComment],
  reviews: [
    {
      ...clientComment,
      id: "review-1",
      body: "Approved",
      url: `${pullUrl}#pullrequestreview-1`,
      state: "APPROVED",
      commitSha: sha,
    },
  ],
  reviewThreads: [
    {
      id: "thread-1",
      isResolved: true,
      comments: [
        {
          ...clientComment,
          id: "inline-1",
          body: "Updated",
          url: `${pullUrl}#discussion_r1`,
          path: "src/index.ts",
          line: 12,
          outdated: false,
          commitSha: sha,
        },
      ],
    },
  ],
};

const options = { cwd: process.cwd() };

function success() {
  return { status: 200 as const, body: wireResponse() };
}

let trackError: ReturnType<typeof spyOn<typeof telemetry, "trackError">>;
let previousBackendMode = resolveBackendMode();
beforeEach(() => {
  previousBackendMode = resolveBackendMode();
  trackError = spyOn(telemetry, "trackError").mockImplementation(() => {});
});
afterEach(() => {
  setConfiguredBackendMode(previousBackendMode);
  trackError.mockRestore();
  __testOverrideGetClient(null);
});

describe("Cloud snapshot fetcher", () => {
  for (const status of [404, 501] as const) {
    test(`${status} falls back once and caches unsupported for this watch only`, async () => {
      const request = mock(async () => ({ status }));
      const fetchGh = mock(async () => expected);
      const deps = { isCloud: () => true, request, fetchGh };
      const fetchSnapshot = createGitHubPullRequestSnapshotFetcher(deps);
      await fetchSnapshot(ref, options);
      await fetchSnapshot(ref, options);
      expect(request).toHaveBeenCalledTimes(1);
      expect(fetchGh).toHaveBeenCalledTimes(2);
      await createGitHubPullRequestSnapshotFetcher(deps)(ref, options);
      expect(request).toHaveBeenCalledTimes(2);
    });
  }

  test("stopping the watch aborts a quota wait without another request", async () => {
    const controller = new AbortController();
    const request = mock(async () => ({ status: 429 as const }));
    const pending = createGitHubPullRequestSnapshotFetcher({
      isCloud: () => true,
      request,
    })(ref, { ...options, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("inaccessible PR tells the agent to surface missing GitHub access", async () => {
    const inaccessible = success();
    Object.assign(inaccessible.body.snapshots[0] ?? {}, {
      inaccessible: true,
      snapshot: null,
    });
    await expect(
      createGitHubPullRequestSnapshotFetcher({
        isCloud: () => true,
        request: async () => inaccessible,
      })(ref, options),
    ).rejects.toThrow(
      `Cloud could not access ${ref.url}. Let the user know you can't monitor PRs directly until GitHub is connected.`,
    );
  });

  test("inaccessible, missing and server failures do not switch to gh", async () => {
    const fetchGh = mock(async () => expected);
    const inaccessible = success();
    Object.assign(inaccessible.body.snapshots[0] ?? {}, {
      inaccessible: true,
      snapshot: null,
    });
    expect(
      await createGitHubPullRequestSnapshotFetcher({
        isCloud: () => true,
        allowInaccessibleFallback: true,
        fetchGh,
        request: async () => inaccessible,
      })(ref, options),
    ).toBe(expected);
    fetchGh.mockClear();
    const missing = { status: 200 as const, body: { snapshots: [] } };
    for (const result of [inaccessible, missing]) {
      await expect(
        createGitHubPullRequestSnapshotFetcher({
          isCloud: () => true,
          fetchGh,
          request: async () => result,
        })(ref, options),
      ).rejects.toThrow();
    }
    for (const status of [403, 502]) {
      const client = new Letta({
        apiKey: "test-key",
        baseURL: "https://api.letta.com",
        fetch: async () => Response.json({ message: "nope" }, { status }),
      });
      __testOverrideGetClient(async () => client);
      await expect(
        createGitHubPullRequestSnapshotFetcher({
          isCloud: () => true,
          fetchGh,
        })(ref, options),
      ).rejects.toThrow();
    }
    expect(fetchGh).not.toHaveBeenCalled();
  });
});
