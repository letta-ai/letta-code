import { expect, test } from "bun:test";
import { ApiRequestError } from "@/backend/api/request";
import { getOrCreateScopedRuntime } from "./conversation-runtime";
import { createRuntime } from "./lifecycle";
import { acquireRecoveryClaim, recoveryRetryDelay } from "./recovery-ownership";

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
