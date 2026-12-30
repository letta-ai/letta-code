import { createInterface } from "node:readline";
import { spawnManagedWorkloadProcess } from "@/agent/subagents/subagent-process";
import { scrubSecretsFromString } from "@/tools/secret-substitution";
import { withNativeCliPath } from "@/utils/native-cli-env";
import { isRecord } from "@/utils/type-guards";
import { listAntigravityModels } from "./antigravity-acp";
import { listCodexModels } from "./codex-app-server";
import { cursorReasoningParameter } from "./cursor-reasoning-param";
import { listCursorModels } from "./cursor-session";
import { resolveExternalWorkerSecrets } from "./external-coding-agent";
import { OpenCodeServer } from "./opencode-server";

interface WorkerModel {
  id: string;
  display_name: string;
  description?: string;
  aliases?: string[];
  reasoning_efforts?: string[];
}

async function listClaudeModels(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<unknown[]> {
  const controller = new AbortController();
  const running = await spawnManagedWorkloadProcess(
    "claude",
    [
      "--print",
      "--verbose",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--no-session-persistence",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--settings",
      '{"disableAllHooks":true}',
    ],
    { cwd, env, signal: controller.signal },
  );
  const timer = setTimeout(() => controller.abort(), 30_000);
  const lines = createInterface({ input: running.process.stdout });
  let stderr = "";
  running.process.once("error", (error) => {
    stderr = error.message;
  });
  running.process.stderr.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-2000);
  });
  running.process.stdin.on("error", () => {});
  running.process.stdin.end(
    `${JSON.stringify({
      type: "control_request",
      request_id: "models",
      request: { subtype: "initialize" },
    })}\n`,
  );
  async function readModels(): Promise<unknown[]> {
    for await (const line of lines) {
      const message: unknown = JSON.parse(line);
      if (!isRecord(message) || message.type !== "control_response") continue;
      const response = message.response;
      if (!isRecord(response) || response.request_id !== "models") continue;
      if (response.subtype === "error") throw new Error(String(response.error));
      const result = response.response;
      if (!isRecord(result) || !Array.isArray(result.models))
        throw new Error("Claude Code did not return a model catalog");
      return result.models;
    }
    throw new Error(
      controller.signal.aborted
        ? "Claude Code model discovery timed out"
        : `Claude Code exited without a model catalog: ${stderr}`,
    );
  }
  try {
    return await Promise.race([
      readModels(),
      running.completion.then(() => {
        throw new Error(
          controller.signal.aborted
            ? "Claude Code model discovery timed out"
            : `Claude Code exited without a model catalog: ${stderr}`,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    lines.close();
    controller.abort();
    await running.completion;
  }
}

async function listNativeModels(
  worker: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<unknown[]> {
  if (worker === "codex") return listCodexModels(cwd, env);
  if (worker === "cursor") {
    const models = await listCursorModels(cwd, env);
    return models.map((model) => ({
      ...model,
      supportedEffortLevels: cursorReasoningParameter(
        model.parameters,
      )?.values?.map((entry) => entry.value),
    }));
  }
  if (worker === "antigravity") return listAntigravityModels(cwd, env);
  return listClaudeModels(cwd, env);
}

export interface ExternalWorkerModelDependencies {
  env?: NodeJS.ProcessEnv;
  listNativeModels?: typeof listNativeModels;
}

export async function listExternalWorkerModels(
  worker: string,
  deps: ExternalWorkerModelDependencies = {},
): Promise<{
  worker: string;
  computer: "local";
  cwd: string;
  models: WorkerModel[];
}> {
  if (
    !["claude-code", "codex", "opencode", "cursor", "antigravity"].includes(
      worker,
    )
  )
    throw new Error(
      "--worker must be claude-code, codex, opencode, cursor, or antigravity",
    );
  const baseEnv = deps.env ?? process.env;
  const agentId = baseEnv.AGENT_ID ?? baseEnv.LETTA_AGENT_ID;
  const secrets = agentId
    ? await resolveExternalWorkerSecrets(agentId)
    : undefined;
  const env = withNativeCliPath({ ...baseEnv, ...secrets?.env });
  const cwd = process.cwd();
  const models: WorkerModel[] = [];
  try {
    if (worker === "opencode") {
      const server = await OpenCodeServer.start(cwd, env);
      try {
        await server.connect();
        const catalog = await server.request<{
          providers: {
            id: string;
            models: Record<string, { name: string; variants?: unknown }>;
          }[];
        }>("/config/providers");
        for (const provider of catalog.providers) {
          for (const [id, model] of Object.entries(provider.models)) {
            const variants = isRecord(model.variants)
              ? Object.keys(model.variants)
              : [];
            models.push({
              id: `${provider.id}/${id}`,
              display_name: model.name,
              ...(variants.length && { reasoning_efforts: variants }),
            });
          }
        }
      } finally {
        await server.close();
      }
    } else {
      const catalog = await (deps.listNativeModels ?? listNativeModels)(
        worker,
        cwd,
        env,
      );
      for (const model of catalog) {
        if (!isRecord(model))
          throw new Error("Invalid native model catalog entry");
        const id =
          worker === "codex"
            ? model.model
            : worker === "cursor" || worker === "antigravity"
              ? model.id
              : model.value;
        if (typeof id !== "string" || typeof model.displayName !== "string")
          throw new Error(
            "Native model catalog entry is missing its ID or name",
          );
        const levels =
          worker === "codex" && Array.isArray(model.supportedReasoningEfforts)
            ? model.supportedReasoningEfforts
                .filter(isRecord)
                .map((entry) => entry.reasoningEffort)
            : model.supportedEffortLevels;
        const efforts =
          model.supportsEffort !== false && Array.isArray(levels)
            ? levels.filter(
                (level) => typeof level === "string" && level.length > 0,
              )
            : [];
        const aliases = Array.isArray(model.aliases)
          ? model.aliases.filter((alias) => typeof alias === "string")
          : [];
        models.push({
          id,
          display_name: model.displayName,
          ...(typeof model.description === "string" && {
            description: model.description,
          }),
          ...(aliases.length > 0 && { aliases }),
          ...(efforts.length > 0 && { reasoning_efforts: efforts }),
        });
      }
    }
    return { worker, computer: "local", cwd, models };
  } catch (error) {
    throw new Error(
      scrubSecretsFromString(
        error instanceof Error ? error.message : String(error),
        secrets?.secretEnv ?? {},
      ),
    );
  }
}
