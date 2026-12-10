import { afterEach, expect, test } from "bun:test";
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
