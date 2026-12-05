import { expect, spyOn, test } from "bun:test";
import type { Run } from "@letta-ai/letta-client/resources/agents/messages";
import type {
  EnqueueReceipt,
  ExactSuperRun,
} from "@/backend/api/conversation-enqueue";
import { ApiRequestError } from "@/backend/api/request";
import {
  type SuperRunWaitDeps,
  waitForAcceptedSuperRun,
} from "./headless-super-run-wait";

const receipt: EnqueueReceipt = {
  status: "queued",
  agent_id: "agent-1",
  conversation_id: "conv-1",
  client_message_id: "cm-1",
  super_run_id: "sr-1",
  workflow_id: "wf-1",
};

function exact(status = "COM"): ExactSuperRun {
  return {
    id: "sr-1",
    status,
    completed_at: status === "COM" ? "now" : null,
    cancelled_at: status === "CAN" ? "now" : null,
    errored_at: null,
    error: null,
    run_ids: ["run-1"],
  };
}

function run(status = "completed", stopReason = "end_turn"): Run {
  return {
    id: "run-1",
    status,
    stop_reason: stopReason,
  } as Run;
}

function makeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += Math.max(ms, 1);
    },
  };
}

function deps(extra: Partial<SuperRunWaitDeps> = {}): SuperRunWaitDeps {
  return {
    exact: async () => exact(),
    run: async () => run(),
    messages: async () => [
      {
        id: "msg-1",
        date: "now",
        message_type: "assistant_message",
        content: "Done",
        seq_id: 1,
      },
    ],
    pollMs: 1,
    ...extra,
  };
}

test.each([
  receipt,
  { ...receipt, agent_id: null, parent_agent_id: "agent-1" },
  { ...receipt, parent_agent_id: "agent-parent" },
])("reads the exact send and newest child: %j", async (receipt) => {
  const reads: string[] = [];
  const result = await waitForAcceptedSuperRun(
    receipt,
    new AbortController().signal,
    deps({
      exact: async (agentId, superRunId) => {
        reads.push(`${agentId}:${superRunId}`);
        return { ...exact(), run_ids: ["run-2", "run-1"] };
      },
      run: async (runId) => {
        reads.push(runId);
        return { ...run(), id: runId } as Run;
      },
      messages: async (runId) => {
        reads.push(`messages:${runId}`);
        return [];
      },
    }),
  );
  expect(reads).toEqual(["agent-1:sr-1", "run-2", "messages:run-2"]);
  expect(result.runIds).toEqual(["run-2", "run-1"]);
  expect(result.stopReason).toBe("end_turn");
});

test("ignores an early end_turn while the child's Super Run still owns workers", async () => {
  let finished = false;
  const reads: string[] = [];
  const result = await waitForAcceptedSuperRun(
    receipt,
    new AbortController().signal,
    deps({
      exact: async () => ({
        ...exact(finished ? "COM" : "STC"),
        run_ids: finished ? ["run-final", "run-waiting"] : ["run-waiting"],
      }),
      sleep: async () => {
        finished = true;
      },
      run: async (id) => {
        reads.push(id);
        return { ...run(), id };
      },
      messages: async (id) => [
        {
          id: "message-final",
          date: "now",
          message_type: "assistant_message",
          content:
            id === "run-final"
              ? "All workers finished."
              : "Waiting for workers.",
        },
      ],
    }),
  );
  expect(reads).toEqual(["run-final"]);
  expect(result.text).toBe("All workers finished.");
});

test("reports cancellation of the exact accepted send", async () => {
  await expect(
    waitForAcceptedSuperRun(
      receipt,
      new AbortController().signal,
      deps({ exact: async () => exact("CAN") }),
    ),
  ).rejects.toThrow("Super Run sr-1 was cancelled");
});

test("retries a transient Cloud read without resubmitting", async () => {
  let reads = 0;
  const result = await waitForAcceptedSuperRun(
    receipt,
    new AbortController().signal,
    deps({
      exact: async () => {
        if (++reads === 1)
          throw new ApiRequestError("unavailable", 503, "unavailable");
        return exact();
      },
      sleep: async () => {},
    }),
  );
  expect(reads).toBe(2);
  expect(result.text).toBe("Done");
});

test("completion without a correlated child run fails after the link grace window", async () => {
  const clock = makeClock();
  const now = spyOn(Date, "now").mockImplementation(clock.now);
  let reads = 0;
  try {
    await expect(
      waitForAcceptedSuperRun(
        receipt,
        new AbortController().signal,
        deps({
          exact: async () => {
            reads++;
            return { ...exact(), run_ids: [] };
          },
          sleep: async () => clock.sleep(5_000),
        }),
      ),
    ).rejects.toThrow("without a correlated child run");
    expect(clock.now()).toBe(60_000);
    expect(reads).toBe(13);
  } finally {
    now.mockRestore();
  }
});

test("abort interrupts background retries", async () => {
  const controller = new AbortController();
  await expect(
    waitForAcceptedSuperRun(
      receipt,
      controller.signal,
      deps({
        exact: async () => {
          controller.abort();
          throw new TypeError("offline");
        },
      }),
    ),
  ).rejects.toThrow();
});
