import { afterEach, describe, expect, mock, test } from "bun:test";
import { APIError } from "@letta-ai/letta-client/core/error";
import type { Stream } from "@letta-ai/letta-client/core/streaming";
import type {
  LettaStreamingResponse,
  Run,
} from "@letta-ai/letta-client/resources/agents/messages";
import { __testSetBackend, type Backend } from "@/backend";
import { createBuffers } from "@/cli/helpers/accumulator";
import { drainStreamWithResume } from "@/cli/helpers/stream";
import type { StreamResumePolicy } from "@/cli/helpers/stream-resume";

const capabilities = {
  remoteMemfs: false,
  serverSideToolManagement: false,
  serverSecrets: false,
  promptRecompile: false,
  byokProviderRefresh: false,
  localModelCatalog: true,
  localMemfs: false,
};

const immediateRetries: StreamResumePolicy = {
  initialDelayMs: 0,
  maxAttempts: 3,
  maxDelayMs: 0,
};

function stream(
  chunks: LettaStreamingResponse[],
  error?: Error,
): Stream<LettaStreamingResponse> {
  return {
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
      if (error) throw error;
    },
  } as unknown as Stream<LettaStreamingResponse>;
}

function ping(runId: string, seqId: number): LettaStreamingResponse {
  return {
    message_type: "ping",
    run_id: runId,
    seq_id: seqId,
  } as unknown as LettaStreamingResponse;
}

function stop(
  runId: string,
  seqId: number,
  stopReason: "end_turn" | "error",
): LettaStreamingResponse {
  return {
    message_type: "stop_reason",
    run_id: runId,
    seq_id: seqId,
    stop_reason: stopReason,
  } as LettaStreamingResponse;
}

function runningRun(): Run {
  return {
    id: "run-1",
    agent_id: "agent-1",
    status: "running",
  };
}

async function drain(initialStream: Stream<LettaStreamingResponse>) {
  return drainStreamWithResume(
    initialStream,
    createBuffers("agent-1"),
    () => {},
    new AbortController().signal,
    undefined,
    undefined,
    undefined,
    undefined,
    immediateRetries,
  );
}

afterEach(() => {
  __testSetBackend(null);
});

describe("stream recovery", () => {
  test("retries the same run when the first resume request fails", async () => {
    const startingAfter: number[] = [];
    const streamRunMessages = mock(
      async (_runId: string, body: { starting_after?: number | null }) => {
        startingAfter.push(body.starting_after ?? -1);
        if (startingAfter.length === 1) {
          throw new Error("resume endpoint unavailable");
        }
        return stream([stop("run-1", 2, "end_turn")]);
      },
    );
    __testSetBackend({
      capabilities,
      streamRunMessages,
    } as unknown as Backend);

    const result = await drain(
      stream([ping("run-1", 1)], new Error("initial stream disconnected")),
    );

    expect(result.stopReason).toBe("end_turn");
    expect(result.lastRunId).toBe("run-1");
    expect(result.lastSeqId).toBe(2);
    expect(startingAfter).toEqual([1, 1]);
  });

  test("advances the cursor when a resumed stream also disconnects", async () => {
    const startingAfter: number[] = [];
    const streamRunMessages = mock(
      async (_runId: string, body: { starting_after?: number | null }) => {
        startingAfter.push(body.starting_after ?? -1);
        if (startingAfter.length === 1) {
          return stream(
            [ping("run-1", 2)],
            new Error("resumed stream disconnected"),
          );
        }
        return stream([stop("run-1", 3, "end_turn")]);
      },
    );
    __testSetBackend({
      capabilities,
      streamRunMessages,
    } as unknown as Backend);

    const result = await drain(
      stream([ping("run-1", 1)], new Error("initial stream disconnected")),
    );

    expect(result.stopReason).toBe("end_turn");
    expect(result.lastSeqId).toBe(3);
    expect(startingAfter).toEqual([1, 2]);
  });

  test("stops retrying when polling shows the run failed", async () => {
    const streamRunMessages = mock(async () => {
      throw new Error("resume endpoint unavailable");
    });
    const retrieveRun = mock(async () => ({
      ...runningRun(),
      status: "failed" as const,
      stop_reason: "error" as const,
      metadata: { error: { detail: "provider rejected" } },
    }));
    __testSetBackend({
      capabilities,
      streamRunMessages,
      retrieveRun,
    } as unknown as Backend);

    const result = await drain(
      stream([ping("run-1", 1)], new Error("initial stream disconnected")),
    );

    expect(result.stopReason).toBe("error");
    expect(streamRunMessages).toHaveBeenCalledTimes(1);
    expect(retrieveRun).toHaveBeenCalledTimes(1);
  });

  test.each([
    { retryable: false, error_code: "INVALID_REQUEST" },
    { error_code: "APPROVAL_TOOL_CALL_ID_MISMATCH" },
    { detail: "Invalid tool call IDs" },
  ])(
    "keeps terminal errors without replaying a running run (%j)",
    async (error) => {
      const retrieveRun = mock(async () => runningRun());
      const streamRunMessages = mock(async () =>
        stream([stop("run-1", 4, "end_turn")]),
      );
      __testSetBackend({
        capabilities,
        retrieveRun,
        streamRunMessages,
      } as unknown as Backend);

      const result = await drain(
        stream([
          ping("run-1", 1),
          {
            message_type: "error_message",
            message: "Request rejected",
            ...error,
          } as LettaStreamingResponse,
          stop("run-1", 3, "error"),
        ]),
      );

      expect(result.stopReason).toBe("error");
      expect(result.errorInfo).toMatchObject(error);
      expect(retrieveRun).not.toHaveBeenCalled();
      expect(streamRunMessages).not.toHaveBeenCalled();
    },
  );

  test("stops after an empty replay of a finalized run", async () => {
    const streamRunMessages = mock(async () => stream([]));
    const retrieveRun = async (): Promise<Run> => ({
      ...runningRun(),
      status: "failed",
    });
    __testSetBackend({
      capabilities,
      retrieveRun,
      streamRunMessages,
    } as unknown as Backend);

    const result = await drain(stream([ping("run-1", 1)]));

    expect(result.stopReason).toBe("error");
    expect(result.lastSeqId).toBe(1);
    expect(streamRunMessages).toHaveBeenCalledTimes(1);
  });

  test.each(["stream", "lookup"])(
    "stops on a run 404 from %s",
    async (endpoint) => {
      const notFound = new APIError(404, undefined, "Run not found", undefined);
      const streamRunMessages = mock(async () => {
        if (endpoint === "stream") throw notFound;
        return stream([]);
      });
      const retrieveRun = mock(async () => {
        if (endpoint === "lookup") throw notFound;
        return runningRun();
      });
      __testSetBackend({
        capabilities,
        retrieveRun,
        streamRunMessages,
      } as unknown as Backend);

      const result = await drain(stream([ping("run-1", 1)]));

      expect(result.stopReason).toBe("error");
      expect(streamRunMessages).toHaveBeenCalledTimes(1);
      expect(retrieveRun).toHaveBeenCalledTimes(endpoint === "lookup" ? 1 : 0);
    },
  );
});
