import { describe, expect, test } from "bun:test";
import { APIConnectionTimeoutError } from "@letta-ai/letta-client/core/error";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type { MessageCreate } from "@letta-ai/letta-client/resources/agents/agents";
import type {
  ApprovalCreate,
  LettaStreamingResponse,
} from "@letta-ai/letta-client/resources/agents/messages";
import type { Backend } from "@/backend";
import { sendMessageStreamWithBackend } from "./message";

const conversationId = "conv-response-state-retry";

function streamOf(chunks: unknown[]): Stream<LettaStreamingResponse> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* chunks;
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

function send(
  backend: Backend,
  messages: Array<MessageCreate | ApprovalCreate>,
) {
  return sendMessageStreamWithBackend(
    backend,
    conversationId,
    messages,
    {
      streamTokens: true,
      background: true,
      skillSources: [],
      allowResponseStateReuse: true,
      preparedToolContext: {
        contextId: "ctx-response-state-retry",
        clientTools: [],
        loadedToolNames: [],
      },
    },
    { maxRetries: 0 },
  );
}

const approval: ApprovalCreate = {
  type: "approval",
  approvals: [
    {
      type: "tool",
      tool_call_id: "tool-call-1",
      tool_return: "ok",
      status: "success",
    },
  ],
};

describe("approval continuation response state", () => {
  test("keeps the previous response id when the send fails before headers", async () => {
    const responseStateHeaders: Array<string | undefined> = [];
    let attempts = 0;
    const backend = {
      async createConversationMessageStream(
        _conversationId: string,
        _body: unknown,
        options?: { headers?: Record<string, string> },
      ) {
        attempts += 1;
        responseStateHeaders.push(options?.headers?.["X-Letta-Response-State"]);
        if (attempts === 1) {
          return streamOf([
            {
              message_type: "response_state",
              cache_scope: "approval_boundary",
              response_id: "response-approval-1",
            },
          ]);
        }
        if (attempts === 2) throw new APIConnectionTimeoutError();
        return streamOf([]);
      },
    } as unknown as Backend;

    for await (const _chunk of await send(backend, [
      { role: "user", content: "Run the tool." },
    ])) {
    }
    await expect(send(backend, [approval])).rejects.toBeInstanceOf(
      APIConnectionTimeoutError,
    );
    await send(backend, [approval]);
    await send(backend, [approval]);

    const decoded = responseStateHeaders.map((header) =>
      header
        ? JSON.parse(Buffer.from(header, "base64url").toString("utf8"))
            .previous_response_id
        : undefined,
    );
    expect(decoded).toEqual([
      undefined,
      "response-approval-1",
      "response-approval-1",
      undefined,
    ]);
  });
});
