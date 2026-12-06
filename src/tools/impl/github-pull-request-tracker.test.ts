import { describe, expect, test } from "bun:test";
import type { ConversationUpdateBody } from "@/backend";
import {
  type ConversationTagBackend,
  copyGitHubPullRequestTags,
  createGitHubPullRequestOutputTracker,
  isGitHubPullRequestCreateCommand,
} from "./github-pull-request-tracker";

class FakeConversationTagBackend implements ConversationTagBackend {
  tags: string[];
  updates: string[][] = [];
  updateError?: Error;

  constructor(tags: string[] = []) {
    this.tags = tags;
  }

  async retrieveConversation(_conversationId: string): Promise<unknown> {
    return { id: _conversationId, tags: [...this.tags] };
  }

  async updateConversation(
    _conversationId: string,
    body: ConversationUpdateBody,
  ): Promise<unknown> {
    if (this.updateError) {
      throw this.updateError;
    }
    const tags = Reflect.get(body, "tags");
    this.tags = Array.isArray(tags)
      ? tags.filter((tag): tag is string => typeof tag === "string")
      : [];
    this.updates.push([...this.tags]);
    return { id: _conversationId, tags: [...this.tags] };
  }
}

class MultiConversationTagBackend implements ConversationTagBackend {
  readonly tagsByConversation = new Map<string, string[]>();

  constructor(conversations: Record<string, string[]>) {
    for (const [conversationId, tags] of Object.entries(conversations)) {
      this.tagsByConversation.set(conversationId, [...tags]);
    }
  }

  async retrieveConversation(conversationId: string): Promise<unknown> {
    return {
      id: conversationId,
      tags: [...(this.tagsByConversation.get(conversationId) ?? [])],
    };
  }

  async updateConversation(
    conversationId: string,
    body: ConversationUpdateBody,
  ): Promise<unknown> {
    const tags = Reflect.get(body, "tags");
    const nextTags = Array.isArray(tags)
      ? tags.filter((tag): tag is string => typeof tag === "string")
      : [];
    this.tagsByConversation.set(conversationId, nextTags);
    return { id: conversationId, tags: [...nextTags] };
  }
}

describe("GitHub pull request command detection", () => {
  test("ignores gh commands written inside a heredoc body", () => {
    const command = [
      "cat > /tmp/example.md <<'EOF'",
      "gh pr create --fill",
      "EOF",
    ].join("\n");

    expect(isGitHubPullRequestCreateCommand(command)).toBe(false);
  });
});

describe("GitHub pull request output tracking", () => {
  test("preserves existing tags and handles a URL split across chunks", async () => {
    const backend = new FakeConversationTagBackend([
      "channel:slack",
      "origin:schedule",
    ]);
    const tracker = createGitHubPullRequestOutputTracker(
      "gh pr create --fill",
      { conversationId: "conv-1", backend },
    );

    expect(tracker).toBeDefined();
    tracker?.append("\u001b[32mhttps://github.com/Letta-AI/Letta-", "stdout");
    tracker?.append("Code/pull/3744\u001b[0m\n", "stdout");
    await tracker?.finish();

    expect(backend.tags).toEqual([
      "channel:slack",
      "origin:schedule",
      "github:pull-request:letta-ai:letta-code:3744",
    ]);
    expect(backend.updates).toHaveLength(1);
  });

  test("serializes updates for the same conversation", async () => {
    const backend = new FakeConversationTagBackend(["channel:discord"]);
    const first = createGitHubPullRequestOutputTracker("gh pr create --fill", {
      conversationId: "conv-4",
      backend,
    });
    const second = createGitHubPullRequestOutputTracker("gh pr create --fill", {
      conversationId: "conv-4",
      backend,
    });

    first?.append(
      "https://github.com/letta-ai/letta-code/pull/3744\n",
      "stdout",
    );
    second?.append(
      "https://github.com/letta-ai/letta-code/pull/3745\n",
      "stdout",
    );
    await Promise.all([first?.finish(), second?.finish()]);

    expect(backend.tags).toEqual([
      "channel:discord",
      "github:pull-request:letta-ai:letta-code:3744",
      "github:pull-request:letta-ai:letta-code:3745",
    ]);
  });
});

describe("GitHub pull request tag copying", () => {
  test("serializes PR tags copied from parallel Agent conversations", async () => {
    const backend = new MultiConversationTagBackend({
      "conv-child-a": ["github:pull-request:letta-ai:letta-code:3851"],
      "conv-child-b": ["github:pull-request:letta-ai:letta-code:3852"],
      "conv-parent": [],
    });

    await Promise.all([
      copyGitHubPullRequestTags("conv-child-a", "conv-parent", backend),
      copyGitHubPullRequestTags("conv-child-b", "conv-parent", backend),
    ]);

    expect(backend.tagsByConversation.get("conv-parent")).toEqual([
      "github:pull-request:letta-ai:letta-code:3851",
      "github:pull-request:letta-ai:letta-code:3852",
    ]);
  });
});
