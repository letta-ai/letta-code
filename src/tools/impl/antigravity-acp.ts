import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  type RunningSubagentProcess,
  spawnManagedWorkloadProcess,
} from "@/agent/subagents/subagent-process";
import { MCP_RELAY_ENV_NAMES } from "@/utils/mcp-relay-env";
import { isRecord } from "@/utils/type-guards";
import { getVersion } from "@/version";
import { discoverMcpServers } from "./cloud-tools-config";
import { stageExternalSkillWorkspaces } from "./external-skill-workspaces";

type RecordValue = Record<string, unknown>;

export class AntigravityRpcError extends Error {
  constructor(
    message: string,
    readonly code: unknown,
  ) {
    super(message);
  }
}

async function withAcpTimeout<T>(
  promise: Promise<T>,
  method: string,
  timeout: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Antigravity ${method} timed out`)),
          timeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function withAntigravityAcp<T>(
  workspace: { cwd: string; skillRoots?: readonly string[] },
  env: NodeJS.ProcessEnv,
  run: (client: AntigravityAcp) => Promise<T>,
): Promise<T> {
  await using skills = await stageExternalSkillWorkspaces(
    workspace.skillRoots ?? [],
    ".agents",
  );
  const temp = await mkdtemp(join(tmpdir(), "letta-agy-acp-"));
  try {
    const client = await AntigravityAcp.start(
      workspace.cwd,
      {
        ...env,
        TMPDIR: temp,
        ...(process.platform === "win32" && { TEMP: temp, TMP: temp }),
      },
      skills.directories,
    );
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

class AntigravityAcp {
  private readonly lines;
  private readonly pending = new Map<
    number,
    { resolve: (result: RecordValue) => void; reject: (error: Error) => void }
  >();
  private error?: Error;
  private diagnostic = "";
  private nextId = 0;
  onUpdate?: (params: RecordValue) => void;
  onPermission?: (params: RecordValue) => RecordValue;

  static async start(
    cwd: string,
    env: NodeJS.ProcessEnv,
    directories: readonly string[],
  ) {
    const controller = new AbortController();
    const running = await spawnManagedWorkloadProcess(
      "agy",
      ["acp", ...directories.flatMap((dir) => ["--add-dir", dir])],
      {
        cwd,
        env,
        signal: controller.signal,
      },
    );
    return new AntigravityAcp(controller, running);
  }

  private constructor(
    private readonly controller: AbortController,
    private readonly running: RunningSubagentProcess,
  ) {
    const child = this.running.process;
    child.on("error", (error: NodeJS.ErrnoException) => {
      this.fail(
        error.code === "ENOENT"
          ? new Error("Required executable 'agy' was not found on PATH")
          : error,
      );
    });
    child.stderr.on("data", (chunk) => {
      this.diagnostic = (this.diagnostic + chunk).slice(-2048);
    });
    child.stdin.on("error", (error) => this.fail(error));
    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => {
      try {
        this.receive(line);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    void this.running.completion.then(({ exitCode, exitSignal }) => {
      const detail = this.diagnostic.trim();
      this.fail(
        new Error(
          `Antigravity ACP exited (code ${exitCode}, signal ${exitSignal})${detail ? `: ${detail}` : ""}`,
        ),
      );
    });
  }

  private fail(error: Error) {
    this.error ??= error;
    for (const entry of this.pending.values()) entry.reject(this.error);
    this.pending.clear();
  }

  private write(message: RecordValue) {
    this.running.process.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
    );
  }

  private receive(line: string) {
    if (!line.trim().startsWith("{")) return;
    const message: unknown = JSON.parse(line);
    if (!isRecord(message) || message.jsonrpc !== "2.0") return;
    const { id, method, params, result, error } = message;
    if (typeof method === "string") {
      if (typeof id === "string" || typeof id === "number") {
        if (method === "session/request_permission") {
          const outcome = isRecord(params)
            ? this.onPermission?.(params)
            : undefined;
          this.write({
            id,
            result: { outcome: outcome ?? { outcome: "cancelled" } },
          });
        } else {
          this.write({
            id,
            error: { code: -32601, message: "Method not supported" },
          });
        }
      } else if (method === "session/update" && isRecord(params)) {
        this.onUpdate?.(params);
      }
      return;
    }
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    this.pending.delete(id);
    if (isRecord(error))
      entry?.reject(
        new AntigravityRpcError(
          String(error.message ?? "Antigravity ACP request failed"),
          error.code,
        ),
      );
    else entry?.resolve(isRecord(result) ? result : {});
  }

  async request(
    method: string,
    params: RecordValue,
    timeout: number | "activity" = 30_000,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    if (this.error) throw this.error;
    const id = ++this.nextId;
    const result = new Promise<RecordValue>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
    const abort = () => this.pending.get(id)?.reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await (timeout === "activity"
        ? result
        : withAcpTimeout(result, method, timeout));
    } finally {
      signal?.removeEventListener("abort", abort);
      this.pending.delete(id);
    }
  }

  notify(method: string, params: RecordValue) {
    if (!this.error) this.write({ method, params });
  }

  async close() {
    this.running.process.stdin.end();
    try {
      await withAcpTimeout(this.running.completion, "shutdown", 1_000);
    } catch {
      this.controller.abort();
      await this.running.completion;
    } finally {
      this.lines.close();
    }
  }
}

async function antigravityServers(env: NodeJS.ProcessEnv) {
  const { cloud, browser } = await discoverMcpServers(env);
  if (!cloud && !browser) return [];
  const names = new Set<string>();
  const home = env.HOME || env.USERPROFILE || homedir();
  try {
    const profile = JSON.parse(
      await readFile(
        join(home, ".gemini", "config", "mcp_config.json"),
        "utf8",
      ),
    );
    if (isRecord(profile?.mcpServers))
      for (const name of Object.keys(profile.mcpServers)) names.add(name);
  } catch {}
  return [browser, cloud].flatMap((server) => {
    if (!server || names.has(server.name)) return [];
    names.add(server.name);
    return [
      {
        name: server.name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {})
          .filter(([name]) => !MCP_RELAY_ENV_NAMES.includes(name))
          .map(([name, value]) => ({ name, value })),
      },
    ];
  });
}

export async function openAntigravitySession(
  client: AntigravityAcp,
  cwd: string,
  apiKey: boolean,
  sessionId?: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
) {
  const request = (method: string, params: RecordValue) =>
    client.request(method, params, undefined, signal);
  const init = await request("initialize", {
    protocolVersion: 1,
    clientInfo: { name: "letta-code", version: getVersion() },
    clientCapabilities: { session: { notices: {}, compaction: {} } },
  });
  if (init.protocolVersion !== 1)
    throw new Error("Antigravity did not negotiate ACP v1");
  try {
    await request("authenticate", {
      methodId: apiKey ? "gemini-api-key" : "oauth-personal",
    });
  } catch (error) {
    if (
      !apiKey &&
      error instanceof AntigravityRpcError &&
      (error.code === -32000 ||
        /sign.in|login|unauthenticated|credentials/i.test(error.message))
    )
      throw new Error(
        "Antigravity is not signed in: run agy acp --login to authenticate",
      );
    throw error;
  }
  const agent = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
  const capabilities = isRecord(agent.sessionCapabilities)
    ? agent.sessionCapabilities
    : {};
  const resume = isRecord(capabilities.resume);
  if (
    sessionId &&
    !resume &&
    agent.loadSession !== true &&
    !isRecord(capabilities.load)
  )
    throw new Error("Antigravity does not support session resume or load");
  const version =
    isRecord(init.agentInfo) && typeof init.agentInfo.version === "string"
      ? /^(\d+)\.(\d+)\.(\d+)/.exec(init.agentInfo.version)
      : null;
  const atLeastVersion = (major: number, minor: number, patch: number) =>
    !!version &&
    (Number(version[1]) > major ||
      (Number(version[1]) === major &&
        (Number(version[2]) > minor ||
          (Number(version[2]) === minor && Number(version[3]) >= patch))));
  const mcpServers = env ? await antigravityServers(env) : [];
  const params = {
    cwd,
    mcpServers,
    ...(atLeastVersion(1, 5, 26) &&
      mcpServers.length && {
        _meta: {
          antigravity: {
            eagerMcpServers: mcpServers.map((server) => server.name),
          },
        },
      }),
  };
  const setup = sessionId
    ? await request(resume ? "session/resume" : "session/load", {
        ...params,
        sessionId,
      })
    : await request("session/new", params);
  return {
    setup,
    supportsImages:
      isRecord(agent.promptCapabilities) &&
      agent.promptCapabilities.image === true,
    liveSteering: atLeastVersion(1, 5, 0),
    canClose: isRecord(capabilities.close),
  };
}

export function antigravityConfig(setup: RecordValue, category: string) {
  if (!Array.isArray(setup.configOptions)) return undefined;
  const selects = setup.configOptions.filter(
    (option): option is RecordValue & { id: string } =>
      isRecord(option) &&
      option.type === "select" &&
      typeof option.id === "string" &&
      !!option.id,
  );
  return (
    selects.find((option) => option.category === category) ??
    selects.find((option) => option.id === category && !option.category)
  );
}

export function flattenAntigravityOptions(options: unknown) {
  return Array.isArray(options)
    ? options
        .filter(isRecord)
        .flatMap((option) =>
          Array.isArray(option.options)
            ? option.options.filter(isRecord)
            : [option],
        )
    : [];
}

export function antigravityModelOptions(setup: RecordValue) {
  const config = antigravityConfig(setup, "model");
  const models = isRecord(setup.models) ? setup.models : undefined;
  const legacy = Array.isArray(models?.availableModels)
    ? models.availableModels.filter(isRecord).map((entry) => ({
        ...entry,
        value: entry.modelId,
      }))
    : [];
  function selectable(entries: RecordValue[]) {
    return entries.flatMap(({ value, name, description }) =>
      typeof value === "string" && value
        ? [
            {
              id: value,
              displayName: typeof name === "string" && name ? name : value,
              description,
            },
          ]
        : [],
    );
  }
  return {
    config,
    current: config?.currentValue ?? models?.currentModelId,
    offered: selectable(flattenAntigravityOptions(config?.options)),
    legacy: selectable(legacy),
  };
}

export async function listAntigravityModels(
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  return withAntigravityAcp({ cwd }, env, async (client) => {
    const { setup, canClose } = await openAntigravitySession(
      client,
      cwd,
      !!env.GEMINI_API_KEY,
    );
    try {
      const { current, offered, legacy } = antigravityModelOptions(setup);
      const thinking = antigravityConfig(setup, "thought_level");
      const levels = flattenAntigravityOptions(thinking?.options).map(
        (option) => option.value,
      );
      return (offered.length ? offered : legacy).map((model) => ({
        ...model,
        ...(model.id === current && { supportedEffortLevels: levels }),
      }));
    } finally {
      if (canClose && typeof setup.sessionId === "string")
        await client
          .request("session/close", { sessionId: setup.sessionId }, 1_000)
          .catch(() => {});
    }
  });
}
