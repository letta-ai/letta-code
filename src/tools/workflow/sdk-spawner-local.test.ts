import { describe, expect, test } from "bun:test";
import { createSdkSpawner, type SdkSpawnerConfig } from "./sdk-spawner";
import type {
  SdkClient,
  SdkQuery,
  SdkStreamMessage,
  SubagentRequest,
} from "./types";

const CONFIG: SdkSpawnerConfig = {
  parentAgentId: "agent-local-parent",
  model: "openai/gpt-5.6-luna",
  supportsAgentFreeResume: true,
  verifyPersistedRuns: false,
  stopDrainMs: 20,
  retrieveConversation: async () => ({
    agent_id: null,
    parent_agent_id: "agent-local-parent",
    model: "openai/gpt-5.6-luna",
  }),
};

function request(options: SubagentRequest["options"] = {}): SubagentRequest {
  return { prompt: "inspect", options, callIndex: 0 };
}

function completedQuery(
  messages: SdkStreamMessage[],
  conversationId = "conv-worker",
): SdkQuery {
  return {
    conversationId,
    agentId: null,
    async *[Symbol.asyncIterator]() {
      yield* messages;
    },
    async interrupt() {},
    close() {},
  };
}

function fakeClient(messages: SdkStreamMessage[]): SdkClient {
  return { query: () => completedQuery(messages) };
}

describe("createSdkSpawner local continuation", () => {
  test("fails closed without observed local completion", async () => {
    const spawner = createSdkSpawner(fakeClient([]), CONFIG);
    await expect(
      spawner(
        request({ conversationId: "conv-foreign" }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("only safe within the workflow execution");
  });

  test("tracks a fresh worker ID before exposing it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let conversationId: string | undefined;
    const query: SdkQuery = {
      get conversationId() {
        return conversationId;
      },
      agentId: null,
      async *[Symbol.asyncIterator]() {
        conversationId = "conv-fresh";
        yield { type: "loop_status", conversationId: "conv-fresh" };
        await gate;
        yield { type: "result", success: true, result: "done" };
      },
      async interrupt() {},
      close() {},
    };
    const spawner = createSdkSpawner({ query: () => query }, CONFIG);
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = spawner(request(), new AbortController().signal, {
      onStarted: started,
    });
    await didStart;
    await expect(
      spawner(
        request({ conversationId: "conv-fresh" }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("already has an active workflow turn");
    release();
    expect(await first).toMatchObject({ value: "done" });
  });

  test("continues a turn it interrupted only after the interrupt is acknowledged", async () => {
    let acknowledge!: (ok: boolean) => void;
    const interrupted = new Promise<boolean>((resolve) => {
      acknowledge = resolve;
    });
    let calls = 0;
    const spawner = createSdkSpawner(
      {
        query: () => {
          calls++;
          if (calls > 1) {
            return completedQuery([
              { type: "result", success: true, result: "steered" },
            ]);
          }
          return {
            conversationId: "conv-worker",
            agentId: null,
            async *[Symbol.asyncIterator]() {
              yield { type: "loop_status", conversationId: "conv-worker" };
              await new Promise(() => {});
            },
            async interrupt() {
              if (!(await interrupted)) throw new Error("not acknowledged");
            },
            close() {},
          };
        },
      },
      CONFIG,
    );
    const controller = new AbortController();
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = spawner(request(), controller.signal, {
      onStarted: started,
    });
    await didStart;
    controller.abort();
    expect(await first).toMatchObject({
      failed: true,
      conversationId: "conv-worker",
    });
    const second = spawner(
      request({ conversationId: "conv-worker" }),
      new AbortController().signal,
    );
    await Promise.resolve();
    expect(calls).toBe(1);
    acknowledge(true);
    expect(await second).toMatchObject({ value: "steered" });
  });

  test("refuses to continue a turn whose interrupt failed", async () => {
    const spawner = createSdkSpawner(
      {
        query: () => ({
          conversationId: "conv-worker",
          agentId: null,
          async *[Symbol.asyncIterator]() {
            yield { type: "loop_status", conversationId: "conv-worker" };
            await new Promise(() => {});
          },
          async interrupt() {
            throw new Error("transport closed");
          },
          close() {},
        }),
      },
      CONFIG,
    );
    const controller = new AbortController();
    const first = spawner(request(), controller.signal, {
      onStarted: () => controller.abort(),
    });
    expect(await first).toMatchObject({ failed: true });
    await expect(
      spawner(
        request({ conversationId: "conv-worker" }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("only safe within the workflow execution");
  });

  test("releases a resume lock after an immediate SDK ID mismatch", async () => {
    let calls = 0;
    const spawner = createSdkSpawner(
      {
        query: () => {
          calls++;
          return calls === 1
            ? completedQuery(
                [{ type: "result", success: true, result: "created" }],
                "conv-worker",
              )
            : completedQuery([], "conv-wrong");
        },
      },
      CONFIG,
    );
    await spawner(request(), new AbortController().signal);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        spawner(
          request({ conversationId: "conv-worker" }),
          new AbortController().signal,
        ),
      ).rejects.toThrow("unexpected worker conversation");
    }
    expect(calls).toBe(3);
  });
});
