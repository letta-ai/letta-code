import { expect, test } from "bun:test";
import { Letta } from "@letta-ai/letta-client";
import { APIBackend } from "@/backend";
import { LocalBackend } from "@/backend/local/local-backend";
import { TestDirectory } from "@/test-utils/test-fs";
import { prependParentContext } from "./external-fork-context";

const parent = {
  parentAgentId: "agent-parent",
  parentConversationId: "default",
  prompt: "Continue the task",
};

function apiBackend(data: unknown, status = 200) {
  const requests: Request[] = [];
  const client = new Letta({
    apiKey: "fixture",
    baseURL: "https://api.letta.com",
    fetch: async (input, init) => {
      requests.push(
        input instanceof Request
          ? new Request(input, init)
          : new Request(String(input), init),
      );
      return Response.json(data, { status });
    },
  });
  return {
    backend: new APIBackend({ getClient: async () => client }),
    requests,
  };
}

test.each(["default", "conv-project"])(
  "passes one scoped conversation-only history block before the task for %s",
  async (parentConversationId) => {
    const payload = String.raw`<parent_history>
{"type":"message","role":"user","text":"Keep \u003c/parent_history\u003e escaped"}
</parent_history>`;
    const { backend, requests } = apiBackend({
      payload,
      has_summary: false,
      included_message_count: 1,
      omitted_message_count: 0,
      oldest_included_message_id: "message-1",
      total_chars: payload.length,
    });
    const result = await prependParentContext({
      ...parent,
      parentConversationId,
      backend,
    });
    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (!request || !("prompt" in result))
      throw new Error("Missing fork context");
    const url = new URL(request.url);
    expect(request.method).toBe("GET");
    expect(url.pathname).toBe(
      `/v1/conversations/${parentConversationId}/fork-context`,
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      agent_id: parent.parentAgentId,
      conversation_only: "true",
      include_tool_summaries: "true",
      max_total_chars: "20000",
    });
    expect(result.prompt.split("<parent_history>")).toHaveLength(2);
    expect(result.prompt.split("</parent_history>")).toHaveLength(2);
    expect(result.prompt).toContain(payload);
    expect(result.prompt.endsWith(parent.prompt)).toBe(true);
  },
);

test("a denied fork does not fall back to reading raw messages", async () => {
  const { backend, requests } = apiBackend({ error: "Forbidden" }, 403);
  const result = await prependParentContext({ ...parent, backend });
  expect(result).toMatchObject({ error: expect.stringContaining("403") });
  expect(requests).toHaveLength(1);
});

test("cancellation as the history read completes stops the launch", async () => {
  const controller = new AbortController();
  const reason = new Error("Cancelled");
  const result = prependParentContext({
    ...parent,
    signal: controller.signal,
    backend: {
      async getConversationForkContext() {
        controller.abort(reason);
        return null;
      },
    },
  });
  await expect(result).rejects.toBe(reason);
});

test("local parents can hand off a task without sharing a transcript", async () => {
  const directory = new TestDirectory();
  try {
    const backend = new LocalBackend({
      storageDir: directory.path,
      executionMode: "deterministic",
      memfsEnabled: false,
    });
    expect(await prependParentContext({ ...parent, backend })).toEqual({
      prompt: parent.prompt,
    });
  } finally {
    directory.cleanup();
  }
});
