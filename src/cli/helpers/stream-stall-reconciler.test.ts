import { afterEach, describe, expect, test } from "bun:test";
import { createStreamStallReconciler } from "@/cli/helpers/stream-stall-reconciler";

const originalInterval = process.env.LETTA_STREAM_STALL_RECONCILE_MS;
const originalStatusTimeout = process.env.LETTA_STREAM_STALL_STATUS_TIMEOUT_MS;

afterEach(() => {
  if (originalInterval === undefined) {
    delete process.env.LETTA_STREAM_STALL_RECONCILE_MS;
  } else {
    process.env.LETTA_STREAM_STALL_RECONCILE_MS = originalInterval;
  }
  if (originalStatusTimeout === undefined) {
    delete process.env.LETTA_STREAM_STALL_STATUS_TIMEOUT_MS;
  } else {
    process.env.LETTA_STREAM_STALL_STATUS_TIMEOUT_MS = originalStatusTimeout;
  }
});

type ReconcilerHarness = {
  reconciler: ReturnType<typeof createStreamStallReconciler>;
  httpReadAborted: Promise<void>;
  secondStatusLookup: Promise<void>;
  aborts: () => number;
  statusCalls: () => number;
};

function makeReconciler(options: {
  runId?: string | null;
  stopReason?: string | null;
  canResumeWithoutRunId?: boolean;
  status?: string | null | (() => string | null);
  statusError?: boolean;
}): ReconcilerHarness {
  const httpReadAborted = Promise.withResolvers<void>();
  const secondStatusLookup = Promise.withResolvers<void>();
  let abortCount = 0;
  let statusCallCount = 0;
  const reconciler = createStreamStallReconciler({
    getRunId: () => options.runId ?? null,
    getStopReason: () => options.stopReason ?? null,
    canResumeWithoutRunId: () => options.canResumeWithoutRunId ?? false,
    retrieveRunStatus: async () => {
      statusCallCount += 1;
      if (statusCallCount === 2) {
        secondStatusLookup.resolve();
      }
      if (options.statusError) {
        throw new Error("lookup failed");
      }
      return typeof options.status === "function"
        ? options.status()
        : (options.status ?? null);
    },
    abortHttpRead: () => {
      abortCount += 1;
      httpReadAborted.resolve();
    },
  });
  return {
    reconciler,
    httpReadAborted: httpReadAborted.promise,
    secondStatusLookup: secondStatusLookup.promise,
    aborts: () => abortCount,
    statusCalls: () => statusCallCount,
  };
}

describe("createStreamStallReconciler", () => {
  test("aborts the dead read when the run completed server-side", async () => {
    process.env.LETTA_STREAM_STALL_RECONCILE_MS = "20";
    const harness = makeReconciler({ runId: "run-1", status: "completed" });
    try {
      harness.reconciler.arm();
      await harness.httpReadAborted;
      expect(harness.aborts()).toBe(1);
      expect(harness.reconciler.fired()).toBe(true);
    } finally {
      harness.reconciler.clear();
    }
  });

  test("reconnects without a run id when OTID replay is available", async () => {
    process.env.LETTA_STREAM_STALL_RECONCILE_MS = "20";
    const harness = makeReconciler({
      runId: null,
      canResumeWithoutRunId: true,
    });
    try {
      harness.reconciler.arm();
      await harness.httpReadAborted;
      expect(harness.aborts()).toBe(1);
      expect(harness.statusCalls()).toBe(0);
    } finally {
      harness.reconciler.clear();
    }
  });

  test("activity during a status lookup invalidates its result", async () => {
    process.env.LETTA_STREAM_STALL_RECONCILE_MS = "20";
    const firstLookupStarted = Promise.withResolvers<void>();
    const firstStatus = Promise.withResolvers<string>();
    const secondLookupStarted = Promise.withResolvers<void>();
    let statusCalls = 0;
    let abortCount = 0;
    const reconciler = createStreamStallReconciler({
      getRunId: () => "run-1",
      getStopReason: () => null,
      canResumeWithoutRunId: () => false,
      retrieveRunStatus: async () => {
        statusCalls += 1;
        if (statusCalls === 1) {
          firstLookupStarted.resolve();
          return firstStatus.promise;
        }
        secondLookupStarted.resolve();
        return "running";
      },
      abortHttpRead: () => {
        abortCount += 1;
      },
    });

    try {
      reconciler.arm();
      await firstLookupStarted.promise;
      reconciler.arm();
      firstStatus.resolve("completed");
      await secondLookupStarted.promise;
      expect(abortCount).toBe(0);
    } finally {
      reconciler.clear();
    }
  });

  test("status resolved after stop_reason arrival does not abort", async () => {
    process.env.LETTA_STREAM_STALL_RECONCILE_MS = "20";
    const stopReasonChecked = Promise.withResolvers<void>();
    let stopReason: string | null = null;
    let abortCount = 0;
    const reconciler = createStreamStallReconciler({
      getRunId: () => "run-1",
      getStopReason: () => {
        if (stopReason !== null) {
          stopReasonChecked.resolve();
        }
        return stopReason;
      },
      canResumeWithoutRunId: () => false,
      retrieveRunStatus: async () => {
        stopReason = "requires_approval";
        return "completed";
      },
      abortHttpRead: () => {
        abortCount += 1;
      },
    });
    try {
      reconciler.arm();
      await stopReasonChecked.promise;
      expect(abortCount).toBe(0);
    } finally {
      reconciler.clear();
    }
  });
});
