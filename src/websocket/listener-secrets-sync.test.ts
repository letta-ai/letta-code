import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  test,
} from "bun:test";
import { resolveSecretEnvFromCommand } from "@/tools/secret-substitution";
import {
  __testOverrideSecretsBackend,
  __testSeedSecretsCache,
  clearSecretsCache,
  linkSecretsVault,
  loadSecrets,
} from "@/utils/secrets-store";
import { __listenClientTestUtils } from "@/websocket/listen-client";
import {
  __testSetFreshnessMs,
  ensureSecretsHydratedForAgent,
  invalidateSecretsCacheForAgent,
} from "@/websocket/listener/secrets-sync";
import {
  __listenerWarmupTestUtils,
  ensureListenerWarmStateForTurn,
  scheduleListenerWarmupsAfterSync,
} from "@/websocket/listener/warmup";

const retrieveMock = mock((_agentId: string) =>
  Promise.resolve({ secrets: [] as Array<{ key: string; value: string }> }),
);

describe("listener secrets sync", () => {
  beforeEach(() => {
    retrieveMock.mockReset();
    retrieveMock.mockResolvedValue({ secrets: [] });
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async (agentId) =>
        (await retrieveMock(agentId)).secrets,
      updateAgent: async () => ({}),
    });
    clearSecretsCache("agent-listener-secret");
  });

  afterEach(() => {
    jest.useRealTimers();
    __listenerWarmupTestUtils.resetWarmupDepsForTests();
    __testOverrideSecretsBackend(null);
    __testSetFreshnessMs(null);
    clearSecretsCache("agent-listener-secret");
    clearSecretsCache("agent-other-secret");
  });

  test("coalesces concurrent refreshes for the same agent", async () => {
    let resolveRetrieve:
      | ((value: { secrets: Array<{ key: string; value: string }> }) => void)
      | undefined;
    retrieveMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRetrieve = resolve;
        }),
    );
    const listener = __listenClientTestUtils.createListenerRuntime();

    const first = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
    );
    const second = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
    );

    for (let i = 0; i < 10 && !resolveRetrieve; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(resolveRetrieve).toBeDefined();
    resolveRetrieve?.({
      secrets: [{ key: "WS_SECRET_TOKEN", value: "coalesced" }],
    });
    await Promise.all([first, second]);

    expect(retrieveMock).toHaveBeenCalledTimes(1);
    expect(loadSecrets("agent-listener-secret")).toEqual({
      WS_SECRET_TOKEN: "coalesced",
    });
  });

  test("invalidation during in-flight refresh forces a follow-up fetch", async () => {
    let resolveFirst:
      | ((value: { secrets: Array<{ key: string; value: string }> }) => void)
      | undefined;
    retrieveMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        secrets: [{ key: "WS_SECRET_TOKEN", value: "updated" }],
      });
    const listener = __listenClientTestUtils.createListenerRuntime();

    const first = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
    );
    for (let i = 0; i < 10 && !resolveFirst; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(resolveFirst).toBeDefined();

    linkSecretsVault("conv-refreshing", "agent-listener-secret");
    invalidateSecretsCacheForAgent(listener, "conv-refreshing");
    const second = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
    );

    resolveFirst?.({
      secrets: [{ key: "WS_SECRET_TOKEN", value: "stale" }],
    });
    await Promise.all([first, second]);

    expect(retrieveMock).toHaveBeenCalledTimes(2);
    expect(loadSecrets("agent-listener-secret")).toEqual({
      WS_SECRET_TOKEN: "updated",
    });
  });

  test("invalidation reaches a linked shell before the next turn", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    const agentId = "agent-listener-secret";
    const child = "conv-linked-shell";
    linkSecretsVault(child, agentId);
    retrieveMock
      .mockResolvedValueOnce({
        secrets: [{ key: "TOKEN", value: "initial" }],
      })
      .mockResolvedValueOnce({
        secrets: [{ key: "TOKEN", value: "rotated" }],
      });
    await ensureSecretsHydratedForAgent(listener, agentId);
    invalidateSecretsCacheForAgent(listener, agentId);
    expect(await resolveSecretEnvFromCommand("$TOKEN", child)).toEqual({
      TOKEN: "rotated",
    });
  });

  test("a failed invalidation refresh cannot revive the old value or skip the next read", async () => {
    const listener = __listenClientTestUtils.createListenerRuntime();
    const agentId = "agent-listener-secret";
    retrieveMock
      .mockResolvedValueOnce({
        secrets: [{ key: "TOKEN", value: "initial" }],
      })
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({
        secrets: [{ key: "TOKEN", value: "rotated" }],
      });
    await ensureSecretsHydratedForAgent(listener, agentId);
    invalidateSecretsCacheForAgent(listener, agentId);
    await ensureSecretsHydratedForAgent(listener, agentId);
    expect(loadSecrets(agentId)).toEqual({});
    await ensureSecretsHydratedForAgent(listener, agentId);
    expect(loadSecrets(agentId)).toEqual({ TOKEN: "rotated" });
  });

  test("approval reuse: same-turn call after preflight hits cache", async () => {
    retrieveMock.mockResolvedValueOnce({
      secrets: [{ key: "WS_SECRET_TOKEN", value: "preflight" }],
    });
    const listener = __listenClientTestUtils.createListenerRuntime();

    await ensureSecretsHydratedForAgent(listener, "agent-listener-secret");

    await ensureSecretsHydratedForAgent(listener, "agent-listener-secret");

    expect(retrieveMock).toHaveBeenCalledTimes(1);
    expect(loadSecrets("agent-listener-secret")).toEqual({
      WS_SECRET_TOKEN: "preflight",
    });
  });

  test("a hung vault refresh releases the turn at the deadline with cached secrets", async () => {
    const cached = { WS_SECRET_TOKEN: "cached" };
    __testSeedSecretsCache("agent-listener-secret", cached);
    const stalled = Promise.withResolvers<{
      secrets: Array<{ key: string; value: string }>;
    }>();
    retrieveMock.mockImplementationOnce(() => stalled.promise);
    const listener = __listenClientTestUtils.createListenerRuntime();

    jest.useFakeTimers();
    const hydration = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
    );
    for (let i = 0; i < 10 && jest.getTimerCount() === 0; i += 1) {
      await Promise.resolve();
    }
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(5_000);
    await hydration;

    expect(loadSecrets("agent-listener-secret")).toEqual(cached);
    expect(
      listener.secretsHydrationFreshnessByAgent.has("agent-listener-secret"),
    ).toBe(false);
    stalled.resolve({ secrets: [] });
  });

  test("turn warmup refreshes stale cached secrets in the background without blocking", async () => {
    retrieveMock.mockResolvedValueOnce({
      secrets: [{ key: "WS_SECRET_TOKEN", value: "initial" }],
    });
    const listener = __listenClientTestUtils.createListenerRuntime();
    await ensureSecretsHydratedForAgent(listener, "agent-listener-secret");

    __testSetFreshnessMs(0);
    const stalled = Promise.withResolvers<{
      secrets: Array<{ key: string; value: string }>;
    }>();
    retrieveMock.mockImplementationOnce(() => stalled.promise);

    __listenerWarmupTestUtils.setWarmupDepsForTests({
      ensureMemfsSyncedForAgent: async () => false,
      fetchListenerAgentMetadata: async () => ({
        name: "Test Agent",
        description: null,
        lastRunAt: null,
      }),
    });

    const metadata = await ensureListenerWarmStateForTurn(listener, {
      agentId: "agent-listener-secret",
      conversationId: "conv-1",
    });

    expect(metadata).toEqual({
      name: "Test Agent",
      description: null,
      lastRunAt: null,
    });
    expect(loadSecrets("agent-listener-secret")).toEqual({
      WS_SECRET_TOKEN: "initial",
    });
    expect(retrieveMock).toHaveBeenCalledTimes(2);
    expect(listener.secretsHydrationByAgent.has("agent-listener-secret")).toBe(
      true,
    );

    await ensureListenerWarmStateForTurn(listener, {
      agentId: "agent-listener-secret",
      conversationId: "conv-2",
    });
    expect(retrieveMock).toHaveBeenCalledTimes(2);

    const shell = resolveSecretEnvFromCommand(
      "$WS_SECRET_TOKEN",
      "agent-listener-secret",
    );
    const blocking = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
    );
    let blockingSettled = false;
    void blocking.then(() => {
      blockingSettled = true;
    });
    await Promise.resolve();
    expect(blockingSettled).toBe(false);

    stalled.resolve({
      secrets: [{ key: "WS_SECRET_TOKEN", value: "refreshed" }],
    });
    await blocking;
    expect(await shell).toEqual({ WS_SECRET_TOKEN: "refreshed" });

    expect(retrieveMock).toHaveBeenCalledTimes(2);
    expect(loadSecrets("agent-listener-secret")).toEqual({
      WS_SECRET_TOKEN: "refreshed",
    });
  });

  test("scheduleListenerWarmupsAfterSync pre-warms agent secrets", async () => {
    const hydrated: string[] = [];
    __listenerWarmupTestUtils.setWarmupDepsForTests({
      ensureSecretsHydratedForAgent: async (_listener, agentId) => {
        hydrated.push(agentId);
      },
      fetchListenerAgentMetadata: async () => ({
        name: "Test Agent",
        description: null,
        lastRunAt: null,
      }),
    });
    const listener = __listenClientTestUtils.createListenerRuntime();

    scheduleListenerWarmupsAfterSync(listener, {
      agentId: "agent-listener-secret",
      conversationId: "conv-1",
    });

    expect(hydrated).toEqual(["agent-listener-secret"]);
  });

  test("backgroundIfCached still awaits on a cold cache or dirty invalidation", async () => {
    const coldDeferred = Promise.withResolvers<{
      secrets: Array<{ key: string; value: string }>;
    }>();
    const dirtyDeferred = Promise.withResolvers<{
      secrets: Array<{ key: string; value: string }>;
    }>();
    retrieveMock
      .mockImplementationOnce(() => coldDeferred.promise)
      .mockImplementationOnce(() => dirtyDeferred.promise);
    const listener = __listenClientTestUtils.createListenerRuntime();

    let coldSettled = false;
    const coldLoad = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
      { backgroundIfCached: true },
    ).then(() => {
      coldSettled = true;
    });
    await Promise.resolve();
    expect(coldSettled).toBe(false);

    coldDeferred.resolve({
      secrets: [{ key: "WS_SECRET_TOKEN", value: "cold" }],
    });
    await coldLoad;
    expect(loadSecrets("agent-listener-secret")).toEqual({
      WS_SECRET_TOKEN: "cold",
    });

    invalidateSecretsCacheForAgent(listener, "agent-listener-secret");
    let dirtySettled = false;
    const dirtyLoad = ensureSecretsHydratedForAgent(
      listener,
      "agent-listener-secret",
      { backgroundIfCached: true },
    ).then(() => {
      dirtySettled = true;
    });
    await Promise.resolve();
    expect(dirtySettled).toBe(false);

    dirtyDeferred.resolve({
      secrets: [{ key: "WS_SECRET_TOKEN", value: "rotated" }],
    });
    await dirtyLoad;
    expect(retrieveMock).toHaveBeenCalledTimes(2);
    expect(loadSecrets("agent-listener-secret")).toEqual({
      WS_SECRET_TOKEN: "rotated",
    });
  });
});
