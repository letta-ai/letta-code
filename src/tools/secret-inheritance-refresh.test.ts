import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { __testSetBackend, type Backend } from "@/backend";
import { runWithRuntimeContext } from "@/runtime-context";
import { resolveSecretEnvFromCommand } from "@/tools/secret-substitution";
import {
  __testOverrideSecretsBackend,
  __testSetSecretsMaxAgeMs,
  clearSecretsCache,
  ensureSecretsLoaded,
  loadSecrets,
} from "@/utils/secrets-store";

const CHILD = "agent-secret-refresh-child";
const PARENT = "agent-secret-refresh-parent";

describe("inherited secrets refresh", () => {
  let parentVault: Record<string, string>;
  let fetches: string[];
  let failFetch: boolean;

  beforeEach(() => {
    parentVault = { OLD_SECRET: "old-secret-value" };
    fetches = [];
    failFetch = false;
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async (agentId) => {
        fetches.push(agentId);
        if (failFetch) throw new Error("vault unavailable");
        const vault = agentId === PARENT ? parentVault : {};
        return Object.entries(vault).map(([key, value]) => ({ key, value }));
      },
      updateAgent: async () => ({}),
    });
    __testSetBackend({
      retrieveAgent: async (agentId: string) =>
        agentId === CHILD
          ? { tags: ["role:subagent", `parent:${PARENT}`] }
          : { tags: [] },
    } as unknown as Backend);
  });

  afterEach(() => {
    __testOverrideSecretsBackend(null);
    __testSetBackend(null);
    __testSetSecretsMaxAgeMs(null);
    clearSecretsCache(CHILD);
    clearSecretsCache(PARENT);
  });

  function asSubagent<T>(fn: () => T): T {
    return runWithRuntimeContext(
      {
        agentId: CHILD,
        executionSettings: {
          allowed_tools: [],
          disallowed_tools: [],
          disable_memory_guard: false,
          agent_role: "subagent",
          parent_agent_id: PARENT,
        },
      },
      fn,
    );
  }

  test("a secret added to the parent later resolves after the entry goes stale", async () => {
    const command = 'echo "$OLD_SECRET" "$NEW_SECRET"';
    const first = await asSubagent(() =>
      resolveSecretEnvFromCommand(command, CHILD),
    );
    expect(first).toEqual({ OLD_SECRET: "old-secret-value" });

    parentVault.NEW_SECRET = "new-secret-value";

    const cached = await asSubagent(() =>
      resolveSecretEnvFromCommand(command, CHILD),
    );
    expect(cached.NEW_SECRET).toBeUndefined();

    __testSetSecretsMaxAgeMs(0);
    const refreshed = await asSubagent(() =>
      resolveSecretEnvFromCommand(command, CHILD),
    );
    expect(refreshed).toEqual({
      OLD_SECRET: "old-secret-value",
      NEW_SECRET: "new-secret-value",
    });
  });

  test("a failed refresh keeps the previously loaded secrets", async () => {
    await ensureSecretsLoaded(PARENT);
    failFetch = true;
    __testSetSecretsMaxAgeMs(0);
    await ensureSecretsLoaded(PARENT);
    expect(loadSecrets(PARENT)).toEqual({ OLD_SECRET: "old-secret-value" });
  });

  test("concurrent stale lookups share one fetch", async () => {
    await ensureSecretsLoaded(PARENT);
    fetches = [];
    __testSetSecretsMaxAgeMs(0);
    await Promise.all([
      ensureSecretsLoaded(PARENT),
      ensureSecretsLoaded(PARENT),
    ]);
    expect(fetches).toEqual([PARENT]);
  });
});
