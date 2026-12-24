import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import {
  isContextOverflow,
  isRecoverableLength,
  normalizeContext,
} from "@earendil-works/pi-ai";
import {
  clampMaxTokensToContext,
  resolveSamplingParams,
} from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  emptyLocalUsage,
  type LocalAssistantMessage,
  type LocalCompactionStats,
  type LocalMessage,
} from "@/backend/local/local-message";
import { resolveAvailableLocalModelForTurn } from "@/backend/local/local-model-config";
import { debugLog } from "@/utils/debug";
import { isRecord } from "@/utils/type-guards";
import { isContextWindowOverflowError } from "./context-window-overflow";
import {
  isRetryableLocalProviderError,
  localProviderRetryDelayMs,
  localProviderRetryMessage,
  normalizeLocalProviderError,
} from "./local-provider-errors";
import {
  elideImagePayloadsForProviderRetry,
  isOversizedPayloadTransportFailure,
} from "./pi-image-elision";
import { toPiMessages, toPiTools } from "./pi-messages";
import {
  applyPiEnvOverrides,
  type ResolvedPiModel,
  reasoningForSettings,
  resolvePiModelForAgent,
  samplingOptionsForSettings,
} from "./pi-model-factory";
import { LocalPiModelsRuntime } from "./pi-models-runtime";
import { resolvePiRequestHeaders } from "./pi-request-headers";
import { isPiModelOutputEvent } from "./pi-stream-output";
import type {
  LlmEndErrorInfo,
  LlmEndInfo,
  LlmStartInfo,
  ProviderStreamAdapter,
  ProviderStreamEvent,
  ProviderTurnInput,
} from "./provider-turn-executor";
import {
  contextCompactionThreshold,
  contextTokensFromUsage,
  estimateProviderContextTokens,
  estimateProviderPromptFloorTokens,
  providerLettaChunk,
  providerLocalMessage,
  providerStreamPart,
} from "./provider-turn-executor";

const LOCAL_PROVIDER_MAX_RETRIES = 3;
const LOCAL_PROVIDER_ADAPTIVE_IMAGE_ELISION_AFTER_RETRIES =
  LOCAL_PROVIDER_MAX_RETRIES - 1;
const LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS = 3;

export type PiStreamFunction = (
  model: Model<string>,
  context: Context,
  options?: SimpleStreamOptions & Record<string, unknown>,
) => AsyncIterable<AssistantMessageEvent> & {
  result(): Promise<AssistantMessage>;
};

export interface LocalContextPressure {
  contextWindow: number;
  maxMessageTokens?: number;
}

export interface LocalTurnCompaction {
  uiMessages: LocalMessage[];
  summary: string;
  stats?: LocalCompactionStats;
  systemPrompt?: string;
}

function inputAfterCompaction(
  input: ProviderTurnInput,
  compaction: LocalTurnCompaction,
): ProviderTurnInput {
  return {
    ...input,
    uiMessages: compaction.uiMessages,
    systemPrompt: compaction.systemPrompt ?? input.systemPrompt,
  };
}

export interface PiStreamAdapterOptions {
  stream?: PiStreamFunction;
  abortSignal?: AbortSignal;
  localProviderAuthStorageDir?: string;
  modelsRuntime?: LocalPiModelsRuntime;
  onContextWindowOverflow?: (
    input: ProviderTurnInput,
    error: unknown,
  ) => Promise<LocalTurnCompaction | null>;
  onContextPressure?: (
    input: ProviderTurnInput,
    pressure: LocalContextPressure,
  ) => Promise<LocalTurnCompaction | null>;
  onLlmStart?: (info: LlmStartInfo) => void | Promise<void>;
  onLlmEnd?: (info: LlmEndInfo) => void | Promise<void>;
}

class PiProviderError extends Error {
  readonly assistant: AssistantMessage;
  readonly statusCode?: number;

  constructor(assistant: AssistantMessage) {
    super(assistant.errorMessage ?? "Unknown local provider error");
    this.name = "PiProviderError";
    this.assistant = assistant;
    const status = assistant.diagnostics
      ?.map(
        (diagnostic) =>
          diagnostic.details?.statusCode ?? diagnostic.details?.status,
      )
      .find((value): value is number => typeof value === "number");
    this.statusCode = status;
  }
}

async function sleepWithAbort(
  delayMs: number,
  abortSignal: AbortSignal | undefined,
): Promise<void> {
  if (delayMs <= 0) return;
  if (abortSignal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      abortSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(new DOMException("Aborted", "AbortError"));
    };
    abortSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

function providerContext(input: ProviderTurnInput): Context {
  const tools = toPiTools(input.clientTools);
  const messages = toPiMessages(input.uiMessages);
  if (input.midConversationSystemPrompt) {
    messages.push({
      role: "system",
      content: input.midConversationSystemPrompt,
      timestamp: Date.now(),
    });
  }
  return {
    systemPrompt: input.systemPrompt ?? input.agent.system,
    messages,
    ...(tools ? { tools } : {}),
  };
}

function contextPressure(
  input: ProviderTurnInput,
  model: Model<string>,
  context: Context,
  reportedTokens = 0,
): LocalContextPressure | null {
  const { contextWindow } = model;
  const threshold = contextCompactionThreshold(contextWindow);
  if (threshold === undefined) return null;
  const transcript = normalizeContext(context);
  const contextTokens = Math.max(
    reportedTokens,
    estimateProviderContextTokens(input) ?? 0,
    estimateContextTokens(transcript).tokens,
  );
  const reserve = Math.min(model.maxTokens, contextWindow - threshold);
  const available =
    model.api === "bedrock-converse-stream"
      ? reserve
      : clampMaxTokensToContext(model, transcript, reserve);
  if (available < reserve) {
    const floor = normalizeContext({
      ...context,
      messages: context.messages.filter((message) => message.role === "system"),
    });
    const room = clampMaxTokensToContext(model, floor, contextWindow);
    const maxMessageTokens = Math.max(
      room - reserve,
      contextCompactionThreshold(room) ?? 0,
    );
    if (available < room - maxMessageTokens) {
      return { contextWindow, maxMessageTokens };
    }
  }
  return contextTokens > threshold ? { contextWindow } : null;
}

function assertPromptFloorFitsContextWindow(
  input: ProviderTurnInput,
  model: { id: string; provider?: string; contextWindow?: number },
): void {
  const contextWindow = model.contextWindow;
  if (
    typeof contextWindow !== "number" ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0
  ) {
    return;
  }
  const floorTokens = estimateProviderPromptFloorTokens(input);
  if (floorTokens <= contextWindow) return;

  const remedy =
    model.provider === "ollama"
      ? `Raise the served window (for example OLLAMA_CONTEXT_LENGTH=${nextPowerOfTwoAtLeast(floorTokens)} ollama serve)`
      : "Raise the engine's context window";
  throw new Error(
    `The system prompt and tool definitions need about ${floorTokens.toLocaleString()} tokens, ` +
      `but "${model.id}" is served with a ${contextWindow.toLocaleString()}-token context window. ` +
      `The engine would silently truncate the prompt, dropping memory and persona before the model sees them. ` +
      `${remedy}, or reduce what the prompt carries (fewer installed skills, a smaller toolset).`,
  );
}

function nextPowerOfTwoAtLeast(value: number): number {
  let size = 8192;
  while (size < value && size < 1_048_576) size *= 2;
  return size;
}

function boolValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function serviceTierForSettings(
  model: Model<string>,
  modelSettings: Record<string, unknown>,
): "priority" | undefined {
  if (model.api !== "openai-codex-responses") return undefined;
  return modelSettings.service_tier === "priority" ? "priority" : undefined;
}

function toLocalAssistantMessage(
  message: AssistantMessage,
  input: ProviderTurnInput,
): LocalAssistantMessage {
  return {
    id: message.responseId ?? `local-assistant-${Date.now()}`,
    role: "assistant",
    content: message.content,
    api: message.api,
    provider: message.provider,
    model: message.model,
    ...(message.responseModel ? { responseModel: message.responseModel } : {}),
    ...(message.responseId ? { responseId: message.responseId } : {}),
    ...(message.providerThinkingLevel
      ? { providerThinkingLevel: message.providerThinkingLevel }
      : {}),
    ...(message.diagnostics ? { diagnostics: message.diagnostics } : {}),
    usage: message.usage ?? emptyLocalUsage(),
    stopReason: message.stopReason,
    ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
    timestamp: message.timestamp,
    metadata: {
      agent_id: input.agentId,
      conversation_id: input.conversationId,
      provider: {
        provider_id: message.provider,
        model_id: message.model,
        ...(message.responseId ? { response_id: message.responseId } : {}),
        usage: message.usage,
      },
    },
  };
}

function llmEndErrorFromError(error: unknown): {
  error: LlmEndErrorInfo;
  stopReason: string;
} {
  const info = normalizeLocalProviderError(error);
  return {
    error: {
      message: info.message,
      detail: info.detail,
      errorType: info.error_type,
      retryable: info.retryable,
    },
    stopReason: info.stop_reason,
  };
}

function isOverflowError(error: unknown, contextWindow?: number): boolean {
  if (error instanceof PiProviderError) {
    return isContextOverflow(error.assistant, contextWindow);
  }
  return isContextWindowOverflowError(error);
}

export class PiStreamAdapter implements ProviderStreamAdapter {
  private readonly runStream: PiStreamFunction;
  private readonly abortSignal?: AbortSignal;
  private readonly localProviderAuthStorageDir?: string;
  private readonly modelsRuntime: LocalPiModelsRuntime;
  private readonly onContextWindowOverflow?: PiStreamAdapterOptions["onContextWindowOverflow"];
  private readonly onContextPressure?: PiStreamAdapterOptions["onContextPressure"];
  private readonly onLlmStart?: PiStreamAdapterOptions["onLlmStart"];
  private readonly onLlmEnd?: PiStreamAdapterOptions["onLlmEnd"];

  constructor(options: PiStreamAdapterOptions = {}) {
    this.modelsRuntime =
      options.modelsRuntime ??
      new LocalPiModelsRuntime({
        storageDir: options.localProviderAuthStorageDir,
      });
    this.runStream =
      options.stream ??
      ((model, context, streamOptions) =>
        model.api === "bedrock-converse-stream"
          ? this.modelsRuntime.stream(model, context, streamOptions as never)
          : this.modelsRuntime.streamSimple(model, context, streamOptions));
    this.abortSignal = options.abortSignal;
    this.localProviderAuthStorageDir = options.localProviderAuthStorageDir;
    this.onContextWindowOverflow = options.onContextWindowOverflow;
    this.onContextPressure = options.onContextPressure;
    this.onLlmStart = options.onLlmStart;
    this.onLlmEnd = options.onLlmEnd;
  }

  private async *emitCompactionChunks(
    compaction: { summary: string; stats?: LocalCompactionStats },
    fallbackTrigger: string,
  ): AsyncIterable<ProviderStreamEvent> {
    const trigger = compaction.stats?.trigger ?? fallbackTrigger;
    yield providerLettaChunk({
      message_type: "event_message",
      event_type: "compaction",
      event_data: { trigger },
    } as never);
    yield providerLettaChunk({
      message_type: "summary_message",
      summary: compaction.summary,
      ...(compaction.stats ? { compaction_stats: compaction.stats } : {}),
    } as never);
  }

  private async resolveModel(
    input: ProviderTurnInput,
  ): Promise<ResolvedPiModel> {
    const localModel = await resolveAvailableLocalModelForTurn({
      model: input.agent.model,
      modelSettings: input.agent.model_settings,
      storageDir: this.localProviderAuthStorageDir,
      modelsRuntime: this.modelsRuntime,
    });
    return resolvePiModelForAgent(localModel.model, localModel.modelSettings, {
      localProviderAuthStorageDir: this.localProviderAuthStorageDir,
      modelsRuntime: this.modelsRuntime,
      ...(this.abortSignal ? { abortSignal: this.abortSignal } : {}),
    });
  }

  private async *streamOnce(
    input: ProviderTurnInput,
    resolved: ResolvedPiModel,
    context: Context,
  ): AsyncIterable<ProviderStreamEvent> {
    assertPromptFloorFitsContextWindow(input, resolved.model);
    const reasoning = reasoningForSettings(
      input.agent.model_settings,
      input.agent.model,
      resolved.model,
    );
    const headers = resolvePiRequestHeaders({
      configuredHeaders: resolved.headers,
      requestKind: "turn",
    });
    const options: SimpleStreamOptions & Record<string, unknown> = {
      ...resolved.providerOptions,
      ...(resolved.apiKey ? { apiKey: resolved.apiKey } : {}),
      ...(resolved.timeout !== false ? { timeoutMs: resolved.timeout } : {}),
      headers,
      ...(this.abortSignal ? { signal: this.abortSignal } : {}),
      maxRetries: 0,
      sessionId: input.conversationId,
      ...samplingOptionsForSettings(input.agent.model_settings),
      ...(reasoning ? { reasoning } : {}),
      ...(serviceTierForSettings(resolved.model, input.agent.model_settings)
        ? {
            serviceTier: serviceTierForSettings(
              resolved.model,
              input.agent.model_settings,
            ),
          }
        : {}),
      ...(boolValue(input.agent.model_settings.parallel_tool_calls) !==
      undefined
        ? {
            parallelToolCalls: boolValue(
              input.agent.model_settings.parallel_tool_calls,
            ),
          }
        : {}),
    };
    const verbosity = input.agent.model_settings.verbosity;
    if (verbosity === "low" || verbosity === "medium" || verbosity === "high") {
      if (resolved.model.api === "openai-responses") {
        const sampling = resolveSamplingParams(
          resolved.model,
          reasoning ?? "off",
          options.samplingParams,
        );
        options.samplingParams = {
          ...sampling,
          text: {
            ...(isRecord(sampling?.text) ? sampling.text : {}),
            verbosity,
          },
        };
      } else if (resolved.model.api === "openai-codex-responses") {
        options.onPayload = (payload) => {
          if (!isRecord(payload)) return;
          return {
            ...payload,
            text: {
              ...(isRecord(payload.text) ? payload.text : {}),
              verbosity,
            },
          };
        };
      }
    }

    const restoreEnv = applyPiEnvOverrides(resolved.envOverrides);
    const llmStartedAt = Date.now();
    let llmEnded = false;
    const emitLlmEnd = async (
      info: Omit<
        LlmEndInfo,
        "agentId" | "conversationId" | "durationMs" | "model"
      >,
    ): Promise<void> => {
      llmEnded = true;
      await this.onLlmEnd?.({
        agentId: input.agentId,
        conversationId: input.conversationId,
        model: input.agent.model,
        durationMs: Date.now() - llmStartedAt,
        ...info,
      });
    };
    try {
      await this.onLlmStart?.({
        agentId: input.agentId,
        conversationId: input.conversationId,
        model: input.agent.model,
        messageCount: context.messages.length,
        contextWindow: resolved.model.contextWindow,
      });
      const result = this.runStream(
        resolved.model as Model<string>,
        context,
        options,
      );

      let streamError: unknown;
      let finalMessage: AssistantMessage | undefined;
      for await (const part of result) {
        if (part.type === "error") {
          const error = new PiProviderError(part.error);
          if (
            isOverflowError(error, resolved.model.contextWindow) ||
            isRetryableLocalProviderError(error)
          ) {
            streamError = error;
            break;
          }
          if (part.error.content.length > 0) {
            yield providerLocalMessage(
              toLocalAssistantMessage(part.error, input),
            );
          }
        }
        if (part.type === "done") finalMessage = part.message;
        yield providerStreamPart(part, resolved.model);
      }

      if (streamError) throw streamError;
      finalMessage ??= await result.result();
      const finalMessageError =
        finalMessage.stopReason === "error" ||
        finalMessage.stopReason === "aborted"
          ? llmEndErrorFromError(new PiProviderError(finalMessage)).error
          : undefined;
      await emitLlmEnd({
        stopReason: finalMessage.stopReason,
        usage: {
          promptTokens: finalMessage.usage.input,
          completionTokens: finalMessage.usage.output,
          totalTokens: finalMessage.usage.totalTokens,
        },
        ...(finalMessageError ? { error: finalMessageError } : {}),
      });
      if (
        finalMessage.stopReason === "error" ||
        finalMessage.stopReason === "aborted"
      ) {
        throw new PiProviderError(finalMessage);
      }
    } catch (error) {
      if (!llmEnded) {
        const endError = llmEndErrorFromError(error);
        await emitLlmEnd({
          stopReason: endError.stopReason,
          usage: null,
          error: endError.error,
        });
      }
      throw error;
    } finally {
      restoreEnv();
    }
  }

  async *stream(input: ProviderTurnInput): AsyncIterable<ProviderStreamEvent> {
    let activeInput = input;
    let preflightCompactionChecked = false;
    let retriedLength = false;
    let contextOverflowCompactions = 0;
    let transientRetries = 0;

    while (true) {
      const resolved = await this.resolveModel(activeInput);
      const context = providerContext(activeInput);
      if (!preflightCompactionChecked && this.onContextPressure) {
        preflightCompactionChecked = true;
        const pressure = contextPressure(activeInput, resolved.model, context);
        const compaction =
          pressure && (await this.onContextPressure(activeInput, pressure));
        if (compaction) {
          activeInput = inputAfterCompaction(activeInput, compaction);
          yield* this.emitCompactionChunks(compaction, "context_window_limit");
          continue;
        }
      }

      let emittedModelOutput = false;
      let emittedLocalMessage = false;
      let cutoff: Extract<AssistantMessageEvent, { type: "done" }> | undefined;
      try {
        for await (const event of this.streamOnce(
          activeInput,
          resolved,
          context,
        )) {
          if (event.type === "provider-part" && event.part.type === "done") {
            if (
              event.part.reason === "length" &&
              !emittedModelOutput &&
              !retriedLength &&
              this.onContextPressure &&
              isRecoverableLength(event.part.message, resolved.model.maxTokens)
            ) {
              cutoff = event.part;
              continue;
            }
            emittedModelOutput = true;
            emittedLocalMessage = true;
            yield providerLocalMessage(
              toLocalAssistantMessage(event.part.message, activeInput),
            );
          }
          if (isPiModelOutputEvent(event)) emittedModelOutput = true;
          if (event.type === "local-message") emittedLocalMessage = true;
          yield event;
        }
      } catch (error) {
        if (isOverflowError(error)) {
          if (
            !this.onContextWindowOverflow ||
            contextOverflowCompactions >= LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS
          ) {
            throw error;
          }
          const compaction = await this.onContextWindowOverflow(
            activeInput,
            error,
          );
          if (!compaction) throw error;

          contextOverflowCompactions += 1;
          activeInput = inputAfterCompaction(activeInput, compaction);
          yield* this.emitCompactionChunks(
            compaction,
            "context_window_overflow",
          );
          continue;
        }

        const retryableTransportError = isRetryableLocalProviderError(error);

        if (
          retryableTransportError &&
          !emittedModelOutput &&
          this.onContextWindowOverflow &&
          contextOverflowCompactions < LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS &&
          isOversizedPayloadTransportFailure(activeInput)
        ) {
          const imageElision = elideImagePayloadsForProviderRetry(activeInput);
          if (imageElision) {
            debugLog(
              "pi-stream",
              "oversized payload transport failure: elided %d image(s) (%d -> %d bytes, limit %d, target %d) from provider retry context",
              imageElision.elidedImages,
              imageElision.beforeBytes,
              imageElision.afterBytes,
              imageElision.requestByteLimit,
              imageElision.requestByteTarget,
            );
            activeInput = imageElision.input;
            transientRetries = 0;
            continue;
          }

          let compaction: Awaited<
            ReturnType<NonNullable<typeof this.onContextWindowOverflow>>
          > = null;
          try {
            compaction = await this.onContextWindowOverflow(activeInput, error);
          } catch {
            compaction = null;
          }
          if (compaction) {
            contextOverflowCompactions += 1;
            activeInput = inputAfterCompaction(activeInput, compaction);
            yield* this.emitCompactionChunks(
              compaction,
              "context_window_overflow",
            );
            continue;
          }
        }

        if (
          retryableTransportError &&
          !emittedModelOutput &&
          transientRetries >=
            LOCAL_PROVIDER_ADAPTIVE_IMAGE_ELISION_AFTER_RETRIES
        ) {
          const imageElision = elideImagePayloadsForProviderRetry(activeInput, {
            allowUnderLimit: true,
          });
          if (imageElision) {
            debugLog(
              "pi-stream",
              "retryable transport failures persisted: adaptively elided %d image(s) (%d -> %d bytes, limit %d, target %d) from provider retry context",
              imageElision.elidedImages,
              imageElision.beforeBytes,
              imageElision.afterBytes,
              imageElision.requestByteLimit,
              imageElision.requestByteTarget,
            );
            activeInput = imageElision.input;
            transientRetries = 0;
            continue;
          }
        }

        if (
          emittedModelOutput ||
          transientRetries >= LOCAL_PROVIDER_MAX_RETRIES ||
          !retryableTransportError
        ) {
          if (
            emittedModelOutput &&
            !emittedLocalMessage &&
            error instanceof PiProviderError &&
            error.assistant.content.length > 0
          ) {
            yield providerLocalMessage(
              toLocalAssistantMessage(error.assistant, activeInput),
            );
          }
          throw error;
        }

        transientRetries += 1;
        const delayMs = localProviderRetryDelayMs(error, transientRetries);
        yield providerLettaChunk({
          message_type: "event_message",
          event_type: "retry",
          event_data: {
            attempt: transientRetries,
            max_attempts: LOCAL_PROVIDER_MAX_RETRIES,
            delay_ms: delayMs,
            message: localProviderRetryMessage(error),
          },
        } as never);
        await sleepWithAbort(delayMs, this.abortSignal);
        continue;
      }
      if (!cutoff) return;
      const pressure = contextPressure(
        activeInput,
        resolved.model,
        context,
        contextTokensFromUsage(cutoff.message.usage),
      );
      const compaction =
        pressure && (await this.onContextPressure?.(activeInput, pressure));
      if (compaction) {
        retriedLength = true;
        activeInput = inputAfterCompaction(activeInput, compaction);
        yield* this.emitCompactionChunks(compaction, "context_window_limit");
        continue;
      }
      yield providerLocalMessage(
        toLocalAssistantMessage(cutoff.message, activeInput),
      );
      yield providerStreamPart(cutoff, resolved.model);
      return;
    }
  }
}
