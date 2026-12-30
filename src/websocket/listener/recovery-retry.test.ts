import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiRequestError } from "@/backend/api/request";
import { turnRuleDirectory } from "@/test-utils/listener-journal";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createInterruptedTurnStore } from "./interrupted-turn-record";
import { createRuntime } from "./lifecycle";
import { recoverRecordedTurns } from "./recover-recorded-turn";
import {
  acquireRecoveryClaim,
  finishRecoveryRetries,
  recoveryRetryCount,
  recoveryRetryDelay,
} from "./recovery-ownership";
import { setActiveRuntime } from "./runtime";
import { createRecoveryScheduler } from "./scoped-recovery.test-helpers";

test("owner mismatch backs off, stops after five refused passes, and resets", async () => {
  const listener = createRuntime();
  listener.connectionId = "conn-test";
  listener.connectionGeneration = "first";
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  const refuse = () =>
    acquireRecoveryClaim(runtime, undefined, {
      request: async () => {
        throw new ApiRequestError(
          "refused",
          409,
          '{"detail":"owner_mismatch"}',
        );
      },
    });
  for (const delay of [5000, 10000, 20000, 40000, Infinity]) {
    expect(await refuse()).toBeNull();
    expect(await refuse()).toBeNull();
    expect(recoveryRetryDelay(listener, runtime.key, 5000)).toBe(delay);
  }
  listener.connectionGeneration = "second";
  expect(recoveryRetryDelay(listener, runtime.key, 5000)).toBe(5000);
  await refuse();
  expect(recoveryRetryDelay(listener, runtime.key, 5000)).toBe(5000);
  await acquireRecoveryClaim(runtime, undefined, {
    request: async () => {
      throw new ApiRequestError("unavailable", 503, "{}");
    },
  });
  expect(recoveryRetryDelay(listener, runtime.key, 5000)).toBe(5000);
  const claim = await acquireRecoveryClaim(runtime, undefined, {
    request: async () => ({
      token: "test",
      fence: 1,
      expires_at: Date.now() + 15000,
    }),
    schedule: () => undefined,
  });
  expect(claim).not.toBeNull();
  claim?.abandon();
  await refuse();
  expect(recoveryRetryDelay(listener, runtime.key, 5000)).toBe(10000);
  finishRecoveryRetries(listener, runtime.key);
  await refuse();
  expect(recoveryRetryDelay(listener, runtime.key, 5000)).toBe(5000);
});

test("a neighboring successful claim and a stale refusal cannot change scoped backoff", async () => {
  const listener = createRuntime();
  listener.connectionId = "conn-shared";
  listener.connectionGeneration = "first";
  const a = getOrCreateScopedRuntime(listener, "agent", "A");
  const b = getOrCreateScopedRuntime(listener, "agent", "B");
  const mismatch = () =>
    new ApiRequestError("refused", 409, '{"detail":"owner_mismatch"}');
  for (const delay of [5, 10, 20, 40, Infinity]) {
    await acquireRecoveryClaim(a, undefined, {
      request: async () => {
        throw mismatch();
      },
    });
    const owned = await acquireRecoveryClaim(b, undefined, {
      request: async () => ({
        token: "claim",
        fence: 1,
        expires_at: Date.now() + 15000,
      }),
      schedule: () => undefined,
    });
    owned?.abandon();
    expect(recoveryRetryDelay(listener, b.key, 5)).toBe(5);
    expect(recoveryRetryDelay(listener, a.key, 5)).toBe(delay);
  }
  let reject!: (e: Error) => void;
  const late = acquireRecoveryClaim(a, undefined, {
    request: () =>
      new Promise((_resolve, r) => {
        reject = r;
      }),
  });
  listener.connectionGeneration = "second";
  reject(mismatch());
  await late;
  expect(recoveryRetryDelay(listener, a.key, 5)).toBe(5);
});

test("a grant followed by failed completion consumes the same budget as a refusal", async () => {
  const listener = createRuntime();
  listener.connectionId = "conn-owner";
  listener.connectionGeneration = "first";
  const runtime = getOrCreateScopedRuntime(listener, "agent-1", "conv-1");
  for (const delay of [5, 10, 20, 40, Infinity]) {
    const claim = await acquireRecoveryClaim(runtime, undefined, {
      request: async (_, body) =>
        body.action === "acquire"
          ? { token: "test", fence: 1, expires_at: Date.now() + 15000 }
          : { completed: false },
      schedule: () => undefined,
    });
    expect(await claim?.complete()).toBe(false);
    expect(recoveryRetryDelay(listener, runtime.key, 5, claim)).toBe(delay);
  }
});

test("recorded completion stops after five grants and resumes on reconnect", async () => {
  const directory = mkdtempSync(join(tmpdir(), "recorded-retry-"));
  const store = createInterruptedTurnStore(turnRuleDirectory(directory));
  const listener = createRuntime();
  listener.connectionId = "conn-owner";
  listener.connectionGeneration = "first";
  const scope = { agentId: "agent-1", conversationId: "conv-1" };
  const runtime = getOrCreateScopedRuntime(
    listener,
    scope.agentId,
    scope.conversationId,
  );
  setActiveRuntime(listener);
  const retries = createRecoveryScheduler();
  let grants = 0;
  let completed = false;
  const recover = () =>
    recoverRecordedTurns(
      listener,
      {
        store,
        scheduleRetry: retries.scheduleRetry,
        canRecover: async () => true,
        acquireClaim: (owner, lost) =>
          acquireRecoveryClaim(owner, lost, {
            request: async (_, body) =>
              body.action === "acquire"
                ? {
                    token: "test",
                    fence: ++grants,
                    expires_at: Date.now() + 15000,
                  }
                : { completed },
          }),
      },
      scope,
    );
  try {
    store.write({
      ...scope,
      runId: "run-1",
      toolCallIds: [],
      results: [],
      requestOtid: "request-1",
      workingDirectory: "/project",
      recoveryClaimCompletion: {
        lineageId: "lineage-1",
        state: "pending",
        effectRevision: "revision-1",
      },
    });
    await recover();
    for (const [index, delay] of [5000, 10000, 20000, 40000].entries()) {
      await recover();
      expect(grants).toBe(index + 1);
      expect(retries.delays).toEqual([delay]);
      await retries.runNext();
      expect(grants).toBe(index + 2);
    }
    expect(retries.delays).toEqual([]);
    await recover();
    expect(grants).toBe(5);
    expect(
      store.read(scope.agentId, scope.conversationId)?.recoveryClaimCompletion
        ?.state,
    ).toBe("pending");
    listener.connectionGeneration = "second";
    await recover();
    expect(recoveryRetryCount(listener, runtime.key)).toBe(1);
    completed = true;
    expect(retries.delays).toEqual([5000]);
    await retries.runNext();
    expect(retries.delays).toEqual([]);
    expect(grants).toBe(7);
    expect(store.read(scope.agentId, scope.conversationId)).toBeNull();
    expect(recoveryRetryCount(listener, runtime.key)).toBe(0);
  } finally {
    listener.intentionallyClosed = true;
    setActiveRuntime(null);
    rmSync(directory, { recursive: true, force: true });
  }
});
