import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { rmSync } from "node:fs";
import { setCurrentAgentId } from "@/agent/context";
import { LETTA_CLOUD_API_URL } from "@/auth/oauth";
import { APIBackend, type APIClient } from "@/backend/backend";
import { handleSecretCommand } from "@/cli/commands/secret";
import {
  extractSecretEnvFromCommand,
  scrubSecretsFromString,
} from "@/tools/secret-substitution";
import {
  __testOverrideLocalSecretStorage,
  __testOverrideSecretsBackend,
  __testSeedSecretsCache,
  applySecretBatch,
  clearSecretsCache,
  deleteSecretOnServer,
  ensureSecretsLoaded,
  initSecretsFromServer,
  loadSecrets,
  setSecretOnServer,
} from "@/utils/secrets-store";

const AGENT_ID = "agent-secret-command";
const ORIGINAL_BASE_URL = process.env.LETTA_BASE_URL;
const ORIGINAL_SKIP_KEYCHAIN_CHECK = process.env.LETTA_SKIP_KEYCHAIN_CHECK;
const ORIGINAL_LOCAL_BACKEND_DIR = process.env.LETTA_LOCAL_BACKEND_DIR;
const tempDirs: string[] = [];

const retrieveAgentMock = mock((_agentId: string, _options?: unknown) =>
  Promise.resolve({
    secrets: [] as Array<{ key: string; value: string }>,
  }),
);
const listAgentSecretsMock = mock((_agentId: string) =>
  Promise.resolve([] as Array<{ key: string; value: string }>),
);

const updateAgentMock = mock(
  (_agentId: string, _body: unknown, _options?: unknown) =>
    Promise.resolve({ id: AGENT_ID }),
);

function resetEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}

function installLocalSecretStorage(values = new Map<string, string>()) {
  __testOverrideLocalSecretStorage({
    delete: async (name) => values.delete(name),
    get: async (name) => values.get(name) ?? null,
    set: async (name, value) => {
      values.set(name, value);
    },
  });
  return values;
}

const capabilities = {
  remoteMemfs: true,
  serverSideToolManagement: true,
  serverSecrets: true,
  promptRecompile: true,
  byokProviderRefresh: true,
  localModelCatalog: false,
  localMemfs: false,
};

describe("/secret command", () => {
  beforeEach(() => {
    retrieveAgentMock.mockReset();
    listAgentSecretsMock.mockReset();
    updateAgentMock.mockReset();
    retrieveAgentMock.mockResolvedValue({ secrets: [] });
    listAgentSecretsMock.mockResolvedValue([]);
    updateAgentMock.mockResolvedValue({ id: AGENT_ID });
    setCurrentAgentId(AGENT_ID);
    clearSecretsCache(AGENT_ID);
    __testOverrideSecretsBackend({
      capabilities,
      listAgentSecrets: listAgentSecretsMock,
      retrieveAgent: retrieveAgentMock,
      updateAgent: updateAgentMock,
    });
  });

  afterEach(() => {
    __testOverrideSecretsBackend(null);
    __testOverrideLocalSecretStorage(null);
    setCurrentAgentId(null);
    clearSecretsCache(null);
    resetEnv("LETTA_BASE_URL", ORIGINAL_BASE_URL);
    resetEnv("LETTA_SKIP_KEYCHAIN_CHECK", ORIGINAL_SKIP_KEYCHAIN_CHECK);
    resetEnv("LETTA_LOCAL_BACKEND_DIR", ORIGINAL_LOCAL_BACKEND_DIR);
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  test("set refreshes before patching so existing server secrets are preserved", async () => {
    listAgentSecretsMock.mockResolvedValueOnce([
      { key: "CLOUDFLARE_API_TOKEN", value: "cf-token" },
    ]);

    const result = await handleSecretCommand(["set", "new_token", "new-value"]);

    expect(result.output).toBe("Secret '$NEW_TOKEN' set.");
    expect(result.refreshSecretsInfo).toBe(true);
    expect(updateAgentMock).toHaveBeenCalledWith(AGENT_ID, {
      secrets: {
        CLOUDFLARE_API_TOKEN: "cf-token",
        NEW_TOKEN: "new-value",
      },
    });
  });

  test("local agent set, list, and unset use local secure storage", async () => {
    const localAgentId = "agent-local-secret-command";
    const storage = installLocalSecretStorage();
    setCurrentAgentId(localAgentId);
    clearSecretsCache(localAgentId);

    const setResult = await handleSecretCommand([
      "set",
      "exa_api_key",
      "local-secret-value",
    ]);

    expect(setResult.output).toBe("Secret '$EXA_API_KEY' set.");
    expect(setResult.refreshSecretsInfo).toBe(true);
    expect(updateAgentMock).not.toHaveBeenCalled();
    expect(loadSecrets(localAgentId)).toEqual({
      EXA_API_KEY: "local-secret-value",
    });

    clearSecretsCache(localAgentId);
    const listResult = await handleSecretCommand(["list"]);

    expect(listResult.output).toContain("Available secrets (1):");
    expect(listResult.output).toContain("$EXA_API_KEY");
    expect(listResult.output).not.toContain("local-secret-value");
    expect(loadSecrets(localAgentId)).toEqual({
      EXA_API_KEY: "local-secret-value",
    });
    expect(storage.get(`agent:${localAgentId}:secrets:index`)).toBe(
      '["EXA_API_KEY"]',
    );

    const unsetResult = await handleSecretCommand(["unset", "EXA_API_KEY"]);

    expect(unsetResult.output).toBe("Secret '$EXA_API_KEY' unset.");
    expect(unsetResult.refreshSecretsInfo).toBe(true);
    expect(loadSecrets(localAgentId)).toEqual({});

    const emptyListResult = await handleSecretCommand(["list"]);
    expect(emptyListResult.output).toContain("No secrets stored.");
  });

  test("local agent secrets are scoped by agent id", async () => {
    const firstAgentId = "agent-local-first-secret-command";
    const secondAgentId = "agent-local-second-secret-command";
    installLocalSecretStorage();

    setCurrentAgentId(firstAgentId);
    await handleSecretCommand(["set", "api_token", "first-secret"]);

    setCurrentAgentId(secondAgentId);
    clearSecretsCache(secondAgentId);
    const secondList = await handleSecretCommand(["list"]);

    expect(secondList.output).toContain("No secrets stored.");
    expect(
      extractSecretEnvFromCommand("echo $API_TOKEN", secondAgentId),
    ).toEqual({});

    setCurrentAgentId(firstAgentId);
    clearSecretsCache(firstAgentId);
    const firstList = await handleSecretCommand(["list"]);

    expect(firstList.output).toContain("$API_TOKEN");
    expect(
      extractSecretEnvFromCommand("echo $API_TOKEN", firstAgentId),
    ).toEqual({ API_TOKEN: "first-secret" });
    expect(
      scrubSecretsFromString("value=first-secret", {
        API_TOKEN: "first-secret",
      }),
    ).toBe("value=API_TOKEN=<REDACTED>");
  });

  test("local agent mutations validate keys before writing secure storage", async () => {
    const localAgentId = "agent-local-invalid-secret-command";
    const storage = installLocalSecretStorage();

    await expect(
      applySecretBatch({ set: { "1BAD": "value" } }, localAgentId),
    ).rejects.toThrow(
      "Invalid secret name '1BAD'. Use uppercase letters, numbers, and underscores only. Must start with a letter or underscore.",
    );
    expect([...storage.entries()]).toEqual([]);

    await expect(
      setSecretOnServer("bad-name", "value", localAgentId),
    ).rejects.toThrow(
      "Invalid secret name 'bad-name'. Use uppercase letters, numbers, and underscores only. Must start with a letter or underscore.",
    );
    expect([...storage.entries()]).toEqual([]);
  });

  describe("API secret mutations", () => {
    const vaultRequest = mock(
      async (
        _method: "PUT" | "DELETE",
        _path: string,
        _body?: { value: string },
      ) => undefined,
    );

    beforeEach(() => {
      process.env.LETTA_BASE_URL = LETTA_CLOUD_API_URL;
      vaultRequest.mockClear();
      const client = {
        put: (path: string, options: { body: { value: string } }) =>
          vaultRequest("PUT", path, options.body),
        delete: (path: string) => vaultRequest("DELETE", path),
        get: listAgentSecretsMock,
        agents: { update: updateAgentMock },
      } as unknown as APIClient;
      __testOverrideSecretsBackend(
        new APIBackend({ getClient: async () => client }),
      );
    });

    test("a managed vault reads back the replacement capability after mutation", async () => {
      const entry = {
        key: "ANTHROPIC_API_KEY",
        value: "letta_proxy_first",
        base_url_env: "ANTHROPIC_BASE_URL",
        base_url: "https://api.example.com/v1/credentials/anthropic",
        expires_at: new Date(Date.now() + 300_000).toISOString(),
      };
      __testSeedSecretsCache(AGENT_ID, {});
      listAgentSecretsMock.mockResolvedValueOnce([entry]);
      await setSecretOnServer(entry.key, "first-write", AGENT_ID);
      expect(loadSecrets(AGENT_ID)).toEqual({ ANTHROPIC_API_KEY: entry.value });

      listAgentSecretsMock.mockRejectedValueOnce(new Error("offline"));
      await setSecretOnServer(entry.key, "second-write", AGENT_ID);
      expect(loadSecrets(AGENT_ID)).toEqual({});
      const updated = { ...entry, value: "letta_proxy_second" };
      listAgentSecretsMock.mockResolvedValueOnce([updated]);
      await ensureSecretsLoaded(AGENT_ID);
      expect(loadSecrets(AGENT_ID)).toEqual({
        ANTHROPIC_API_KEY: updated.value,
      });
      listAgentSecretsMock.mockResolvedValueOnce([]);
      expect(await applySecretBatch({ unset: [entry.key] }, AGENT_ID)).toEqual(
        [],
      );
      expect(loadSecrets(AGENT_ID)).toEqual({});
    });

    test("batch retains successful cache updates when a later write fails", async () => {
      __testSeedSecretsCache(AGENT_ID, { KEEP: "existing" });
      const error = new Error("Forbidden");
      vaultRequest
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(error);

      await expect(
        applySecretBatch({ set: { first: "new" }, unset: ["keep"] }, AGENT_ID),
      ).rejects.toBe(error);

      expect(loadSecrets(AGENT_ID)).toEqual({ FIRST: "new", KEEP: "existing" });
    });

    test("Cloud batch surfaces a forbidden readback after startup was denied", async () => {
      const error = Object.assign(new Error("Forbidden"), { status: 403 });
      listAgentSecretsMock.mockRejectedValue(error);
      await initSecretsFromServer(AGENT_ID);

      await expect(
        applySecretBatch({ set: { token: "new" } }, AGENT_ID),
      ).rejects.toBe(error);
      expect(loadSecrets(AGENT_ID)).toEqual({});
    });

    test("self-hosted edits reject a forbidden read before replacing the vault", async () => {
      process.env.LETTA_BASE_URL = "http://localhost:8283";
      const error = Object.assign(new Error("Forbidden"), { status: 403 });
      listAgentSecretsMock.mockRejectedValue(error);
      await initSecretsFromServer(AGENT_ID);

      await expect(setSecretOnServer("token", "new", AGENT_ID)).rejects.toBe(
        error,
      );
      await expect(deleteSecretOnServer("token", AGENT_ID)).rejects.toBe(error);
      await expect(
        applySecretBatch({ set: { token: "new" } }, AGENT_ID),
      ).rejects.toBe(error);
      expect(updateAgentMock).not.toHaveBeenCalled();
    });

    test("self-hosted API still patches the full secret map", async () => {
      process.env.LETTA_BASE_URL = "http://localhost:8283";
      listAgentSecretsMock.mockResolvedValueOnce([
        { key: "KEEP", value: "existing" },
      ]);

      await setSecretOnServer("token", "new", AGENT_ID);

      expect(vaultRequest).not.toHaveBeenCalled();
      expect(listAgentSecretsMock).toHaveBeenCalledWith(
        `/v1/agents/${AGENT_ID}/secrets`,
      );
      expect(updateAgentMock).toHaveBeenCalledWith(
        AGENT_ID,
        { secrets: { KEEP: "existing", TOKEN: "new" } },
        undefined,
      );
      expect(loadSecrets(AGENT_ID)).toEqual({ KEEP: "existing", TOKEN: "new" });
    });
  });
});
