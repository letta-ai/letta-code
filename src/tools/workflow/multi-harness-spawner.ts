import { resolve } from "node:path";
import Ajv from "ajv";
import { resolveModel } from "@/agent/model-catalog";
import { resolveBackendMode } from "@/backend/backend-mode";
import { getCurrentWorkingDirectory } from "@/runtime-context";
import {
  type ExternalCodingAgentDependencies,
  formatExternalCodingAgentId,
  runExternalCodingAgent,
} from "@/tools/impl/external-coding-agent";
import { validateAgentOptions } from "./agent-options";
import { loadAgentSdk } from "./sdk-loader";
import {
  createSdkSpawner,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  JSON_PREAMBLE,
  parseJsonReply,
  type SdkSpawnerConfig,
} from "./sdk-spawner";
import type { SubagentSpawner } from "./types";
import { createWorkerWorktree, removeWorkerWorktree } from "./worker-worktree";

export interface ExternalHarnessConfig {
  parentAgentId: string;
  parentConversationId?: string;
  deps?: ExternalCodingAgentDependencies;
  runner?: typeof runExternalCodingAgent;
}

export interface MultiHarnessConfig extends ExternalHarnessConfig {
  letta?: SubagentSpawner | SdkSpawnerConfig;
}

export type MultiHarnessSpawner = SubagentSpawner & {
  cleanup(): Promise<void>;
};

export function createExternalHarnessSpawner(
  config: ExternalHarnessConfig,
): SubagentSpawner {
  const run = config.runner ?? runExternalCodingAgent;
  return async (request, signal, hooks) => {
    const options = validateAgentOptions(request.options);
    const { harness, json, schema } = options;
    if (!harness || harness === "letta")
      throw new Error("An external harness is required.");
    if (options.allowedTools || options.skills)
      throw new Error("allowedTools and skills require the Letta harness.");
    const validate = schema
      ? new Ajv({ strict: false, ownProperties: true }).compile(schema)
      : undefined;
    const prompt = [
      options.systemPrompt,
      request.prompt,
      json || schema ? JSON_PREAMBLE : undefined,
      schema && `JSON schema: ${JSON.stringify(schema)}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const controller = new AbortController();
    const combined = AbortSignal.any([
      signal,
      controller.signal,
      ...(hooks?.budgetSignal ? [hooks.budgetSignal] : []),
    ]);
    const timeoutMs = options.timeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
    const timer = setTimeout(
      () =>
        controller.abort(new Error(`Worker timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    const started = Date.now();
    let conversationId = options.conversationId;
    let calls = 0;
    try {
      combined.throwIfAborted();
      const result = await run(
        {
          type: harness,
          parentAgentId: config.parentAgentId,
          parentConversationId: config.parentConversationId,
          description: options.label,
          prompt,
          model: options.model,
          reasoningEffort: options.effort,
          resumeSessionId: conversationId,
          cwd: options.cwd,
          signal: combined,
          onStarted(id) {
            const prefix = formatExternalCodingAgentId(harness, "");
            conversationId = id.startsWith(prefix)
              ? id.slice(prefix.length)
              : id;
            hooks?.onStarted?.(conversationId);
          },
          onToolCall() {
            if (options.maxToolCalls && ++calls > options.maxToolCalls)
              controller.abort(new Error("Worker tool call limit exceeded."));
          },
        },
        {
          ...config.deps,
          ...(options.env
            ? { env: { ...process.env, ...config.deps?.env, ...options.env } }
            : {}),
        },
      );
      const stats = {
        conversationId: result.runtimeSessionId ?? conversationId,
        durationMs: result.durationMs ?? Date.now() - started,
        totalTokens: result.totalTokens,
        costUsd:
          result.costUsd ??
          (result.success || result.totalTokens ? null : undefined),
        text: result.report,
      };
      if (!result.success || combined.aborted) {
        return {
          ...stats,
          failed: true,
          value: null,
          error: combined.aborted ? String(combined.reason) : result.error,
        };
      }
      let value: unknown = result.report;
      if (json || schema) {
        try {
          value = parseJsonReply(result.report);
        } catch {
          return {
            ...stats,
            failed: true,
            value: null,
            error: "Subagent reply was not valid JSON.",
          };
        }
        if (validate && !validate(value))
          return {
            ...stats,
            failed: true,
            value: null,
            error: "Subagent reply did not match the JSON schema.",
          };
      }
      return { ...stats, failed: false, value };
    } catch (error) {
      return {
        failed: true,
        value: null,
        conversationId,
        error: String(combined.reason ?? error),
        durationMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createMultiHarnessSpawner(
  config: MultiHarnessConfig,
): MultiHarnessSpawner {
  const external = createExternalHarnessSpawner(config);
  let sdkWorker:
    | Promise<{ spawn: SubagentSpawner; cleanup(): Promise<void> }>
    | undefined;
  async function initializeSdk(settings: SdkSpawnerConfig) {
    const sdk = await loadAgentSdk();
    const client = sdk.createLocalClient(resolveBackendMode());
    settings.supportsAgentFreeResume = sdk.supportsAgentFreeResume;
    return {
      spawn: createSdkSpawner(client, settings),
      async cleanup() {
        await client[Symbol.asyncDispose]?.();
      },
    };
  }
  const spawn: SubagentSpawner = async (request, signal, hooks) => {
    const options = validateAgentOptions(request.options);
    const settings =
      typeof config.letta === "function" ? undefined : config.letta;
    let run = external;
    if (!options.harness || options.harness === "letta") {
      if (typeof config.letta === "function") run = config.letta;
      else {
        if (
          !settings &&
          !sdkWorker &&
          !options.model &&
          !options.conversationId
        )
          throw new Error("Pass a Letta model or configure a Letta spawner.");
        sdkWorker ??= initializeSdk(
          settings ?? {
            parentAgentId: config.parentAgentId,
            model: options.model ?? "",
            resolveModel,
            verifyPersistedRuns: resolveBackendMode() === "api",
            localModelCatalog: resolveBackendMode() === "local",
          },
        );
        run = (await sdkWorker).spawn;
      }
    } else if (
      settings?.allowedModels ||
      settings?.allowedTools ||
      settings?.defaultWorkerTools
    ) {
      throw new Error(
        "External workers cannot enforce Letta model or tool allowlists.",
      );
    }
    signal.throwIfAborted();
    const base = settings?.cwd ?? getCurrentWorkingDirectory();
    const cwd = resolve(base, options.cwd ?? ".");
    const worktree = options.worktree;
    options.cwd = worktree ? await createWorkerWorktree(cwd, worktree) : cwd;
    try {
      hooks?.onWorkspace?.(options.cwd, worktree === true);
      return await run({ ...request, options }, signal, hooks);
    } finally {
      if (worktree === true && !hooks?.onWorkspace)
        await removeWorkerWorktree(options.cwd);
    }
  };
  return Object.assign(spawn, {
    async cleanup() {
      await (await sdkWorker)?.cleanup();
    },
  });
}
