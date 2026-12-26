import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import Letta from "@letta-ai/letta-client";
import { APIConnectionTimeoutError } from "@letta-ai/letta-client/core/error";
import type { APIClient } from "@/backend";

const retrieveAgentMock = mock(
  async (..._args: Parameters<APIClient["agents"]["retrieve"]>) => ({
    id: "agent-1",
  }),
);
const getMock = mock(async (_path: string, _options?: unknown) => [
  { key: "API_KEY", value: "secret-value" },
]);
const updateAgentMock = mock(
  async (_agentId: string, _body: unknown, _options?: unknown) => ({
    id: "agent-1",
  }),
);
const createAgentMock = mock(async (_body: unknown, _options?: unknown) => ({
  id: "agent-created",
}));
const retrieveConversationMock = mock(
  async (_conversationId: string, _options?: unknown) => ({ id: "conv-1" }),
);
const createConversationMock = mock(
  async (_body: unknown, _options?: unknown) => ({
    id: "conv-1",
  }),
);
const updateConversationMock = mock(
  async (_conversationId: string, _body: unknown, _options?: unknown) => ({
    id: "conv-1",
  }),
);
const recompileConversationMock = mock(
  async (_conversationId: string, _body?: unknown, _options?: unknown) =>
    "compiled system",
);
const listConversationMessagesMock = mock(
  async (_conversationId: string, _body?: unknown, _options?: unknown) => ({
    getPaginatedItems: () => [],
  }),
);
const listAgentMessagesMock = mock(
  async (_agentId: string, _body?: unknown, _options?: unknown) => ({
    getPaginatedItems: () => [],
  }),
);
const retrieveMessageMock = mock(
  async (_messageId: string, _options?: unknown) => [],
);
const listModelsMock = mock(async (_options?: unknown) => [
  { handle: "model-1" },
]);
const createMessageStreamMock = mock(
  (_conversationId: string, _body: unknown, _options?: unknown) => ({
    withResponse: async () => ({
      data: { kind: "create-stream" },
      response: new Response(null, {
        headers: { "content-type": "text/event-stream" },
      }),
    }),
  }),
);
const streamConversationMessagesMock = mock(
  async (_conversationId: string, _body: unknown, _options?: unknown) => ({
    kind: "resume-stream",
    async *[Symbol.asyncIterator]() {},
  }),
);
const cancelConversationMock = mock(async (_conversationId: string) => ({
  status: "cancelled",
}));
const cancelRunMock = mock(
  async (_agentId: string, _body: { run_ids: string[] }) => ({
    "run-1": "cancelled",
  }),
);
const retrieveRunMock = mock(async (_runId: string, _options?: unknown) => ({
  id: "run-1",
  metadata: {},
}));
const streamRunMessagesMock = mock(
  async (_runId: string, _body: unknown, _options?: unknown) => ({
    kind: "run-stream",
  }),
);
const forkConversationMock = mock(
  async (_conversationId: string, _options?: unknown) => ({ id: "conv-fork" }),
);
const getClientMock = mock(async () => ({
  get: getMock,
  agents: {
    create: createAgentMock,
    retrieve: retrieveAgentMock,
    update: updateAgentMock,
    messages: {
      list: listAgentMessagesMock,
      cancel: cancelRunMock,
    },
  },
  conversations: {
    retrieve: retrieveConversationMock,
    create: createConversationMock,
    update: updateConversationMock,
    recompile: recompileConversationMock,
    messages: {
      list: listConversationMessagesMock,
      create: createMessageStreamMock,
      stream: streamConversationMessagesMock,
    },
    cancel: cancelConversationMock,
  },
  messages: {
    retrieve: retrieveMessageMock,
  },
  models: {
    list: listModelsMock,
  },
  runs: {
    retrieve: retrieveRunMock,
    messages: {
      stream: streamRunMessagesMock,
    },
  },
}));

import { APIBackend, configureBackendMode } from "@/backend";

describe("APIBackend", () => {
  const previousTimeout = process.env.LETTA_METADATA_TIMEOUT_MS;

  afterEach(() => {
    if (previousTimeout === undefined)
      delete process.env.LETTA_METADATA_TIMEOUT_MS;
    else process.env.LETTA_METADATA_TIMEOUT_MS = previousTimeout;
  });

  beforeEach(() => {
    delete process.env.LETTA_METADATA_TIMEOUT_MS;
    configureBackendMode("api");
    getClientMock.mockClear();
    createAgentMock.mockClear();
    getMock.mockClear();
    retrieveAgentMock.mockClear();
    updateAgentMock.mockClear();
    retrieveConversationMock.mockClear();
    createConversationMock.mockClear();
    updateConversationMock.mockClear();
    recompileConversationMock.mockClear();
    listConversationMessagesMock.mockClear();
    listAgentMessagesMock.mockClear();
    retrieveMessageMock.mockClear();
    listModelsMock.mockClear();
    createMessageStreamMock.mockClear();
    streamConversationMessagesMock.mockClear();
    cancelConversationMock.mockClear();
    cancelRunMock.mockClear();
    retrieveRunMock.mockClear();
    streamRunMessagesMock.mockClear();
    forkConversationMock.mockClear();
  });

  test("passes the bounded vault read policy to the SDK", async () => {
    const backend = new APIBackend({
      getClient: getClientMock as unknown as () => Promise<APIClient>,
    });

    await backend.listAgentSecrets("agent-1", {
      timeoutMs: 5_000,
      maxRetries: 0,
    });
    expect(getMock).toHaveBeenCalledWith("/v1/agents/agent-1/secrets", {
      timeout: 5_000,
      maxRetries: 0,
    });
  });

  test("coalesces concurrent identical agent retrievals", async () => {
    let resolveAgent: (agent: { id: string; name: string }) => void = () => {
      throw new Error("retrieveAgent promise was not started");
    };
    retrieveAgentMock.mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveAgent = resolve;
        }),
    );
    const backend = new APIBackend({
      getClient: getClientMock as unknown as () => Promise<APIClient>,
      forkConversation: forkConversationMock,
    });

    const first = backend.retrieveAgent("agent-1");
    const second = backend.retrieveAgent("agent-1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(retrieveAgentMock).toHaveBeenCalledTimes(1);

    resolveAgent({ id: "agent-1", name: "agent" });
    await expect(first).resolves.toMatchObject({ id: "agent-1" });
    await expect(second).resolves.toMatchObject({ id: "agent-1" });
  });

  test("does not coalesce options-bearing agent retrievals", async () => {
    const backend = new APIBackend({
      getClient: getClientMock as unknown as () => Promise<APIClient>,
      forkConversation: forkConversationMock,
    });

    await Promise.all([
      backend.retrieveAgent("agent-1"),
      backend.retrieveAgent("agent-1", { include: ["agent.tags"] }),
      backend.retrieveAgent("agent-1", { include: ["agent.tags"] }),
      backend.retrieveAgent("agent-2"),
    ]);

    const defaults = {
      timeout: 10_000,
      maxRetries: 1,
      signal: expect.any(AbortSignal),
    };
    expect(retrieveAgentMock.mock.calls).toEqual([
      ["agent-1", undefined, defaults],
      ["agent-1", { include: ["agent.tags"] }, defaults],
      ["agent-1", { include: ["agent.tags"] }, defaults],
      ["agent-2", undefined, defaults],
    ]);
  });

  test.each([1, 2])(
    "shares one retry across callers when %i attempt(s) stall before headers",
    async (stalls) => {
      process.env.LETTA_METADATA_TIMEOUT_MS = "1000";
      let attempts = 0;
      const client = new Letta({
        apiKey: "test-key",
        baseURL: "https://example.test",
        fetch: async (_url, init) => {
          if (++attempts > stalls) return Response.json({ id: "agent-1" });
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          });
        },
      });
      const backend = new APIBackend({ getClient: async () => client });
      const results = await Promise.allSettled([
        backend.retrieveAgent("agent-1"),
        backend.retrieveAgent("agent-1"),
      ]);
      expect(attempts).toBe(2);
      const expected =
        stalls === 1
          ? { status: "fulfilled", value: { id: "agent-1" } }
          : {
              status: "rejected",
              reason: expect.any(APIConnectionTimeoutError),
            };
      for (const result of results) expect(result).toMatchObject(expected);
      await expect(backend.retrieveAgent("agent-1")).resolves.toMatchObject({
        id: "agent-1",
      });
      expect(attempts).toBe(3);
    },
  );

  test.each(["body", "retry-after"])(
    "releases shared agent reads at the deadline during %s",
    async (phase) => {
      process.env.LETTA_METADATA_TIMEOUT_MS = "20";
      const signals: Array<AbortSignal | null | undefined> = [];
      const client = new Letta({
        apiKey: "test-key",
        baseURL: "https://example.test",
        fetch: async (_url, init) => {
          signals.push(init?.signal);
          if (signals.length > 1) return Response.json({ id: "agent-1" });
          if (phase === "retry-after") {
            return new Response(null, {
              status: 429,
              headers: { "Retry-After": "1" },
            });
          }
          return new Response(new ReadableStream(), {
            headers: { "Content-Type": "application/json" },
          });
        },
      });
      const backend = new APIBackend({ getClient: async () => client });
      const results = await Promise.allSettled([
        backend.retrieveAgent("agent-1"),
        backend.retrieveAgent("agent-1"),
      ]);
      expect(results).toEqual([
        { status: "rejected", reason: expect.any(APIConnectionTimeoutError) },
        { status: "rejected", reason: expect.any(APIConnectionTimeoutError) },
      ]);
      expect(signals).toHaveLength(1);
      expect(signals[0]?.aborted).toBe(true);
      await expect(backend.retrieveAgent("agent-1")).resolves.toMatchObject({
        id: "agent-1",
      });
      expect(signals).toHaveLength(2);
    },
  );

  test.each([
    [2_000, "2"],
    [60_000, "10"],
  ] as const)(
    "caps a %i ms metadata timeout and keeps retries disabled",
    async (timeout, expectedSeconds) => {
      const timeouts: Array<string | null> = [];
      const client = new Letta({
        apiKey: "test-key",
        baseURL: "https://example.test",
        fetch: async (_url, init) => {
          timeouts.push(new Headers(init?.headers).get("X-Stainless-Timeout"));
          return Response.json({}, { status: 503 });
        },
      });
      const backend = new APIBackend({ getClient: async () => client });
      const options = { timeout, maxRetries: 0 };
      await expect(
        backend.retrieveAgent("agent-1", { include: ["agent.tags"] }, options),
      ).rejects.toMatchObject({ status: 503 });
      await expect(
        backend.retrieveConversation("conv-1", options),
      ).rejects.toMatchObject({ status: 503 });
      await expect(
        backend.updateConversation("conv-1", { summary: "New" }, options),
      ).rejects.toMatchObject({ status: 503 });
      await expect(
        backend.retrieveMessage("msg-1", options),
      ).rejects.toMatchObject({ status: 503 });
      expect(timeouts).toEqual(Array(4).fill(expectedSeconds));
    },
  );

  test("rejects exact cancellation for agent_id:null without an API round-trip", async () => {
    const backend = new APIBackend({
      getClient: getClientMock as unknown as () => Promise<APIClient>,
      forkConversation: forkConversationMock,
    });

    await expect(
      backend.cancelConversationRun("conv-1", "run-1"),
    ).rejects.toThrow(
      "API backend does not support exact cancellation for conversations with agent_id:null",
    );
    expect(getClientMock).not.toHaveBeenCalled();
    expect(retrieveRunMock).not.toHaveBeenCalled();
    expect(cancelRunMock).not.toHaveBeenCalled();
    expect(cancelConversationMock).not.toHaveBeenCalled();
  });
});
