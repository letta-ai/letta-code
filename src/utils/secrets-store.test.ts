import { afterEach, expect, jest, test } from "bun:test";
import { PermissionDeniedError } from "@letta-ai/letta-client/core/error";
import {
  __testOverrideSecretsBackend,
  __testSeedSecretsCache,
  __testSetSecretsMaxAgeMs,
  clearSecretsCache,
  ensureSecretsLoaded,
  initSecretsFromServer,
  loadSecrets,
  refreshAndListSecrets,
} from "./secrets-store";

const AGENT_ID = "agent-secrets-store";
const denied = new PermissionDeniedError(
  403,
  undefined,
  "Agent secrets can only be decrypted by cloud sandbox keys, computer-link keys, OAuth, or web sessions.",
  new Headers(),
);

function overrideListSecrets(
  listAgentSecrets: () => Promise<Array<{ key: string; value: string }>>,
): void {
  __testOverrideSecretsBackend({
    capabilities: { serverSecrets: true },
    listAgentSecrets,
    updateAgent: async () => ({}),
  });
}

afterEach(() => {
  jest.useRealTimers();
  __testOverrideSecretsBackend(null);
  __testSetSecretsMaxAgeMs(null);
  clearSecretsCache(AGENT_ID);
});

test.each([
  { name: "SDK PermissionDeniedError", error: denied },
  { name: "HTTP status 403", error: { status: 403 } },
])("routine loads cache an empty vault on $name", async ({ error }) => {
  overrideListSecrets(async () => {
    throw error;
  });
  __testSeedSecretsCache(AGENT_ID, { SECRET: "previously-cached" });
  await initSecretsFromServer(AGENT_ID);
  expect(loadSecrets(AGENT_ID)).toEqual({});

  clearSecretsCache(AGENT_ID);
  await ensureSecretsLoaded(AGENT_ID);
  overrideListSecrets(async () => [
    { key: "SECRET", value: "newly-available" },
  ]);
  await ensureSecretsLoaded(AGENT_ID);
  expect(loadSecrets(AGENT_ID)).toEqual({});
});

test("explicit listing surfaces the original 403 with a cached vault", async () => {
  overrideListSecrets(async () => {
    throw denied;
  });
  await initSecretsFromServer(AGENT_ID);

  await expect(refreshAndListSecrets(AGENT_ID)).rejects.toBe(denied);
});

test("HTTP 500 propagates on initial load and preserves a stale cache during refresh", async () => {
  const unavailable = Object.assign(new Error("Vault unavailable"), {
    status: 500,
  });
  overrideListSecrets(async () => {
    throw unavailable;
  });

  await expect(initSecretsFromServer(AGENT_ID)).rejects.toBe(unavailable);
  await expect(ensureSecretsLoaded(AGENT_ID)).rejects.toBe(unavailable);

  const cached = { SECRET: "previously-cached" };
  __testSeedSecretsCache(AGENT_ID, cached);
  __testSetSecretsMaxAgeMs(0);
  await ensureSecretsLoaded(AGENT_ID);
  expect(loadSecrets(AGENT_ID)).toEqual(cached);
});

test("a timed-out stale refresh keeps cached secrets and allows a fresh attempt", async () => {
  jest.useFakeTimers();
  const cached = { SECRET: "previously-cached" };
  __testSeedSecretsCache(AGENT_ID, cached);
  __testSetSecretsMaxAgeMs(0);
  const stalled =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  overrideListSecrets(() => stalled.promise);

  const refresh = ensureSecretsLoaded(AGENT_ID);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(5_000);
  await refresh;
  expect(loadSecrets(AGENT_ID)).toEqual(cached);

  overrideListSecrets(async () => [{ key: "SECRET", value: "refreshed" }]);
  await ensureSecretsLoaded(AGENT_ID);
  expect(jest.getTimerCount()).toBe(0);
  stalled.resolve([{ key: "SECRET", value: "late" }]);
  await stalled.promise;
  expect(loadSecrets(AGENT_ID)).toEqual({ SECRET: "refreshed" });
});

test("a cold vault read rejects at the deadline and handles a later backend rejection", async () => {
  jest.useFakeTimers();
  const stalled =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  overrideListSecrets(() => stalled.promise);

  const load = ensureSecretsLoaded(AGENT_ID);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(5_000);
  await expect(load).rejects.toThrow(
    "Loading agent secrets timed out after 5000ms",
  );
  expect(loadSecrets(AGENT_ID)).toEqual({});

  jest.useRealTimers();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    stalled.reject(new Error("Backend request timed out"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("initial vault load is bounded without retries and keeps cached secrets on timeout", async () => {
  jest.useFakeTimers();
  const cached = { SECRET: "previously-cached" };
  __testSeedSecretsCache(AGENT_ID, cached);
  const requests: unknown[] = [];
  const stalled =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  __testOverrideSecretsBackend({
    capabilities: { serverSecrets: true },
    listAgentSecrets: (_agentId, options) => {
      requests.push(options);
      return stalled.promise;
    },
    updateAgent: async () => ({}),
  });

  const load = initSecretsFromServer(AGENT_ID);
  expect(requests).toEqual([{ timeoutMs: 5_000, maxRetries: 0 }]);
  expect(jest.getTimerCount()).toBe(1);
  jest.advanceTimersByTime(5_000);
  await expect(load).rejects.toThrow(
    "Loading agent secrets timed out after 5000ms",
  );
  expect(loadSecrets(AGENT_ID)).toEqual(cached);
  stalled.resolve([]);
});
