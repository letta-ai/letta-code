import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ACTING_USER_ID_ENV } from "@/agent/acting-user";
import {
  getConversationId,
  getCurrentAgentId,
  getCurrentAgentName,
} from "@/agent/context";
import {
  getScopedMemoryFilesystemRoot,
  resolveScopedMemoryDir,
} from "@/agent/memory-filesystem";
import {
  peekOrganizationId,
  warmOrganizationId,
} from "@/agent/organization-id";
import { resolveDetachedSubagentEnvAgentId } from "@/agent/subagents/ephemeral-subagent";
import { peekSessionAccessToken } from "@/auth/org-credentials-session";
import { getServerUrl } from "@/backend/api/server-url";
import { isLocalBackendMemfsDisabledForProcess } from "@/backend/local/paths";
import {
  getCurrentWorkingDirectory,
  getRuntimeActingUserId,
  getRuntimeContext,
  getRuntimeSessionSource,
} from "@/runtime-context";
import { getRuntimeExecutionEnv } from "@/runtime-execution-settings";
import { settingsManager } from "@/settings-manager";
import { resolveGlobalConfigDir } from "@/utils/settings-path";
import { waitWithSignal } from "@/utils/single-flight";
import { LISTENER_CONNECTION_ENV } from "@/utils/subagent-launch-marker";
import { applyMemoryGitIdentityEnv } from "./memory-git-identity";
import { getRipgrepBinDir } from "./ripgrep-manager.js";

function getPackageNodeModulesDir(): string | undefined {
  try {
    const __filename = fileURLToPath(import.meta.url);
    const require = createRequire(__filename);
    const clientPath = require.resolve("@letta-ai/letta-client");
    const match = clientPath.match(/^(.+[/\\]node_modules)[/\\]/);
    return match ? match[1] : undefined;
  } catch {
    return undefined;
  }
}

const packageNodeModulesDir = getPackageNodeModulesDir();

function shellPathDelimiter(): string {
  return process.platform === "win32" ? ";" : path.delimiter;
}

interface LettaInvocation {
  command: string;
  args: string[];
}

const LETTA_BIN_ARGS_ENV = "LETTA_CODE_BIN_ARGS_JSON";

function normalizeInvocationCommand(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const wrappedInDoubleQuotes =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
  const wrappedInSingleQuotes =
    trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'");

  const normalized =
    wrappedInDoubleQuotes || wrappedInSingleQuotes
      ? trimmed.slice(1, -1).trim()
      : trimmed;

  return normalized || null;
}

function parseInvocationArgs(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string")
    ) {
      return parsed;
    }
  } catch {}
  return [];
}

export function resolveEntryScriptPath(
  scriptPath: string,
  cwd: string = process.cwd(),
): string {
  if (!scriptPath) return scriptPath;
  if (path.posix.isAbsolute(scriptPath) || path.win32.isAbsolute(scriptPath)) {
    return scriptPath;
  }
  return path.resolve(cwd, scriptPath);
}

function isDevLettaEntryScript(
  scriptPath: string,
  cwd: string = process.cwd(),
): boolean {
  const normalized = resolveEntryScriptPath(scriptPath, cwd).replaceAll(
    "\\",
    "/",
  );
  return normalized.endsWith("/src/index.ts");
}

export function resolveLettaInvocation(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
  execPath: string = process.execPath,
  cwd: string = process.cwd(),
): LettaInvocation | null {
  const explicitBin = normalizeInvocationCommand(env.LETTA_CODE_BIN);
  if (explicitBin) {
    return {
      command: explicitBin,
      args: parseInvocationArgs(env[LETTA_BIN_ARGS_ENV]),
    };
  }

  const scriptPath = argv[1] || "";
  if (scriptPath && isDevLettaEntryScript(scriptPath, cwd)) {
    const resolvedScriptPath = resolveEntryScriptPath(scriptPath, cwd);
    const runtimeName = path.basename(execPath).toLowerCase();
    if (runtimeName.includes("bun")) {
      return {
        command: execPath,
        args: [
          "--loader=.md:text",
          "--loader=.mdx:text",
          "--loader=.txt:text",
          "run",
          resolvedScriptPath,
        ],
      };
    }

    return { command: execPath, args: [resolvedScriptPath] };
  }

  return null;
}

function shellEscape(arg: string): string {
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

const SHELL_SHIM_DIR_NAME = "letta-code-shell-shim";

export function getLettaShimDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LETTA_SANDBOX) {
    return path.join(resolveGlobalConfigDir(env), SHELL_SHIM_DIR_NAME);
  }

  return path.join(tmpdir(), SHELL_SHIM_DIR_NAME);
}

let pendingShim:
  | {
      file: string;
      content: string;
      ready: Promise<string>;
      publication: Promise<string>;
    }
  | undefined;
let installedShim: { file: string; content: string; stamp: string } | undefined;

async function shimStamp(file: string): Promise<string> {
  const info = await stat(file, { bigint: true });
  return [info.dev, info.ino, info.mode, info.mtimeNs, info.size].join(":");
}

async function publishShim(
  shimDir: string,
  file: string,
  content: string,
  signal: AbortSignal,
): Promise<string> {
  const stamp = await shimStamp(file).catch(() => "");
  if (
    installedShim?.file === file &&
    installedShim.content === content &&
    installedShim.stamp === stamp
  )
    return shimDir;
  if (
    stamp &&
    (await readFile(file, { encoding: "utf8", signal }).catch(() => null)) ===
      content
  ) {
    installedShim = { file, content, stamp };
    return shimDir;
  }
  await mkdir(shimDir, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: "wx", mode: 0o755, signal });
    const newStamp = await shimStamp(temporary);
    signal.throwIfAborted();
    await rename(temporary, file);
    installedShim = { file, content, stamp: newStamp };
    return shimDir;
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function ensureLettaShimDir(
  invocation: LettaInvocation,
  electronExecPath: string | undefined = process.versions.electron
    ? process.execPath
    : undefined,
): Promise<string | null> {
  if (!invocation.command) return null;

  const shimDir = getLettaShimDir();
  const win = process.platform === "win32";
  const file = path.join(shimDir, win ? "letta.cmd" : "letta");
  let content: string;
  if (win) {
    const quote = (arg: string) => `"${arg.replaceAll('"', '""')}"`;
    content = `@echo off\r\n${quote(invocation.command)} ${invocation.args.map(quote).join(" ")} %*\r\n`;
  } else {
    const command = [invocation.command, ...invocation.args]
      .map(shellEscape)
      .join(" ");
    const electronEnv =
      invocation.command === electronExecPath
        ? "export ELECTRON_RUN_AS_NODE=1\n"
        : "";
    content = `#!/bin/sh\n${electronEnv}exec ${command} "$@"\n`;
  }
  if (pendingShim?.file === file && pendingShim.content === content)
    return pendingShim.ready;
  const signal = AbortSignal.timeout(5000);
  const previous = pendingShim?.publication;
  const write = (async () => {
    await previous?.catch(() => undefined);
    signal.throwIfAborted();
    return publishShim(shimDir, file, content, signal);
  })();
  const ready = waitWithSignal(write, signal);
  const entry = { file, content, ready, publication: write };
  pendingShim = entry;
  const clear = () => {
    if (pendingShim === entry) pendingShim = undefined;
  };
  void write.then(clear, clear);
  return ready;
}

const LETTA_CLOUD_MEMFS_GIT_BASE_URL = "https://api.letta.com";
const LETTA_MEMFS_GIT_PROXY_BASE_URL_ENV = "LETTA_MEMFS_GIT_PROXY_BASE_URL";
const HOSTED_BACKEND_HEADER = "x-letta-memfs-backend";
const HOSTED_BACKEND_VALUE = "hosted";

function isLocalhostUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return ["localhost", "127.0.0.1", "::1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function trimBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function getShellMemfsBaseUrl(env: NodeJS.ProcessEnv): string {
  return env.LETTA_MEMFS_BASE_URL || LETTA_CLOUD_MEMFS_GIT_BASE_URL;
}

function getShellMemfsGitProxyRewriteConfig(env: NodeJS.ProcessEnv): {
  configKey: string;
  configValue: string;
  proxyPrefix: string;
  memfsPrefix: string;
} | null {
  const rawProxyBaseUrl = env[LETTA_MEMFS_GIT_PROXY_BASE_URL_ENV]?.trim();
  if (!rawProxyBaseUrl || !isLocalhostUrl(rawProxyBaseUrl)) {
    return null;
  }

  const memfsBaseUrl = trimBaseUrl(getShellMemfsBaseUrl(env));
  if (!memfsBaseUrl.includes("api.letta.com")) {
    return null;
  }

  const proxyBaseUrl = trimBaseUrl(rawProxyBaseUrl);
  const proxyPrefix = `${proxyBaseUrl}/v1/git/`;
  const memfsPrefix = `${memfsBaseUrl}/v1/git/`;

  return {
    configKey: `url.${proxyPrefix}.insteadOf`,
    configValue: memfsPrefix,
    proxyPrefix,
    memfsPrefix,
  };
}

function appendGitConfigEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  value: string,
): void {
  const rawCount = env.GIT_CONFIG_COUNT;
  const count = rawCount && /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
  env[`GIT_CONFIG_KEY_${count}`] = key;
  env[`GIT_CONFIG_VALUE_${count}`] = value;
  env.GIT_CONFIG_COUNT = String(count + 1);
}

function applyNonInteractiveGitPromptEnv(env: NodeJS.ProcessEnv): void {
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "never";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
}

function applyMemfsGitProxyEnv(env: NodeJS.ProcessEnv): void {
  const rewrite = getShellMemfsGitProxyRewriteConfig(env);
  if (!rewrite) {
    return;
  }

  appendGitConfigEnv(env, rewrite.configKey, rewrite.configValue);
  appendGitConfigEnv(env, `credential.${rewrite.proxyPrefix}.helper`, "");
  applyNonInteractiveGitPromptEnv(env);
}

function applySessionMemfsGitAuthEnv(
  env: NodeJS.ProcessEnv,
  sessionAccessToken: string,
): void {
  const memfsPrefix = `${trimBaseUrl(getShellMemfsBaseUrl(env))}/v1/git/`;
  const encoded = Buffer.from(`letta:${sessionAccessToken}`).toString("base64");
  const headerValue = `Authorization: Basic ${encoded}`;

  appendGitConfigEnv(env, `credential.${memfsPrefix}.helper`, "");
  appendGitConfigEnv(env, `http.${memfsPrefix}.extraHeader`, headerValue);

  const rewrite = getShellMemfsGitProxyRewriteConfig(env);
  if (rewrite) {
    appendGitConfigEnv(env, `credential.${rewrite.proxyPrefix}.helper`, "");
    appendGitConfigEnv(
      env,
      `http.${rewrite.proxyPrefix}.extraHeader`,
      headerValue,
    );
  }

  applyNonInteractiveGitPromptEnv(env);
}

function isHostedMemfsBackendRequested(env: NodeJS.ProcessEnv): boolean {
  return env.LETTA_MEMFS_BACKEND === HOSTED_BACKEND_VALUE;
}

function applyHostedMemfsGitHeaderEnv(env: NodeJS.ProcessEnv): void {
  if (!isHostedMemfsBackendRequested(env)) {
    return;
  }

  const memfsPrefix = `${trimBaseUrl(getShellMemfsBaseUrl(env))}/v1/git/`;
  const headerValue = `${HOSTED_BACKEND_HEADER}: ${HOSTED_BACKEND_VALUE}`;

  appendGitConfigEnv(env, `http.${memfsPrefix}.extraHeader`, headerValue);

  const rewrite = getShellMemfsGitProxyRewriteConfig(env);
  if (rewrite) {
    appendGitConfigEnv(
      env,
      `http.${rewrite.proxyPrefix}.extraHeader`,
      headerValue,
    );
  }
}

export async function getShellEnv(
  signal?: AbortSignal,
  cwd = getCurrentWorkingDirectory(),
): Promise<NodeJS.ProcessEnv> {
  signal?.throwIfAborted();
  const executionEnv = getRuntimeExecutionEnv(
    process.env,
    getRuntimeContext()?.executionSettings,
  );
  const env = { ...executionEnv };
  const sessionAccessToken = peekSessionAccessToken();
  if (sessionAccessToken) env.LETTA_API_KEY = sessionAccessToken;
  const pathKey =
    Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  const pathPrefixes: string[] = [];

  const lettaInvocation = resolveLettaInvocation(env);
  if (lettaInvocation) {
    env.LETTA_CODE_BIN = lettaInvocation.command;
    env[LETTA_BIN_ARGS_ENV] = JSON.stringify(lettaInvocation.args);
    const shim = ensureLettaShimDir(lettaInvocation);
    const shimDir = await (signal ? waitWithSignal(shim, signal) : shim);
    if (shimDir) {
      pathPrefixes.push(shimDir);
    }
  }

  const rgBinDir = await getRipgrepBinDir({
    env: executionEnv,
    cwd,
    signal,
  });
  if (rgBinDir) {
    pathPrefixes.push(rgBinDir);
  }

  if (pathPrefixes.length > 0) {
    const existingPath = env[pathKey] || "";
    env[pathKey] = existingPath
      ? `${pathPrefixes.join(shellPathDelimiter())}${shellPathDelimiter()}${existingPath}`
      : pathPrefixes.join(shellPathDelimiter());
  }

  env.USER_CWD = getCurrentWorkingDirectory();

  const sessionSource = getRuntimeSessionSource();
  if (sessionSource) env.LETTA_RUNTIME_SESSION_SOURCE = sessionSource;
  else delete env.LETTA_RUNTIME_SESSION_SOURCE;
  const environmentDeviceId = getRuntimeContext()?.environmentDeviceId?.trim();
  if (environmentDeviceId) {
    env.LETTA_RUNTIME_ENVIRONMENT_DEVICE_ID = environmentDeviceId;
  }
  if (!env.LETTA_ORGANIZATION_ID?.trim()) {
    const organizationId = peekOrganizationId();
    if (organizationId) {
      env.LETTA_ORGANIZATION_ID = organizationId;
    } else {
      void warmOrganizationId();
    }
  }
  const listenerConnectionId = getRuntimeContext()?.connectionId;
  if (listenerConnectionId?.startsWith("conn-")) {
    env[LISTENER_CONNECTION_ENV] = listenerConnectionId;
  }
  const actingUserId = getRuntimeActingUserId();
  if (actingUserId) {
    env[ACTING_USER_ID_ENV] = actingUserId;
  } else if (getRuntimeContext()?.suppressActingUserFallback) {
    delete env[ACTING_USER_ID_ENV];
  }

  let agentId: string | undefined;
  try {
    const resolvedAgentId = getCurrentAgentId();
    if (typeof resolvedAgentId === "string" && resolvedAgentId.trim()) {
      agentId = resolvedAgentId.trim();
    }
  } catch {}

  if (!agentId) {
    const fallbackAgentId = env.AGENT_ID || env.LETTA_AGENT_ID;
    if (typeof fallbackAgentId === "string" && fallbackAgentId.trim()) {
      agentId = fallbackAgentId.trim();
    }
  }

  if (agentId) {
    const exportedAgentId =
      resolveDetachedSubagentEnvAgentId(agentId, executionEnv) ?? agentId;
    env.LETTA_AGENT_ID = exportedAgentId;
    env.AGENT_ID = exportedAgentId;

    const agentName = getCurrentAgentName()?.trim() || env.AGENT_NAME?.trim();
    if (agentName) {
      env.AGENT_NAME = agentName;
    }

    try {
      const localBackendNoMemfs = isLocalBackendMemfsDisabledForProcess();
      const localBackendEnabled =
        process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL === "1" ||
        process.env.LETTA_LOCAL_BACKEND_EXPERIMENTAL?.toLowerCase() === "true";
      if (
        !localBackendNoMemfs &&
        (settingsManager.isMemfsEnabled(agentId) || localBackendEnabled)
      ) {
        const memoryDir = resolveScopedMemoryDir({ agentId });
        if (!memoryDir) {
          throw new Error("Unable to resolve memory directory");
        }
        env.LETTA_MEMORY_DIR = memoryDir;
        env.MEMORY_DIR = memoryDir;
      } else {
        const inheritedMemoryDir = executionEnv.MEMORY_DIR?.trim();
        const inheritedLettaMemoryDir = executionEnv.LETTA_MEMORY_DIR?.trim();
        const parentAgentId = executionEnv.LETTA_PARENT_AGENT_ID?.trim();
        const inheritedParentMemoryDir = parentAgentId
          ? getScopedMemoryFilesystemRoot(parentAgentId)
          : null;
        const inheritedParentAgentDir = inheritedParentMemoryDir
          ? path.dirname(inheritedParentMemoryDir)
          : null;
        const inheritedMemoryPath = inheritedMemoryDir
          ? path.resolve(inheritedMemoryDir)
          : null;
        const inheritedMemoryIsParentScoped =
          inheritedMemoryPath && inheritedParentMemoryDir
            ? inheritedMemoryPath === path.resolve(inheritedParentMemoryDir) ||
              Boolean(
                inheritedParentAgentDir &&
                  inheritedMemoryPath.startsWith(
                    `${path.resolve(inheritedParentAgentDir)}${path.sep}memory-worktrees${path.sep}`,
                  ),
              )
            : false;
        const inheritedMemoryExplicit =
          process.env.LETTA_MEMORY_DIR_EXPLICIT === "1";
        const memoryStoreDir = path.dirname(
          path.dirname(getScopedMemoryFilesystemRoot(agentId)),
        );
        const inheritedMemoryOutsideStore = Boolean(
          inheritedMemoryPath &&
            !inheritedMemoryPath.startsWith(
              `${path.resolve(memoryStoreDir)}${path.sep}`,
            ) &&
            inheritedMemoryPath !== path.resolve(memoryStoreDir),
        );

        if (
          inheritedMemoryDir &&
          (inheritedMemoryIsParentScoped ||
            (inheritedMemoryExplicit && inheritedMemoryOutsideStore))
        ) {
          env.MEMORY_DIR = inheritedMemoryDir;
          env.LETTA_MEMORY_DIR = inheritedLettaMemoryDir || inheritedMemoryDir;
        } else {
          delete env.LETTA_MEMORY_DIR;
          delete env.MEMORY_DIR;
        }
      }
    } catch {}

    const memoryIdentityDirs: string[] = [];
    if (env.MEMORY_DIR) {
      memoryIdentityDirs.push(env.MEMORY_DIR);
    }
    const parentAgentIdForGit = executionEnv.LETTA_PARENT_AGENT_ID?.trim();
    if (parentAgentIdForGit) {
      try {
        memoryIdentityDirs.push(
          getScopedMemoryFilesystemRoot(parentAgentIdForGit),
        );
      } catch {}
    }
    if (memoryIdentityDirs.length > 0) {
      applyMemoryGitIdentityEnv({
        env,
        authorName: agentName || exportedAgentId,
        authorEmail: `${exportedAgentId}@letta.com`,
        memoryDirs: memoryIdentityDirs,
        appendGitConfig: appendGitConfigEnv,
      });
    }
  }
  let convId: string | undefined;
  try {
    const resolved = getConversationId();
    if (resolved) convId = resolved;
  } catch {}
  if (!convId) {
    const fallback = env.LETTA_CONVERSATION_ID;
    if (typeof fallback === "string" && fallback.trim()) {
      convId = fallback.trim();
    }
  }
  if (convId) {
    env.LETTA_CONVERSATION_ID = convId;
    env.CONVERSATION_ID = convId;
  }

  if (!env.LETTA_API_KEY || !env.LETTA_BASE_URL) {
    try {
      const settings = settingsManager.getSettings();
      if (!env.LETTA_API_KEY && settings.env?.LETTA_API_KEY) {
        env.LETTA_API_KEY = settings.env.LETTA_API_KEY;
      }
      if (!env.LETTA_BASE_URL) {
        env.LETTA_BASE_URL = getServerUrl();
      }
    } catch {}
  }

  const nodeModulesDir = packageNodeModulesDir;
  if (nodeModulesDir) {
    const currentNodePath = env.NODE_PATH || "";
    env.NODE_PATH = currentNodePath
      ? `${nodeModulesDir}${shellPathDelimiter()}${currentNodePath}`
      : nodeModulesDir;
  }

  env.PAGER = "cat";
  env.GIT_PAGER = "cat";
  env.MANPAGER = "cat";

  if (!env.TERM) {
    env.TERM = "xterm-256color";
  }

  applyMemfsGitProxyEnv(env);
  if (sessionAccessToken) {
    applySessionMemfsGitAuthEnv(env, sessionAccessToken);
  }
  applyHostedMemfsGitHeaderEnv(env);

  return env;
}
