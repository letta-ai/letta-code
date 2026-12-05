import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotFoundError } from "@letta-ai/letta-client/core/error";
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
  loadSecrets,
  refreshAndListSecrets,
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

  test("list refreshes server secrets instead of trusting an empty local cache", async () => {
    listAgentSecretsMock.mockResolvedValueOnce([
      { key: "CLOUDFLARE_API_TOKEN", value: "cf-token" },
    ]);

    const result = await handleSecretCommand(["list"]);

    expect(listAgentSecretsMock).toHaveBeenCalledWith(AGENT_ID);
    expect(retrieveAgentMock).not.toHaveBeenCalled();
    expect(result.output).toContain("Available secrets (1):");
    expect(result.output).toContain("$CLOUDFLARE_API_TOKEN");
    expect(result.output).not.toContain("No secrets stored");
    expect(loadSecrets(AGENT_ID)).toEqual({
      CLOUDFLARE_API_TOKEN: "cf-token",
    });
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

  test("unset refreshes before checking whether the secret exists", async () => {
    listAgentSecretsMock.mockResolvedValueOnce([
      { key: "CLOUDFLARE_API_TOKEN", value: "cf-token" },
    ]);

    const result = await handleSecretCommand(["unset", "CLOUDFLARE_API_TOKEN"]);

    expect(result.output).toBe("Secret '$CLOUDFLARE_API_TOKEN' unset.");
    expect(result.refreshSecretsInfo).toBe(true);
    expect(updateAgentMock).toHaveBeenCalledWith(AGENT_ID, { secrets: {} });
  });

  test("unchanged or invalid commands do not request a secrets reminder refresh", async () => {
    const invalidSet = await handleSecretCommand(["set", "1bad", "value"]);
    const missingValue = await handleSecretCommand(["set", "TOKEN"]);
    const missingUnset = await handleSecretCommand(["unset", "MISSING_TOKEN"]);

    expect(invalidSet.refreshSecretsInfo).toBeUndefined();
    expect(missingValue.refreshSecretsInfo).toBeUndefined();
    expect(missingUnset.refreshSecretsInfo).toBeUndefined();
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

  test("local agent secrets fall back to file storage when secure storage is unavailable", async () => {
    const localAgentId = "agent-local-file-secret-command";
    const storageRoot = mkdtempSync(join(tmpdir(), "letta-local-secrets-"));
    tempDirs.push(storageRoot);
    process.env.LETTA_SKIP_KEYCHAIN_CHECK = "1";
    process.env.LETTA_LOCAL_BACKEND_DIR = storageRoot;
    setCurrentAgentId(localAgentId);
    clearSecretsCache(localAgentId);

    const setResult = await handleSecretCommand([
      "set",
      "node_test_secret",
      "node-secret-value",
    ]);

    expect(setResult.output).toBe("Secret '$NODE_TEST_SECRET' set.");
    expect(loadSecrets(localAgentId)).toEqual({
      NODE_TEST_SECRET: "node-secret-value",
    });

    const fallbackFile = join(
      storageRoot,
      "secrets",
      "local-agent-secrets.json",
    );
    const persisted = JSON.parse(readFileSync(fallbackFile, "utf8")) as {
      secrets: Record<string, string>;
    };
    expect(persisted.secrets[`agent:${localAgentId}:secrets:index`]).toBe(
      '["NODE_TEST_SECRET"]',
    );
    expect(
      persisted.secrets[`agent:${localAgentId}:secrets:NODE_TEST_SECRET`],
    ).toBe("node-secret-value");

    clearSecretsCache(localAgentId);
    expect(await refreshAndListSecrets(localAgentId)).toEqual([
      { key: "NODE_TEST_SECRET", value: "node-secret-value" },
    ]);

    const unsetResult = await handleSecretCommand([
      "unset",
      "NODE_TEST_SECRET",
    ]);

    expect(unsetResult.output).toBe("Secret '$NODE_TEST_SECRET' unset.");
    expect(await refreshAndListSecrets(localAgentId)).toEqual([]);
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

  test("local agent batch apply supports list modal operations", async () => {
    const localAgentId = "agent-local-secret-batch";
    installLocalSecretStorage();

    const names = await applySecretBatch(
      {
        set: { API_TOKEN: "first", OTHER_TOKEN: "second" },
      },
      localAgentId,
    );

    expect(names).toEqual(["API_TOKEN", "OTHER_TOKEN"]);
    expect(await refreshAndListSecrets(localAgentId)).toEqual([
      { key: "API_TOKEN", value: "first" },
      { key: "OTHER_TOKEN", value: "second" },
    ]);

    const nextNames = await applySecretBatch(
      {
        set: { THIRD_TOKEN: "third" },
        unset: ["API_TOKEN"],
      },
      localAgentId,
    );

    expect(nextNames).toEqual(["OTHER_TOKEN", "THIRD_TOKEN"]);
    expect(await refreshAndListSecrets(localAgentId)).toEqual([
      { key: "OTHER_TOKEN", value: "second" },
      { key: "THIRD_TOKEN", value: "third" },
    ]);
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

    test("set writes only the normalized key and preserves other cached secrets", async () => {
      const agentId = "agent/with space";
      __testSeedSecretsCache(agentId, { KEEP: "existing", TOKEN: "old" });

      await setSecretOnServer("token", "new", agentId);

      expect(vaultRequest.mock.calls).toEqual([
        [
          "PUT",
          "/v1/agents/agent%2Fwith%20space/vault/TOKEN",
          { value: "new" },
        ],
      ]);
      expect(listAgentSecretsMock).not.toHaveBeenCalled();
      expect(updateAgentMock).not.toHaveBeenCalled();
      expect(loadSecrets(agentId)).toEqual({ KEEP: "existing", TOKEN: "new" });
    });

    test("delete removes cached keys on success and on a server 404", async () => {
      __testSeedSecretsCache(AGENT_ID, {
        KEEP: "existing",
        TOKEN: "old",
        MISSING: "stale",
      });

      expect(await deleteSecretOnServer("token", AGENT_ID)).toBe(true);
      vaultRequest.mockRejectedValueOnce(
        new NotFoundError(404, undefined, "Not found", new Headers()),
      );
      expect(await deleteSecretOnServer("missing", AGENT_ID)).toBe(false);

      expect(vaultRequest.mock.calls).toEqual([
        ["DELETE", `/v1/agents/${AGENT_ID}/vault/TOKEN`],
        ["DELETE", `/v1/agents/${AGENT_ID}/vault/MISSING`],
      ]);
      expect(listAgentSecretsMock).not.toHaveBeenCalled();
      expect(updateAgentMock).not.toHaveBeenCalled();
      expect(loadSecrets(AGENT_ID)).toEqual({ KEEP: "existing" });
    });

    test("batch applies per-key writes in order and returns the remaining names", async () => {
      __testSeedSecretsCache(AGENT_ID, { KEEP: "existing", REPLACE: "old" });

      const names = await applySecretBatch(
        { set: { added: "new", replace: "updated" }, unset: ["replace"] },
        AGENT_ID,
      );

      expect(vaultRequest.mock.calls).toEqual([
        ["PUT", `/v1/agents/${AGENT_ID}/vault/ADDED`, { value: "new" }],
        ["PUT", `/v1/agents/${AGENT_ID}/vault/REPLACE`, { value: "updated" }],
        ["DELETE", `/v1/agents/${AGENT_ID}/vault/REPLACE`],
      ]);
      expect(listAgentSecretsMock).not.toHaveBeenCalled();
      expect(updateAgentMock).not.toHaveBeenCalled();
      expect(names).toEqual(["ADDED", "KEEP"]);
      expect(loadSecrets(AGENT_ID)).toEqual({ ADDED: "new", KEEP: "existing" });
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

    test("batch loads the complete list when the cache is cold", async () => {
      listAgentSecretsMock.mockResolvedValueOnce([
        { key: "ADDED", value: "new" },
        { key: "KEEP", value: "existing" },
      ]);

      expect(
        await applySecretBatch({ set: { added: "new" } }, AGENT_ID),
      ).toEqual(["ADDED", "KEEP"]);
      expect(loadSecrets(AGENT_ID)).toEqual({ ADDED: "new", KEEP: "existing" });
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
