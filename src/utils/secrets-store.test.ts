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
  setSecretOnServer,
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

test("a read started before invalidation cannot replace a newer vault", async () => {
  const previous =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  overrideListSecrets(() => previous.promise);
  const pending = ensureSecretsLoaded(AGENT_ID);
  clearSecretsCache(AGENT_ID);
  overrideListSecrets(async () => [{ key: "SECRET", value: "replacement" }]);
  await ensureSecretsLoaded(AGENT_ID);
  previous.resolve([{ key: "SECRET", value: "outdated" }]);
  await pending;
  expect(loadSecrets(AGENT_ID)).toEqual({ SECRET: "replacement" });
});

test("a pending refresh cannot undo a successful overwrite", async () => {
  const previous =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  overrideListSecrets(() => previous.promise);
  __testSeedSecretsCache(AGENT_ID, { SECRET: "initial" });
  const pending = initSecretsFromServer(AGENT_ID);
  overrideListSecrets(async () => [{ key: "SECRET", value: "initial" }]);
  await setSecretOnServer("SECRET", "replacement", AGENT_ID);
  previous.resolve([{ key: "SECRET", value: "initial" }]);
  await pending;
  expect(loadSecrets(AGENT_ID)).toEqual({ SECRET: "replacement" });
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

test("backgroundIfCached returns immediately on stale cache, coalesces refreshes, and still awaits when cold", async () => {
  const coldDeferred =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  let fetches = 0;
  overrideListSecrets(() => {
    fetches += 1;
    return coldDeferred.promise;
  });

  let coldSettled = false;
  const coldLoad = ensureSecretsLoaded(AGENT_ID, {
    backgroundIfCached: true,
  }).then(() => {
    coldSettled = true;
  });
  await Promise.resolve();
  expect(coldSettled).toBe(false);
  coldDeferred.resolve([{ key: "SECRET", value: "initial" }]);
  await coldLoad;
  expect(loadSecrets(AGENT_ID)).toEqual({ SECRET: "initial" });

  __testSetSecretsMaxAgeMs(0);
  const staleDeferred =
    Promise.withResolvers<Array<{ key: string; value: string }>>();
  overrideListSecrets(() => {
    fetches += 1;
    return staleDeferred.promise;
  });

  await ensureSecretsLoaded(AGENT_ID, { backgroundIfCached: true });
  await ensureSecretsLoaded(AGENT_ID, { backgroundIfCached: true });
  expect(fetches).toBe(2);
  expect(loadSecrets(AGENT_ID)).toEqual({ SECRET: "initial" });

  let blockingSettled = false;
  const blocking = ensureSecretsLoaded(AGENT_ID).then(() => {
    blockingSettled = true;
  });
  await Promise.resolve();
  expect(blockingSettled).toBe(false);

  staleDeferred.resolve([{ key: "SECRET", value: "refreshed" }]);
  await blocking;
  expect(fetches).toBe(2);
  expect(loadSecrets(AGENT_ID)).toEqual({ SECRET: "refreshed" });
});

test("refreshes near expiry and never serves an expired capability during an outage", async () => {
  jest.useFakeTimers();
  __testSetSecretsMaxAgeMs(600_000);
  const provider = {
    key: "OPENAI_API_KEY",
    value: "letta_proxy_first",
    base_url_env: "OPENAI_BASE_URL",
    base_url: "https://api.example.com/v1/credentials/openai/v1",
    expires_at: new Date(Date.now() + 300_000).toISOString(),
  };
  const plain = { key: "PLAIN", value: "plain-value" };
  overrideListSecrets(async () => [provider, plain]);
  expect(await refreshAndListSecrets(AGENT_ID)).toEqual([provider, plain]);
  const replacement = {
    ...provider,
    value: "letta_proxy_second",
    expires_at: new Date(Date.now() + 540_000).toISOString(),
  };
  overrideListSecrets(async () => [replacement, plain]);
  jest.advanceTimersByTime(239_000);
  await ensureSecretsLoaded(AGENT_ID);
  expect(loadSecrets(AGENT_ID).OPENAI_API_KEY).toBe(provider.value);
  jest.advanceTimersByTime(1000);
  await ensureSecretsLoaded(AGENT_ID);
  expect(loadSecrets(AGENT_ID)).toEqual({
    OPENAI_API_KEY: replacement.value,
    PLAIN: plain.value,
  });
  overrideListSecrets(async () => {
    throw new Error("offline");
  });
  jest.advanceTimersByTime(300_000);
  await ensureSecretsLoaded(AGENT_ID);
  expect(loadSecrets(AGENT_ID)).toEqual({ PLAIN: plain.value });
});
