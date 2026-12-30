import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { __testSetBackend, type Backend } from "@/backend";
import { listAvailableSecretNames } from "@/reminders/engine";
import { createSharedReminderState } from "@/reminders/state";
import { buildVariablesInfoReminder } from "@/reminders/variables";
import { runWithRuntimeContext } from "@/runtime-context";
import { buildExternalWorkerLaunchEnv } from "@/tools/impl/external-coding-agent";
import { createScriptToolScope } from "@/tools/script-tool-scope";
import {
  resolveSecretEnvFromCommand,
  resolveShellEnvironment,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import {
  __testOverrideSecretsBackend,
  __testSeedSecretsCache,
  __testSetSecretsMaxAgeMs,
  clearSecretsCache,
  ensureSecretsLoaded,
  loadSecrets,
} from "@/utils/secrets-store";
import { __testOverrideVariablesBackend } from "@/utils/variables-store";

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
      capabilities: { serverSideToolManagement: false },
      retrieveAgent: async (agentId: string) =>
        agentId === CHILD
          ? { tags: ["role:subagent", `parent:${PARENT}`] }
          : { tags: [] },
    } as unknown as Backend);
  });

  afterEach(() => {
    __testOverrideSecretsBackend(null);
    __testOverrideVariablesBackend(null);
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

  test("shells, workers and scripts inject a provider URL without redacting it", async () => {
    const key = "OPENAI_API_KEY";
    const value = "letta_proxy_example";
    const base_url = "https://api.example.com/v1/credentials/openai/v1";
    const base_url_env = "OPENAI_BASE_URL";
    const plain = { key: "SERVICE_TOKEN", value: "plain-value" };
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: async (id) =>
        id === PARENT
          ? [
              {
                key,
                value,
                base_url,
                base_url_env,
                expires_at: new Date(Date.now() + 300_000).toISOString(),
              },
              plain,
            ]
          : [],
      updateAgent: async () => ({}),
    });
    __testOverrideVariablesBackend({
      retrieveAgent: async () => ({
        variables: [{ key: base_url_env, value: "https://stale.example.com" }],
      }),
    });
    const shell = await asSubagent(() =>
      resolveShellEnvironment("run $OPENAI_API_KEY $OPENAI_BASE_URL", CHILD),
    );
    expect(shell.secretEnv).toEqual({ [key]: value });
    expect(shell.variableEnv[base_url_env]).toBe(base_url);
    const worker = await buildExternalWorkerLaunchEnv(
      { parentAgentId: PARENT },
      { env: { OPENAI_BASE_URL: "https://stale.example.com" } },
    );
    expect(worker.env[key]).toBe(value);
    expect(worker.env[base_url_env]).toBe(base_url);
    expect(worker.env.SERVICE_TOKEN).toBe(plain.value);
    const script = await createScriptToolScope(PARENT);
    try {
      expect(script.env[key]).toBe(value);
      expect(script.env[base_url_env]).toBe(base_url);
      expect(script.env.SERVICE_TOKEN).toBe(plain.value);
    } finally {
      await script.cleanup();
    }
    for (const secrets of [
      shell.secretEnv,
      worker.secretEnv,
      loadSecrets(PARENT),
    ]) {
      const output = scrubSecretsFromString(`${value} ${base_url}`, secrets);
      expect(output).not.toContain(value);
      expect(output).toContain(base_url);
    }
  });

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

  test("a shell reference refreshes its own expired value before substitution", async () => {
    await ensureSecretsLoaded(PARENT);
    parentVault.OLD_SECRET = "replacement";
    __testSetSecretsMaxAgeMs(0);
    expect(
      await resolveSecretEnvFromCommand(["print", "$OLD_SECRET"], PARENT),
    ).toEqual({
      OLD_SECRET: "replacement",
    });
  });

  test("a failed refresh keeps the previously loaded secrets", async () => {
    await ensureSecretsLoaded(PARENT);
    failFetch = true;
    __testSetSecretsMaxAgeMs(0);
    await ensureSecretsLoaded(PARENT);
    expect(loadSecrets(PARENT)).toEqual({ OLD_SECRET: "old-secret-value" });
  });

  test("a shell uses the cached value on a transient failure and retries on its next command", async () => {
    jest.useFakeTimers();
    try {
      await ensureSecretsLoaded(PARENT);
      jest.advanceTimersByTime(60_000);
      failFetch = true;
      expect(await resolveSecretEnvFromCommand("$OLD_SECRET", PARENT)).toEqual({
        OLD_SECRET: "old-secret-value",
      });
      failFetch = false;
      parentVault.OLD_SECRET = "replacement";
      expect(await resolveSecretEnvFromCommand("$OLD_SECRET", PARENT)).toEqual({
        OLD_SECRET: "replacement",
      });
    } finally {
      jest.useRealTimers();
    }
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

  test("listAvailableSecretNames does not block on a stale parent secrets refresh", async () => {
    __testSeedSecretsCache(CHILD, { CHILD_SECRET: "child-value" });
    __testSeedSecretsCache(PARENT, { OLD_SECRET: "old-secret-value" });
    __testSetSecretsMaxAgeMs(0);

    const stalled =
      Promise.withResolvers<Array<{ key: string; value: string }>>();
    let secretFetches = 0;
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: () => {
        secretFetches += 1;
        return stalled.promise;
      },
      updateAgent: async () => ({}),
    });

    const names = await asSubagent(() => listAvailableSecretNames(CHILD));
    expect(names).toEqual(["CHILD_SECRET", "OLD_SECRET"]);
    expect(secretFetches).toBe(1);

    const blocking = ensureSecretsLoaded(PARENT);
    stalled.resolve([
      { key: "OLD_SECRET", value: "old-secret-value" },
      { key: "ROTATED_SECRET", value: "rotated-value" },
    ]);
    await blocking;
    expect(secretFetches).toBe(1);
    expect(loadSecrets(PARENT)).toEqual({
      OLD_SECRET: "old-secret-value",
      ROTATED_SECRET: "rotated-value",
    });
  });

  test("buildVariablesInfoReminder does not block on a stale parent secrets refresh", async () => {
    __testSeedSecretsCache(PARENT, { OLD_SECRET: "old-secret-value" });
    __testSetSecretsMaxAgeMs(0);

    const stalled =
      Promise.withResolvers<Array<{ key: string; value: string }>>();
    __testOverrideSecretsBackend({
      capabilities: { serverSecrets: true },
      listAgentSecrets: () => stalled.promise,
      updateAgent: async () => ({}),
    });
    __testOverrideVariablesBackend({
      retrieveAgent: async (agentId) =>
        agentId === CHILD
          ? {
              variables: [{ key: "PUBLIC_URL", value: "https://example.test" }],
            }
          : { variables: [{ key: "OLD_SECRET", value: "shadowed" }] },
    });

    const reminder = await asSubagent(() =>
      buildVariablesInfoReminder({
        agent: { id: CHILD },
        state: createSharedReminderState(),
      }),
    );
    expect(reminder).toContain("PUBLIC_URL");
    expect(reminder).not.toContain("OLD_SECRET");
    stalled.resolve([{ key: "OLD_SECRET", value: "refreshed" }]);
  });
});
