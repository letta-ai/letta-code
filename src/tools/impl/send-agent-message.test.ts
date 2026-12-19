import { describe, expect, test } from "bun:test";
import { SubagentLifecycle } from "@/agent/subagents/lifecycle";
import type { Backend } from "@/backend";
import { ApiRequestError } from "@/backend/api/request";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  caller,
  sendAgentMessageFixture as fixture,
  message,
} from "@/test-utils/send-agent-message-fixture";
import { buildSendAgentMessageTool } from "@/tools/tool-definitions";
import { send_agent_message } from "./send-agent-message";

const CLAUDE_SESSION_ID = "11111111-1111-4111-8111-111111111111";
const CLAUDE_AGENT_ID = `claude_${CLAUDE_SESSION_ID}`;

test.each([
  [CLAUDE_AGENT_ID, "resume/start"],
  [`${CLAUDE_AGENT_ID}@device-1`, "remote/resume"],
  ["codex_22222222-2222-4222-8222-222222222222", "turn/start"],
])(
  "%s returns automatic completion guidance for %s",
  async (agentId, delivery) => {
    const task = { taskId: "task-1", outputFile: "/tmp/task-1.log" };
    const result = await runWithRuntimeContext(caller, () =>
      send_agent_message(
        { agent_id: agentId, message: "Continue" },
        {
          ...fixture(),
          sendRemoteExternalMessage: async () => ({
            delivery: "resumed",
            ...task,
          }),
          sendClaudeMessage: async () => ({
            mode: "resumed",
            sessionId: CLAUDE_SESSION_ID,
            completion: new Promise(() => undefined),
            interrupt: async () => {},
          }),
          trackExternalFollowup: () => ({ ...task, subagentId: "worker-1" }),
          sendCodexMessage: async ({ threadId }) => ({
            mode: "continued",
            threadId,
            turnId: "turn-1",
            lifecycle: new SubagentLifecycle({
              ...task,
              description: "Continue",
            }),
            completion: new Promise(() => undefined),
            interrupt: async () => {},
          }),
        },
      ),
    );
    expect(JSON.parse(result.content)).toMatchObject({
      delivery,
      task_id: task.taskId,
      output_file: task.outputFile,
      note: expect.stringMatching(
        /<task-notification>.*automatically.*no need to poll the output file/i,
      ),
    });
  },
);

test("queued remote messages keep the no-resend guidance", async () => {
  const result = await runWithRuntimeContext(caller, () =>
    send_agent_message(
      { agent_id: `${CLAUDE_AGENT_ID}@device-1`, message: "Continue" },
      { sendRemoteExternalMessage: async () => ({ delivery: "queued" }) },
    ),
  );
  expect(JSON.parse(result.content)).toMatchObject({
    delivery: "remote/queued",
    note: expect.stringContaining("don't resend it"),
  });
});

test("rejects an explicit computer with a qualified external ID", async () => {
  const result = await runWithRuntimeContext(caller, () =>
    send_agent_message({
      agent_id: `${CLAUDE_AGENT_ID}@device-1`,
      computer: "device-2",
      message: "Continue",
    }),
  );
  expect(result.status).toBe("error");
  expect(result.content).toContain("omit computer");
});

test("aborts an external turn when background tracking cannot be created", async () => {
  const f = fixture();
  let interrupts = 0;
  const result = await runWithRuntimeContext(caller, () =>
    send_agent_message(
      { agent_id: CLAUDE_AGENT_ID, message: "Continue" },
      {
        ...f,
        sendClaudeMessage: async () => ({
          mode: "resumed",
          sessionId: CLAUDE_SESSION_ID,
          completion: new Promise(() => undefined),
          interrupt: async () => {
            interrupts++;
          },
        }),
        trackExternalFollowup: () => {
          throw new Error("Background task limit reached");
        },
      },
    ),
  );
  expect(result.status).toBe("error");
  expect(result.content).toContain("Background task limit reached");
  expect(interrupts).toBe(1);
});

test.each(["conv-44444444-4444-4444-8444-444444444444", "default"])(
  "rejects the tool's current conversation %s before enqueue",
  async (conversationId) => {
    const f = fixture();
    f.backend.retrieveConversation = async (id) =>
      ({ id, agent_id: caller.agentId }) as Awaited<
        ReturnType<Backend["retrieveConversation"]>
      >;
    const result = await runWithRuntimeContext(
      { ...caller, conversationId },
      () =>
        send_agent_message(
          {
            agent_id: caller.agentId,
            conversation_id: conversationId,
            message: "Wake up",
          },
          f,
        ),
    );
    expect(result.status).toBe("error");
    expect(JSON.parse(result.content).error).toBe(
      "Cannot message the current conversation. Use Monitor for external events or Wake for timed self-invocation.",
    );
    expect(f.submissions).toHaveLength(0);
    expect(f.created).toHaveLength(0);
  },
);

test("explicit actor suppression does not reuse a stale ordinary-send actor", async () => {
  const f = fixture();
  const result = await runWithRuntimeContext(
    { ...caller, suppressActingUserFallback: true },
    () => send_agent_message(message, f),
  );

  expect(result.status).toBe("success");
  expect(f.submissions).toHaveLength(1);
  expect(f.submissions[0]?.actingUserId).toBeNull();
});

test("does not return queued until the server accepts", async () => {
  const f = fixture();
  let accept!: () => void;
  let started!: () => void;
  const accepted = new Promise<void>((resolve) => {
    accept = resolve;
  });
  const sending = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finished = false;
  const result = runWithRuntimeContext(caller, () =>
    send_agent_message(message, {
      ...f,
      enqueue: async (input) => {
        started();
        await accepted;
        return f.enqueue(input);
      },
    }),
  ).then((value) => {
    finished = true;
    return value;
  });
  await sending;
  expect(finished).toBe(false);
  accept();
  expect((await result).status).toBe("success");
});

test("overlapping senders keep their own conversation, acting user, and message ID", async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = runWithRuntimeContext(caller, () =>
    send_agent_message(message, {
      ...f,
      enqueue: async (input) => {
        await gate;
        return f.enqueue(input);
      },
    }),
  );
  const second = runWithRuntimeContext(
    {
      agentId: "agent-second",
      conversationId: "conv-second",
      actingUserId: "user-second",
    },
    () => send_agent_message({ ...message, message: "Second sender" }, f),
  );
  await second;
  release();
  await first;
  expect(f.submissions[0]).toMatchObject({ actingUserId: "user-second" });
  expect(JSON.stringify(f.submissions[0]?.content)).toContain(
    "agent-second, conversation conv-second",
  );
  expect(f.submissions[1]).toMatchObject({ actingUserId: "user-caller" });
  expect(JSON.stringify(f.submissions[1]?.content)).toContain(
    "agent-caller, conversation conv-caller",
  );
  expect(f.submissions[0]?.clientMessageId).not.toBe(
    f.submissions[1]?.clientMessageId,
  );
});

test.each([
  {},
  { agentId: null, conversationId: null },
  { agentId: "agent-caller" },
])("missing caller scope never borrows process identity: %j", async (scope) => {
  const f = fixture();
  const result = await runWithRuntimeContext(scope, () =>
    send_agent_message(message, f),
  );
  expect(result.status).toBe("error");
  expect(f.submissions).toHaveLength(0);
});

test("a typed pre-admission shutdown 503 is a failed submission, not unknown acceptance", async () => {
  const f = fixture();
  const result = await runWithRuntimeContext(caller, () =>
    send_agent_message(message, {
      ...f,
      enqueue: async () => {
        throw new ApiRequestError(
          "rejected",
          503,
          JSON.stringify({
            errorCode: "cloud_api_shutting_down",
            admitted: false,
            retryable: true,
          }),
        );
      },
    }),
  );
  expect(result.status).toBe("error");
  expect(JSON.parse(result.content)).toMatchObject({
    status: "submission_failed",
    http_status: 503,
  });
});

test("cancellation does not dispatch or fall back to execution", async () => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort();
  expect(
    (
      await runWithRuntimeContext(caller, () =>
        send_agent_message({ ...message, signal: controller.signal }, f),
      )
    ).status,
  ).toBe("error");
  expect(f.submissions).toHaveLength(0);
  expect(f.created).toHaveLength(0);
});

test("cancelling an in-flight submission preserves uncertain acceptance without resending", async () => {
  const f = fixture();
  const controller = new AbortController();
  let started!: () => void;
  const sending = new Promise<void>((resolve) => {
    started = resolve;
  });
  let attempts = 0;
  const result = runWithRuntimeContext(caller, () =>
    send_agent_message(
      { ...message, signal: controller.signal },
      {
        ...f,
        enqueue: async (_input, signal) => {
          attempts++;
          started();
          return new Promise((_resolve, reject) =>
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          );
        },
      },
    ),
  );
  await sending;
  controller.abort();
  const outcome = await result;
  expect(outcome.status).toBe("error");
  expect(JSON.parse(outcome.content).status).toBe("acceptance_unknown");
  expect(attempts).toBe(1);
});

describe("external-only SendAgentMessage", () => {
  test("restricts self-send guidance to existing threads without a computer override", () => {
    const tool = buildSendAgentMessageTool({
      LETTA_EXTERNAL_AGENT_HARNESS_ONLY: "1",
    });
    expect(tool.description).toContain(
      "For your own agent, use an existing thread ID and omit `computer`.",
    );
  });

  async function send(
    args: Omit<Parameters<typeof send_agent_message>[0], "message">,
    targetAgentId = caller.agentId,
    flag = "1",
  ) {
    const oldFlag = process.env.LETTA_EXTERNAL_AGENT_HARNESS_ONLY;
    process.env.LETTA_EXTERNAL_AGENT_HARNESS_ONLY = flag;
    try {
      const f = fixture();
      f.backend.retrieveConversation = async (id) =>
        ({ id, agent_id: targetAgentId }) as Awaited<
          ReturnType<Backend["retrieveConversation"]>
        >;
      const result = await runWithRuntimeContext(caller, () =>
        send_agent_message({ message: "Please check the tests.", ...args }, f),
      );
      return { result, created: f.created, submissions: f.submissions };
    } finally {
      if (oldFlag === undefined)
        delete process.env.LETTA_EXTERNAL_AGENT_HARNESS_ONLY;
      else process.env.LETTA_EXTERNAL_AGENT_HARNESS_ONLY = oldFlag;
    }
  }

  test.each([
    {},
    { computer: "device-1" },
    { conversation_id: "" },
    { conversation_id: "default" },
    { conversation_id: "default", computer: "cloud" },
  ])("rejects launching the caller's own agent with %j", async (args) => {
    const { result, created, submissions } = await send({
      agent_id: caller.agentId,
      ...args,
    });
    expect(result.status).toBe("error");
    expect(JSON.parse(result.content)).toMatchObject({
      status: "submission_failed",
      error: expect.stringContaining("Use Handoff with an external harness"),
    });
    expect(created).toHaveLength(0);
    expect(submissions).toHaveLength(0);
  });

  test.each([undefined, "agent-other"])(
    "rejects a computer override for an existing conversation of the caller, with agent_id %s",
    async (agent_id) => {
      const { result, created, submissions } = await send({
        agent_id,
        conversation_id: message.conversation_id,
        computer: "device-1",
      });
      expect(result.status).toBe("error");
      expect(result.content).toContain("Omit computer");
      expect(created).toHaveLength(0);
      expect(submissions).toHaveLength(0);
    },
  );

  test.each([
    { conversation_id: message.conversation_id },
    {
      agent_id: caller.agentId,
      conversation_id: message.conversation_id,
      computer: " ",
    },
    { agent_id: "agent-other" },
    { agent_id: "agent-other", conversation_id: "default" },
    { conversation_id: message.conversation_id, computer: "device-1" },
  ])("allows delivery with %j", async (args) => {
    const { result, created, submissions } = await send(
      args,
      "computer" in args && args.computer === "device-1"
        ? "agent-other"
        : caller.agentId,
    );
    expect(result.status).toBe("success");
    expect(created).toHaveLength(args.conversation_id ? 0 : 1);
    expect(submissions).toHaveLength(1);
  });

  test("allows a new conversation of the caller when the flag is off", async () => {
    const { result, created, submissions } = await send(
      { agent_id: caller.agentId, computer: "device-1" },
      caller.agentId,
      "0",
    );
    expect(result.status).toBe("success");
    expect(created).toHaveLength(1);
    expect(submissions).toHaveLength(1);
  });
});
