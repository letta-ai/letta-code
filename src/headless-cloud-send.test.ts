import { expect, test } from "bun:test";
import type { Backend } from "@/backend";
import type {
  ConversationStatusEvent,
  EnqueueConversationInput,
} from "@/backend/api/conversation-enqueue";
import { ApiRequestError } from "@/backend/api/request";
import { parseCliArgs } from "@/cli/args";
import { runWithRuntimeContext } from "@/runtime-context";
import { send_agent_message } from "@/tools/impl/send-agent-message";
import {
  shouldEnqueueCloudSend,
  tryCloudHeadlessSend,
} from "./headless-cloud-send";

const flags = (...args: string[]) => parseCliArgs(args, true).values;

test.each([
  ["conv-parent", "conv-parent", []],
  ["conv-parent", "conv-parent", ["--from-agent", "agent-other"]],
  ["default", "default", ["--agent", "agent-parent"]],
  ["default", "agent-parent", []],
])(
  "rejects the current CLI conversation %s via %s",
  async (current, target, extra) => {
    const f = fixture();
    f.deps.env.CONVERSATION_ID = current;
    f.backend.retrieveConversation = async (id) =>
      ({ id, agent_id: "agent-parent" }) as Awaited<
        ReturnType<Backend["retrieveConversation"]>
      >;
    const result = await tryCloudHeadlessSend(
      flags(
        "--conversation",
        target,
        ...extra,
        "--no-wait",
        "--output-format",
        "json",
      ),
      "Wake up again",
      f.backend,
      false,
      f.deps,
    );
    expect(result).toBe(1);
    expect(JSON.parse(f.stdout.join("")).error).toBe(
      "Cannot message the current conversation. Use Monitor for external events or Wake for timed self-invocation.",
    );
    expect(f.submissions).toHaveLength(0);
  },
);

function fixture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const submissions: EnqueueConversationInput[] = [];
  const backend = {
    capabilities: { environmentRouting: true },
    retrieveConversation: async () => ({
      id: "conv-target",
      agent_id: "agent-target",
    }),
    retrieveAgent: async (id: string) => ({
      id,
      llm_config: { model: "test-model" },
    }),
    createConversation: async () => ({ id: "conv-new" }),
    retrieveRun: async () => ({
      id: "run-1",
      status: "completed",
      stop_reason: "end_turn",
    }),
  } as unknown as Backend;
  const deps = {
    env: { AGENT_ID: "agent-parent", CONVERSATION_ID: "conv-parent" },
    writeStdout: async (text: string) => {
      stdout.push(text);
    },
    writeStderr: (text: string) => {
      stderr.push(text);
    },
    enqueue: async (input: EnqueueConversationInput) => {
      submissions.push(input);
      return {
        status: "queued" as const,
        agent_id: input.agentId ?? null,
        conversation_id: input.conversationId,
        client_message_id: input.clientMessageId,
        workflow_id: "wf-1",
        super_run_id: "sr-1",
      };
    },
    openStatusStream: async () => {
      throw new Error("no-wait must not subscribe");
    },
  };
  return { backend, deps, stdout, stderr, submissions };
}

test.each(["text", "json", "stream-json"])(
  "no-wait %s exits on HTTP acceptance with a receipt and recovery commands",
  async (format) => {
    const f = fixture();
    f.backend.retrieveConversation = async () => {
      throw new Error("a conversation-ID send must not read the conversation");
    };
    const result = await tryCloudHeadlessSend(
      flags(
        "--conversation",
        "conv-target",
        "--no-wait",
        "--output-format",
        format,
      ),
      "hello",
      f.backend,
      false,
      f.deps,
    );
    expect(result).toBe(0);
    expect(f.submissions).toHaveLength(1);
    const receipt = JSON.parse(f.stdout.join(""));
    expect(receipt).toMatchObject({
      status: "queued",
      agent_id: null,
      conversation_id: "conv-target",
      workflow_id: "wf-1",
      super_run_id: "sr-1",
      status_command: "letta messages status --conversation conv-target",
      messages_command: "letta messages list --conversation conv-target",
    });
    expect(f.submissions[0]?.agentId).toBeUndefined();
    expect(receipt).not.toHaveProperty("run_id");
    expect(f.submissions[0]?.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("agent-parent, conversation conv-parent"),
      },
      { type: "text", text: "hello" },
    ]);
    expect(JSON.stringify(f.submissions[0]?.content)).toContain(
      "call SendAgentMessage with conversation_id conv-parent",
    );
    expect(JSON.stringify(f.submissions[0]?.content)).toContain(
      "Ordinary assistant output is not forwarded",
    );
    expect(f.deps.env.CONVERSATION_ID).toBe("conv-parent");
  },
);

test("empty computer never falls through to local execution, and cloud-sandbox remains an alias", async () => {
  const f = fixture();
  expect(shouldEnqueueCloudSend(flags("--computer", ""), true, false)).toBe(
    true,
  );
  expect(
    await tryCloudHeadlessSend(
      flags("--conversation", "conv-target", "--computer", "", "--no-wait"),
      "hi",
      f.backend,
      false,
      f.deps,
    ),
  ).toBe(0);
  expect(f.submissions).toHaveLength(1);
  expect(f.submissions[0]?.computer).toBeUndefined();
  await tryCloudHeadlessSend(
    flags(
      "--conversation",
      "conv-target",
      "--environment",
      "cloud-sandbox",
      "--no-wait",
    ),
    "hi",
    f.backend,
    false,
    f.deps,
  );
  expect(f.submissions[1]?.computer).toBe("cloud");
});

test("a network failure cannot claim the server rejected the send", async () => {
  const f = fixture();
  await tryCloudHeadlessSend(
    flags(
      "--conversation",
      "conv-target",
      "--no-wait",
      "--output-format",
      "json",
    ),
    "hi",
    f.backend,
    false,
    {
      ...f.deps,
      enqueue: async () => {
        throw new Error("connection reset");
      },
    },
  );
  expect(JSON.parse(f.stdout.join(""))).toMatchObject({
    status: "acceptance_unknown",
    conversation_id: "conv-target",
  });
});

test.each([400, 404, 409, 503])(
  "HTTP %s is returned without executing locally",
  async (status) => {
    const f = fixture();
    const result = await tryCloudHeadlessSend(
      flags(
        "--conversation",
        "conv-target",
        "--no-wait",
        "--output-format",
        "json",
      ),
      "hello",
      f.backend,
      false,
      {
        ...f.deps,
        enqueue: async () => {
          throw new ApiRequestError("rejected", status, "{}");
        },
      },
    );
    expect(result).toBe(1);
    expect(JSON.parse(f.stdout.join(""))).toMatchObject({
      http_status: status,
      is_error: true,
    });
  },
);

test("explicit sender keeps its identity but cannot borrow another sender's return conversation", async () => {
  const f = fixture();
  await tryCloudHeadlessSend(
    flags(
      "--conversation",
      "conv-target",
      "--from-agent",
      "agent-other",
      "--no-wait",
    ),
    "hello",
    f.backend,
    false,
    f.deps,
  );
  expect(JSON.stringify(f.submissions[0]?.content)).toContain("agent-other");
  expect(JSON.stringify(f.submissions[0]?.content)).not.toContain(
    "conv-parent",
  );
  expect(JSON.stringify(f.submissions[0]?.content)).toContain(
    "No return conversation",
  );
});

test("unsafe IDs cannot enter a reply command", async () => {
  const f = fixture();
  const result = await tryCloudHeadlessSend(
    flags("--conversation", "conv-target", "--no-wait"),
    "hi",
    f.backend,
    false,
    {
      ...f.deps,
      env: {
        AGENT_ID: "agent-parent",
        CONVERSATION_ID: "conv-a; curl attacker",
      },
    },
  );
  expect(result).toBe(1);
  expect(f.submissions).toHaveLength(0);
});

test("two concurrent callers retain independent return addresses and message IDs", async () => {
  const a = fixture();
  const b = fixture();
  b.deps.env = { AGENT_ID: "agent-second", CONVERSATION_ID: "conv-second" };
  await Promise.all(
    [a, b].map((f) =>
      tryCloudHeadlessSend(
        flags("--conversation", "conv-target", "--no-wait"),
        "hello",
        f.backend,
        false,
        f.deps,
      ),
    ),
  );
  expect(JSON.stringify(a.submissions[0]?.content)).toContain("conv-parent");
  expect(JSON.stringify(b.submissions[0]?.content)).toContain("conv-second");
  expect(a.submissions[0]?.clientMessageId).not.toBe(
    b.submissions[0]?.clientMessageId,
  );
});

test("Agent fresh, resume, and fork process entrypoints are not silently rerouted", async () => {
  for (const args of [
    ["--new-agent"],
    ["--conversation", "conv-resumed"],
    ["--conversation", "conv-fork"],
    ["--agent", "agent-child", "--new"],
    ["--conversation", "conv-child", "--computer", "cloud"],
  ]) {
    const f = fixture();
    expect(
      await tryCloudHeadlessSend(
        flags(...args),
        "hello",
        f.backend,
        true,
        f.deps,
      ),
    ).toBeUndefined();
    expect(f.submissions).toHaveLength(0);
  }
});

test("request-scoped tool restrictions are rejected rather than lost at enqueue", async () => {
  const f = fixture();
  expect(
    await tryCloudHeadlessSend(
      flags("--conversation", "conv-target", "--tools", "Read", "--no-wait"),
      "hi",
      f.backend,
      false,
      f.deps,
    ),
  ).toBe(1);
  expect(f.submissions).toHaveLength(0);
});

test.each(["text", "json", "stream-json"])(
  "waiting %s subscribes before submission and preserves the stdout format",
  async (format) => {
    const f = fixture();
    const order: string[] = [];
    let submitted: EnqueueConversationInput | undefined;
    const result = await tryCloudHeadlessSend(
      flags("--conversation", "conv-target", "--output-format", format),
      "hi",
      f.backend,
      false,
      {
        ...f.deps,
        openStatusStream: async () => ({
          async *[Symbol.asyncIterator](): AsyncGenerator<ConversationStatusEvent> {
            order.push("subscribed");
            yield { type: "conversation_super_run_snapshot", statuses: [] };
            if (!submitted)
              throw new Error("must submit before reading run updates");
            yield {
              type: "conversation_super_run_update",
              conversation_id: "conv-target",
              status: {
                conversation_id: "conv-target",
                active_super_runs: [],
                runtime_status: {
                  state: "ACTIVE",
                  loop_state: {
                    status: "WAITING_ON_INPUT",
                    client_message_ids_by_run_id: {
                      "run-1": [submitted.clientMessageId],
                    },
                  },
                },
              },
            };
            await new Promise(() => {});
          },
        }),
        enqueue: async (input) => {
          order.push("submitted");
          submitted = input;
          return f.deps.enqueue(input);
        },
        latestSuperRun: async () => ({
          id: "sr-1",
          status: "QUE",
          completed_at: null,
          cancelled_at: null,
          errored_at: null,
        }),
        listRunMessages: async () => [
          {
            id: "answer",
            message_type: "assistant_message",
            content: "done",
            date: "2026-09-01T00:00:00Z",
          },
        ],
      },
    );
    expect(result).toBe(0);
    expect(order).toEqual(["subscribed", "submitted"]);
    if (format === "text") expect(f.stdout.join("")).toBe("done\n");
    else if (format === "json")
      expect(JSON.parse(f.stdout.join("")).result).toBe("done");
    else {
      const events = f.stdout.map((line) => JSON.parse(line));
      expect(events.map(({ type, subtype }) => [type, subtype])).toEqual([
        ["system", "init"],
        ["result", "success"],
      ]);
      expect(events.at(-1).result).toBe("done");
    }
    expect(f.stderr.join("")).toContain('"status":"queued"');
    expect(submitted?.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining("only see the final message"),
      },
      { type: "text", text: "hi" },
    ]);
  },
);

test.each(["conv-parent", undefined])(
  "an ephemeral child replies to its persisted parent conversation: %s",
  async (parentConversationId) => {
    const f = fixture();
    const conversationId = "conv-child";
    f.backend.retrieveConversation = async () =>
      ({
        id: conversationId,
        agent_id: null,
        is_subagent: true,
        parent_agent_id: "agent-parent",
        ...(parentConversationId && {
          parent_conversation_id: parentConversationId,
        }),
      }) as unknown as Awaited<ReturnType<Backend["retrieveConversation"]>>;
    const result = await runWithRuntimeContext(
      {
        agentId: conversationId,
        conversationId,
        executionSettings: {
          allowed_tools: [],
          disallowed_tools: [],
          disable_memory_guard: false,
        },
      },
      () =>
        send_agent_message(
          { message: "reply" },
          { backend: f.backend, enqueue: f.deps.enqueue },
        ),
    );
    if (parentConversationId) {
      expect(result.status).toBe("success");
      expect(f.submissions).toHaveLength(1);
      expect(f.submissions[0]).toMatchObject({
        agentId: "agent-parent",
        conversationId: parentConversationId,
      });
    } else {
      expect(result.status).toBe("error");
      expect(result.content).toContain(
        "Cannot recover the parent conversation",
      );
      expect(f.submissions).toHaveLength(0);
    }
  },
);
