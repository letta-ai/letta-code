import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  __testOverrideSecretsBackend,
  clearSecretsCache,
  loadSecrets,
} from "@/utils/secrets-store";
import { __listenClientTestUtils } from "@/websocket/listen-client";
import {
  __testSetFreshnessMs,
  ensureSecretsHydratedForAgent,
  invalidateSecretsCacheForAgent,
} from "@/websocket/listener/secrets-sync";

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
    __testSetFreshnessMs(500);
    clearSecretsCache("agent-listener-secret");
  });

  afterEach(() => {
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

    invalidateSecretsCacheForAgent(listener, "agent-listener-secret");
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
});
