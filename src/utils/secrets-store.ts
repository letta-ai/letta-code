import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PermissionDeniedError } from "@letta-ai/letta-client/core/error";
import { isLocalAgentId } from "@/agent/agent-id";
import { getCurrentAgentId } from "@/agent/context";
import {
  type AgentRetrieveOptions,
  type AgentSecret,
  type AgentSecretsRequestOptions,
  type Backend,
  getBackend,
} from "@/backend";
import { isCloudServerUrl } from "@/backend/api/server-url";
import { getLocalBackendStorageDir } from "@/backend/local/paths";
import { debugLog } from "@/utils/debug";
import {
  deleteSecretValue,
  getSecretValue,
  isKeychainAvailable,
  setSecretValue,
} from "@/utils/secrets";

type VaultMutation = NonNullable<Backend["mutateAgentVaultSecret"]>;

type SecretsBackend = {
  capabilities: { serverSecrets: boolean };
  mutateAgentVaultSecret?: VaultMutation;
  listAgentSecrets: (
    agentId: string,
    options?: AgentSecretsRequestOptions,
  ) => Promise<Array<Partial<AgentSecret>>>;
  retrieveAgent?: (
    agentId: string,
    options?: AgentRetrieveOptions,
  ) => Promise<{ secrets?: Array<{ key?: string; value?: string }> | null }>;
  updateAgent: (
    agentId: string,
    body: { secrets: Record<string, string> },
  ) => Promise<unknown>;
};

type LocalSecretStorage = {
  delete: (name: string) => Promise<boolean>;
  get: (name: string, label: string) => Promise<string | null>;
  set: (name: string, value: string) => Promise<void>;
};

let testBackendOverride: SecretsBackend | null = null;
let testLocalSecretStorageOverride: LocalSecretStorage | null = null;

export function __testOverrideSecretsBackend(
  backend: SecretsBackend | null,
): void {
  testBackendOverride = backend;
}

export function __testOverrideLocalSecretStorage(
  storage: LocalSecretStorage | null,
): void {
  testLocalSecretStorageOverride = storage;
}

export function __testSeedSecretsCache(
  agentId: string,
  secrets: Record<string, string>,
): void {
  setCache(agentId, secrets);
}

function getSecretsBackend(): SecretsBackend {
  return testBackendOverride ?? (getBackend() as SecretsBackend);
}

function getCloudVaultMutation(
  backend: SecretsBackend,
): VaultMutation | undefined {
  return isCloudServerUrl()
    ? backend.mutateAgentVaultSecret?.bind(backend)
    : undefined;
}

const FILE_BACKED_LOCAL_SECRETS_PATH = join(
  "secrets",
  "local-agent-secrets.json",
);

type FileBackedLocalSecrets = {
  secrets?: Record<string, string>;
};

function getFileBackedLocalSecretsPath(): string {
  return join(getLocalBackendStorageDir(), FILE_BACKED_LOCAL_SECRETS_PATH);
}

function readFileBackedLocalSecrets(): Record<string, string> {
  const filePath = getFileBackedLocalSecretsPath();
  if (!existsSync(filePath)) return {};

  try {
    const parsed = JSON.parse(
      readFileSync(filePath, "utf8"),
    ) as FileBackedLocalSecrets;
    if (!parsed.secrets || typeof parsed.secrets !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed.secrets).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

function writeFileBackedLocalSecrets(secrets: Record<string, string>): void {
  const filePath = getFileBackedLocalSecretsPath();
  mkdirSync(dirname(filePath), { mode: 0o700, recursive: true });
  writeFileSync(filePath, `${JSON.stringify({ secrets }, null, 2)}\n`, {
    encoding: "utf8",
    flush: true,
    mode: 0o600,
  });
}

function getFileBackedLocalSecret(name: string): string | null {
  return readFileBackedLocalSecrets()[name] ?? null;
}

function setFileBackedLocalSecret(name: string, value: string): void {
  const secrets = readFileBackedLocalSecrets();
  secrets[name] = value;
  writeFileBackedLocalSecrets(secrets);
}

function deleteFileBackedLocalSecret(name: string): boolean {
  const secrets = readFileBackedLocalSecrets();
  if (!(name in secrets)) return false;
  delete secrets[name];
  writeFileBackedLocalSecrets(secrets);
  return true;
}

async function getAutoLocalSecretValue(
  name: string,
  label: string,
): Promise<string | null> {
  if (await isKeychainAvailable()) {
    const value = await getSecretValue(name, label);
    if (value !== null) return value;
  }
  return getFileBackedLocalSecret(name);
}

async function setAutoLocalSecretValue(
  name: string,
  value: string,
): Promise<void> {
  if (await isKeychainAvailable()) {
    try {
      await setSecretValue(name, value);
      return;
    } catch {}
  }

  setFileBackedLocalSecret(name, value);
}

async function deleteAutoLocalSecretValue(name: string): Promise<boolean> {
  let deleted = false;
  if (await isKeychainAvailable()) {
    deleted = await deleteSecretValue(name);
  }

  return deleteFileBackedLocalSecret(name) || deleted;
}

function getLocalSecretStorage(): LocalSecretStorage {
  return (
    testLocalSecretStorageOverride ?? {
      delete: deleteAutoLocalSecretValue,
      get: getAutoLocalSecretValue,
      set: setAutoLocalSecretValue,
    }
  );
}

const SECRETS_CACHE_KEY = Symbol.for("@letta/secretsCache");
export type SecretEntries = Record<string, AgentSecret>;

interface CachedVault {
  entries: SecretEntries | null;
  loadedAt: number;
}

function getCache(): Map<string, CachedVault> {
  const global = globalThis as typeof globalThis & {
    [SECRETS_CACHE_KEY]?: Map<string, CachedVault>;
  };
  global[SECRETS_CACHE_KEY] ??= new Map();
  return global[SECRETS_CACHE_KEY];
}

function plainEntries(secrets: Record<string, string>): SecretEntries {
  return Object.fromEntries(
    Object.entries(secrets).map(([key, value]) => [key, { key, value }]),
  );
}

function setCache(agentId: string, secrets: Record<string, string>): void {
  cacheEntries(agentId, plainEntries(secrets));
}

function cacheEntries(agentId: string, entries: SecretEntries | null): void {
  refreshes.delete(agentId);
  getCache().set(agentId, { entries, loadedAt: Date.now() });
}

async function mutateCloudSecret(
  mutate: VaultMutation,
  agentId: string,
  key: string,
  value?: string,
): Promise<boolean> {
  const changed = await mutate(agentId, key, value);
  refreshes.delete(agentId);
  const entries = getCache().get(agentId)?.entries;
  if (!entries) return changed;
  const managed = Object.values(entries).some(
    (entry) => entry.base_url_env || entry.expires_at,
  );
  if (
    managed ||
    (value !== undefined && key.endsWith("_API_KEY") && !entries[key])
  ) {
    getCache().delete(agentId);
  } else if (value === undefined) {
    delete entries[key];
  } else {
    entries[key] = { key, value };
  }
  return changed;
}

const DEFAULT_SECRETS_MAX_AGE_MS = 60_000;
const EXPIRY_MARGIN_MS = 60_000;
const SECRETS_REFRESH_TIMEOUT_MS = 5_000;
let testSecretsMaxAgeOverride: number | null = null;

export function __testSetSecretsMaxAgeMs(ms: number | null): void {
  testSecretsMaxAgeOverride = ms;
}

const refreshes = new Map<string, Promise<void>>();

const LOCAL_SECRET_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

function localSecretIndexName(agentId: string): string {
  return `agent:${agentId}:secrets:index`;
}

function localSecretValueName(agentId: string, key: string): string {
  return `agent:${agentId}:secrets:${key}`;
}

function normalizeSecretNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("Local agent secret index is invalid.");
  }

  return [...new Set(value)]
    .filter(
      (name): name is string =>
        typeof name === "string" && LOCAL_SECRET_NAME_PATTERN.test(name),
    )
    .sort();
}

function normalizeSecretKey(key: string): string {
  const normalized = key.toUpperCase();
  if (!LOCAL_SECRET_NAME_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid secret name '${key}'. Use uppercase letters, numbers, and underscores only. Must start with a letter or underscore.`,
    );
  }
  return normalized;
}

function normalizeSecretMutations(options: {
  set?: Record<string, string>;
  unset?: string[];
}): { set: Record<string, string>; unset: string[] } {
  const set: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(options.set ?? {})) {
    set[normalizeSecretKey(rawKey)] = value;
  }
  const unset = (options.unset ?? []).map(normalizeSecretKey);
  return { set, unset };
}

async function loadLocalSecretNames(agentId: string): Promise<string[]> {
  const raw = await getLocalSecretStorage().get(
    localSecretIndexName(agentId),
    "local agent secret index",
  );
  if (!raw) return [];

  try {
    return normalizeSecretNames(JSON.parse(raw));
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error("Local agent secret index is invalid.");
  }
}

async function storeLocalSecretNames(
  agentId: string,
  names: string[],
): Promise<void> {
  await getLocalSecretStorage().set(
    localSecretIndexName(agentId),
    JSON.stringify(normalizeSecretNames(names)),
  );
}

async function loadLocalAgentSecrets(
  agentId: string,
): Promise<Record<string, string>> {
  const names = await loadLocalSecretNames(agentId);
  const secrets: Record<string, string> = {};

  for (const name of names) {
    const value = await getLocalSecretStorage().get(
      localSecretValueName(agentId, name),
      `local agent secret ${name}`,
    );
    if (value !== null) {
      secrets[name] = value;
    }
  }

  return secrets;
}

async function setLocalAgentSecret(
  agentId: string,
  key: string,
  value: string,
): Promise<void> {
  const secrets = await loadLocalAgentSecrets(agentId);
  await getLocalSecretStorage().set(localSecretValueName(agentId, key), value);
  secrets[key] = value;
  await storeLocalSecretNames(agentId, Object.keys(secrets));
  setCache(agentId, secrets);
}

async function deleteLocalAgentSecret(
  agentId: string,
  key: string,
): Promise<boolean> {
  const secrets = await loadLocalAgentSecrets(agentId);
  if (!(key in secrets)) return false;

  const deleted = await getLocalSecretStorage().delete(
    localSecretValueName(agentId, key),
  );
  if (!deleted) return false;

  delete secrets[key];
  await storeLocalSecretNames(agentId, Object.keys(secrets));
  setCache(agentId, secrets);
  return true;
}

async function applyLocalSecretBatch(
  agentId: string,
  options: { set?: Record<string, string>; unset?: string[] },
): Promise<string[]> {
  const normalized = normalizeSecretMutations(options);
  const secrets = await loadLocalAgentSecrets(agentId);

  for (const [key, value] of Object.entries(normalized.set)) {
    await getLocalSecretStorage().set(
      localSecretValueName(agentId, key),
      value,
    );
    secrets[key] = value;
  }
  for (const key of normalized.unset) {
    if (key in secrets) {
      await getLocalSecretStorage().delete(localSecretValueName(agentId, key));
      delete secrets[key];
    }
  }

  const names = Object.keys(secrets).sort();
  await storeLocalSecretNames(agentId, names);
  setCache(agentId, secrets);
  return names;
}

function resolveSecretsAgentId(explicitAgentId?: string): string | null {
  const trimmedExplicit = explicitAgentId?.trim();
  if (trimmedExplicit) {
    return trimmedExplicit;
  }

  try {
    const scopedAgentId = getCurrentAgentId().trim();
    if (scopedAgentId) {
      return scopedAgentId;
    }
  } catch {}

  const envAgentId = (
    process.env.LETTA_AGENT_ID ||
    process.env.AGENT_ID ||
    ""
  ).trim();
  return envAgentId || null;
}

async function readSecretsFromServer(
  agentId: string,
  allowForbidden = false,
  timeoutMs?: number,
): Promise<SecretEntries | null> {
  if (isLocalAgentId(agentId))
    return plainEntries(await loadLocalAgentSecrets(agentId));

  const backend = getSecretsBackend();
  if (!backend.capabilities.serverSecrets) return {};
  let agentSecrets: Awaited<ReturnType<SecretsBackend["listAgentSecrets"]>>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    agentSecrets =
      timeoutMs === undefined
        ? await backend.listAgentSecrets(agentId)
        : await Promise.race([
            backend.listAgentSecrets(agentId, { timeoutMs, maxRetries: 0 }),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      `Loading agent secrets timed out after ${timeoutMs}ms`,
                    ),
                  ),
                timeoutMs,
              );
            }),
          ]);
  } catch (error) {
    if (
      allowForbidden &&
      (error instanceof PermissionDeniedError ||
        (error as { status?: number } | null | undefined)?.status === 403)
    ) {
      debugLog(
        "secrets",
        `Vault read returned HTTP 403 for agent ${agentId}. Caching no secrets.`,
      );
      return null;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }

  const entries: SecretEntries = {};
  if (Array.isArray(agentSecrets)) {
    for (const entry of agentSecrets) {
      const { key, value } = entry;
      if (!key || !value) continue;
      const secret: AgentSecret = { key, value };
      if (typeof entry.base_url === "string") secret.base_url = entry.base_url;
      if (typeof entry.base_url_env === "string")
        secret.base_url_env = entry.base_url_env;
      if (typeof entry.expires_at === "string")
        secret.expires_at = entry.expires_at;
      entries[key] = secret;
    }
  }
  return entries;
}

async function loadSecretsFromServer(agentId: string): Promise<void> {
  cacheEntries(agentId, await readSecretsFromServer(agentId));
}

function validThrough(entry: AgentSecret, time: number): boolean {
  return entry.expires_at === undefined || Date.parse(entry.expires_at) > time;
}

export function isSecretsCacheFresh(agentId: string): boolean {
  const cached = getCache().get(readVaultId(agentId));
  const maxAge = testSecretsMaxAgeOverride ?? DEFAULT_SECRETS_MAX_AGE_MS;
  const now = Date.now();
  return (
    !!cached &&
    now - cached.loadedAt < maxAge &&
    Object.values(cached.entries ?? {}).every((entry) =>
      validThrough(entry, now + EXPIRY_MARGIN_MS),
    )
  );
}

export function initSecretsFromServer(agentId: string): Promise<void> {
  const vaultId = readVaultId(agentId);
  const pending = refreshes.get(vaultId);
  if (pending) return pending;

  const refresh = readSecretsFromServer(
    vaultId,
    true,
    SECRETS_REFRESH_TIMEOUT_MS,
  )
    .then((secrets) => {
      if (refreshes.get(vaultId) === refresh) cacheEntries(vaultId, secrets);
    })
    .finally(() => {
      if (refreshes.get(vaultId) === refresh) refreshes.delete(vaultId);
    });
  refreshes.set(vaultId, refresh);
  return refresh;
}

const VAULT_LINKS_KEY = Symbol.for("@letta/secretsVaultLinks");

function getVaultLinks(): Map<string, string> {
  const global = globalThis as typeof globalThis & {
    [VAULT_LINKS_KEY]?: Map<string, string>;
  };
  global[VAULT_LINKS_KEY] ??= new Map();
  return global[VAULT_LINKS_KEY];
}

export function linkSecretsVault(sessionId: string, vaultAgentId: string) {
  getVaultLinks().set(sessionId, vaultAgentId);
}

export function readVaultId(agentId: string): string {
  return getVaultLinks().get(agentId) ?? agentId;
}

export function loadSecretEntries(agentId?: string): SecretEntries {
  const resolved = resolveSecretsAgentId(agentId);
  if (!resolved) return {};
  const entries = getCache().get(readVaultId(resolved))?.entries;
  const now = Date.now();
  const active: SecretEntries = {};
  for (const [key, entry] of Object.entries(entries ?? {})) {
    if (validThrough(entry, now)) active[key] = { ...entry };
  }
  return active;
}

export function loadSecrets(agentId?: string): Record<string, string> {
  return Object.fromEntries(
    Object.values(loadSecretEntries(agentId)).map(({ key, value }) => [
      key,
      value,
    ]),
  );
}

export function secretEnvironment(entries: SecretEntries) {
  const secretEnv: Record<string, string> = {};
  const baseUrls: Record<string, string> = {};
  for (const { key, value, base_url, base_url_env } of Object.values(entries)) {
    secretEnv[key] = value;
    if (
      base_url &&
      base_url_env &&
      /^[A-Z_][A-Z0-9_]*_BASE_URL$/.test(base_url_env)
    ) {
      baseUrls[base_url_env] = base_url;
    }
  }
  for (const name of Object.keys(baseUrls)) delete secretEnv[name];
  return { secretEnv, baseUrls, env: { ...secretEnv, ...baseUrls } };
}

export function hasLoadedSecrets(agentId: string): boolean {
  return Boolean(getCache().get(readVaultId(agentId))?.entries);
}

export type EnsureSecretsLoadedOptions = {
  backgroundIfCached?: boolean;
};

export async function ensureSecretsLoaded(
  agentId?: string,
  options?: EnsureSecretsLoadedOptions,
): Promise<void> {
  const resolved = resolveSecretsAgentId(agentId);
  if (!resolved) return;
  const vaultId = readVaultId(resolved);
  if (vaultId.startsWith("conv-")) return;
  if (!refreshes.has(vaultId) && isSecretsCacheFresh(vaultId)) return;
  const cached = getCache().has(vaultId);
  const refresh = initSecretsFromServer(vaultId);
  if (!cached) return refresh;
  const settled = refresh.catch(() => undefined);
  if (!options?.backgroundIfCached) await settled;
}

export function listSecretNames(agentId?: string): string[] {
  return Object.keys(loadSecrets(agentId)).sort();
}

export async function refreshAndListSecrets(
  agentIdArg?: string,
): Promise<AgentSecret[]> {
  const agentId = resolveSecretsAgentId(agentIdArg);
  if (!agentId) {
    throw new Error("No agent context set. Agent ID is required.");
  }
  await loadSecretsFromServer(agentId);
  const entries = loadSecretEntries(agentId);
  return Object.values(entries).sort((a, b) => {
    if (a.key === b.key) return 0;
    return a.key < b.key ? -1 : 1;
  });
}

export async function applySecretBatch(
  options: {
    set?: Record<string, string>;
    unset?: string[];
  },
  agentIdArg?: string,
): Promise<string[]> {
  const agentId = resolveSecretsAgentId(agentIdArg);
  if (!agentId) {
    throw new Error("No agent context set. Agent ID is required.");
  }

  const normalized = normalizeSecretMutations(options);

  if (isLocalAgentId(agentId)) {
    return applyLocalSecretBatch(agentId, normalized);
  }

  const backend = getSecretsBackend();
  if (!backend.capabilities.serverSecrets) {
    throw new Error("Agent secrets are not supported by this backend yet");
  }

  const vaultMutation = getCloudVaultMutation(backend);
  if (vaultMutation) {
    for (const [key, value] of Object.entries(normalized.set)) {
      await mutateCloudSecret(vaultMutation, agentId, key, value);
    }
    for (const key of normalized.unset) {
      await mutateCloudSecret(vaultMutation, agentId, key);
    }
    if (!getCache().get(agentId)?.entries) await loadSecretsFromServer(agentId);
    return Object.keys(getCache().get(agentId)?.entries ?? {}).sort();
  }

  const vaultId = readVaultId(agentId);
  if (!getCache().get(vaultId)?.entries) {
    await loadSecretsFromServer(vaultId);
  }
  const next: Record<string, string> = { ...loadSecrets(agentId) };
  for (const [key, value] of Object.entries(normalized.set)) {
    next[key] = value;
  }
  for (const key of normalized.unset) {
    delete next[key];
  }

  await backend.updateAgent(agentId, { secrets: next });
  setCache(agentId, next);

  return Object.keys(next).sort();
}

export async function setSecretOnServer(
  key: string,
  value: string,
  agentIdArg?: string,
): Promise<void> {
  const agentId = resolveSecretsAgentId(agentIdArg);
  if (!agentId) {
    throw new Error("No agent context set. Agent ID is required.");
  }

  const normalizedKey = normalizeSecretKey(key);

  if (isLocalAgentId(agentId)) {
    await setLocalAgentSecret(agentId, normalizedKey, value);
    return;
  }

  const backend = getSecretsBackend();
  if (!backend.capabilities.serverSecrets) {
    throw new Error("Agent secrets are not supported by this backend yet");
  }

  const vaultMutation = getCloudVaultMutation(backend);
  if (vaultMutation) {
    const cached = getCache().get(agentId)?.entries;
    await mutateCloudSecret(vaultMutation, agentId, normalizedKey, value);
    if (cached && !getCache().has(agentId)) {
      await initSecretsFromServer(agentId).catch(() => undefined);
    }
    return;
  }

  await loadSecretsFromServer(agentId);

  const secrets = { ...loadSecrets(agentId) };
  secrets[normalizedKey] = value;

  await backend.updateAgent(agentId, { secrets });

  setCache(agentId, secrets);
}

export async function deleteSecretOnServer(
  key: string,
  agentIdArg?: string,
): Promise<boolean> {
  const agentId = resolveSecretsAgentId(agentIdArg);
  if (!agentId) {
    throw new Error("No agent context set. Agent ID is required.");
  }

  const normalizedKey = normalizeSecretKey(key);

  if (isLocalAgentId(agentId)) {
    return deleteLocalAgentSecret(agentId, normalizedKey);
  }

  const backend = getSecretsBackend();
  if (!backend.capabilities.serverSecrets) {
    throw new Error("Agent secrets are not supported by this backend yet");
  }

  const vaultMutation = getCloudVaultMutation(backend);
  if (vaultMutation) {
    return mutateCloudSecret(vaultMutation, agentId, normalizedKey);
  }

  await loadSecretsFromServer(agentId);

  const secrets = { ...loadSecrets(agentId) };

  if (!(normalizedKey in secrets)) {
    return false;
  }

  delete secrets[normalizedKey];

  await backend.updateAgent(agentId, { secrets });

  setCache(agentId, secrets);
  return true;
}

export function clearSecretsCache(agentId?: string | null): void {
  const resolved = agentId === null ? null : resolveSecretsAgentId(agentId);
  if (resolved) {
    const vaultId = readVaultId(resolved);
    getCache().delete(vaultId);
    refreshes.delete(vaultId);
    return;
  }
  getCache().clear();
  refreshes.clear();
}
