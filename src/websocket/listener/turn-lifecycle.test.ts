import { describe, expect, test } from "bun:test";
import { TurnLifecycle } from "./turn-lifecycle";

describe("TurnLifecycle", () => {
  test("cancellation keeps the lease blocked while projecting idle UI state", () => {
    const lifecycle = new TurnLifecycle(() => "lease-1");
    const lease = lifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/worktree",
    });
    lifecycle.setRunId(lease, "run-1");
    lifecycle.setExecutingToolCallIds(lease, ["tool-1"]);

    const cancellation = lifecycle.requestCancellation({
      cause: "explicit_user",
    });

    expect(cancellation).toMatchObject({
      transitioned: true,
      lease,
      runId: "run-1",
      executingToolCallIds: ["tool-1"],
    });
    expect(lease.signal.aborted).toBe(true);
    expect(lifecycle.kind).toBe("cancelling");
    expect(lifecycle.isProcessing).toBe(false);
    expect(lifecycle.cancelRequested).toBe(true);
    expect(lifecycle.loopStatus).toBe("WAITING_ON_INPUT");
    expect(lifecycle.activeRunId).toBeNull();
    expect(lifecycle.currentLease?.signal.aborted).toBe(true);

    expect(lifecycle.finish(lease, "cancelled")).toEqual({
      finished: true,
      previousKind: "cancelling",
      runId: "run-1",
      interruptionCause: "explicit_user",
    });
    expect(lifecycle.kind).toBe("idle");
    expect(lifecycle.cancelRequested).toBe(false);
    expect(lifecycle.lastStopReason).toBe("cancelled");
  });

  test("cancellation waits for both its owner and external cleanup", () => {
    const lifecycle = new TurnLifecycle(() => "lease-1");
    const lease = lifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/worktree",
    });

    lifecycle.requestCancellation({
      cause: "explicit_user",
      waitForExternalSettlement: true,
    });
    expect(lifecycle.finish(lease, "cancelled")).toEqual({
      finished: true,
      previousKind: "cancelling",
      runId: null,
      interruptionCause: "explicit_user",
    });
    expect(lifecycle.kind).toBe("cancelling");
    expect(lifecycle.isCurrent(lease)).toBe(false);
    expect(lifecycle.currentLease).toBeNull();
    expect(lifecycle.finish(lease, "cancelled").finished).toBe(false);

    expect(lifecycle.settleCancellation(lease)).toEqual({
      settled: true,
      released: true,
    });
    expect(lifecycle.kind).toBe("idle");
    expect(lifecycle.settleCancellation(lease)).toEqual({
      settled: false,
      released: false,
    });
  });

  test("external cleanup may settle before the cancelling owner finishes", () => {
    const lifecycle = new TurnLifecycle(() => "lease-1");
    const lease = lifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/worktree",
    });

    lifecycle.requestCancellation({
      cause: "explicit_user",
      waitForExternalSettlement: true,
    });
    expect(lifecycle.settleCancellation(lease)).toEqual({
      settled: true,
      released: false,
    });
    expect(lifecycle.kind).toBe("cancelling");

    expect(lifecycle.finish(lease, "cancelled").finished).toBe(true);
    expect(lifecycle.kind).toBe("idle");
  });

  test("reset invalidates stale async owners before a replacement turn", () => {
    let nextId = 0;
    const lifecycle = new TurnLifecycle(() => `lease-${++nextId}`);
    const staleLease = lifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/old",
    });

    expect(lifecycle.reset("cancelled").finished).toBe(true);
    const currentLease = lifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/new",
    });

    expect(lifecycle.setRunId(staleLease, "stale-run")).toBe(false);
    expect(lifecycle.setStatus(staleLease, "PROCESSING_API_RESPONSE")).toBe(
      false,
    );
    expect(lifecycle.finish(staleLease, "error").finished).toBe(false);
    expect(lifecycle.isCurrent(currentLease)).toBe(true);
    expect(lifecycle.activeWorkingDirectory).toBe("/tmp/new");
    expect(lifecycle.lastStopReason).toBeNull();
  });

  test.each(["older", "newer"])(
    "a reconnect settles the %s recovery first",
    (first) => {
      const lifecycle = new TurnLifecycle();
      const older = lifecycle.beginRecovery();
      const newer = lifecycle.beginRecovery();
      if (!older || !newer) throw new Error("Missing recovery owner");
      expect(lifecycle.isRecovering(older)).toBe(false);
      expect(lifecycle.isRecovering(newer)).toBe(true);
      expect(lifecycle.requestIdleEviction()).toBe(false);
      const [released, pending] =
        first === "older"
          ? ([older, newer] as const)
          : ([newer, older] as const);
      expect(lifecycle.finishRecovery(released)).toBe("pending");
      expect(lifecycle.isRecovering(released)).toBe(false);
      expect(lifecycle.kind).toBe("recovering");
      expect(lifecycle.finishRecovery(pending)).toBe("evict");
      expect(lifecycle.kind).toBe("idle");
      expect(lifecycle.finishRecovery(pending)).toBe("stale");
    },
  );

  test("a reset invalidates recovery ownership and its deferred eviction", () => {
    const lifecycle = new TurnLifecycle();
    const stale = lifecycle.beginRecovery();
    if (!stale) throw new Error("Missing recovery owner");
    expect(lifecycle.requestIdleEviction()).toBe(false);
    lifecycle.reset();
    const owner = lifecycle.beginRecovery();
    if (!owner) throw new Error("Missing replacement owner");
    const options = {
      origin: "approval_recovery",
      workingDirectory: "/project",
    } as const;
    expect(() =>
      lifecycle.begin({ ...options, recoveryOwner: stale }),
    ).toThrow();
    expect(lifecycle.finishRecovery(stale)).toBe("stale");
    const active = lifecycle.begin({ ...options, recoveryOwner: owner });
    expect(lifecycle.finishRecovery(owner)).toBe("stale");
    expect(lifecycle.beginRecovery()).toBeNull();
    expect(lifecycle.isCurrent(active)).toBe(true);
    expect(lifecycle.requestIdleEviction()).toBe(false);
    lifecycle.finish(active, "end_turn");
    expect(lifecycle.requestIdleEviction()).toBe(true);
  });

  test("finishes a lease exactly once", () => {
    const lifecycle = new TurnLifecycle(() => "lease-1");
    const lease = lifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/worktree",
    });

    expect(lifecycle.finish(lease, "end_turn").finished).toBe(true);
    expect(lifecycle.finish(lease, "error").finished).toBe(false);
    expect(lifecycle.kind).toBe("idle");
    expect(lifecycle.lastStopReason).toBe("end_turn");
  });

  test("rejects overlapping active turn ownership", () => {
    const lifecycle = new TurnLifecycle(() => "lease-1");
    lifecycle.begin({
      origin: "message",
      workingDirectory: "/tmp/worktree",
    });

    expect(() =>
      lifecycle.begin({
        origin: "message",
        workingDirectory: "/tmp/other",
      }),
    ).toThrow("Cannot begin a turn while lifecycle is active");
  });

  test("a turn atomically takes ownership from a tracked command", () => {
    const lifecycle = new TurnLifecycle(() => "lease-1");

    expect(lifecycle.startCommand()).toBe(true);
    expect(lifecycle.kind).toBe("command");
    expect(lifecycle.loopStatus).toBe("EXECUTING_COMMAND");
    expect(() =>
      lifecycle.begin({
        origin: "message",
        workingDirectory: "/tmp/worktree",
      }),
    ).not.toThrow();
    expect(lifecycle.startCommand()).toBe(false);
  });
});
