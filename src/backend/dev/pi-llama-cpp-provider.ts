import type { Provider } from "@earendil-works/pi-ai";
import {
  createLocalEndpointPiProvider,
  LOCAL_ENDPOINT_DEFAULT_CONTEXT_WINDOW,
  type LocalEndpointDiscover,
  type LocalEndpointModelMetadata,
  modelIdsFromOpenAICompatibleList,
} from "./pi-local-endpoint-provider";

export const LLAMA_CPP_PI_PROVIDER_ID = "llama-cpp";

export interface LlamaCppPiProviderOptions {
  baseURL: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  discoveryTimeoutMs?: number;
}

interface LlamaCppServerProps {
  vision?: boolean;
  contextLength?: number;
}

function parseLlamaCppProps(data: unknown): LlamaCppServerProps {
  if (!data || typeof data !== "object") return {};
  const record = data as {
    modalities?: unknown;
    default_generation_settings?: unknown;
  };
  const modalities =
    record.modalities && typeof record.modalities === "object"
      ? (record.modalities as { vision?: unknown })
      : undefined;
  const generationSettings =
    record.default_generation_settings &&
    typeof record.default_generation_settings === "object"
      ? (record.default_generation_settings as { n_ctx?: unknown })
      : undefined;
  const contextLength = generationSettings?.n_ctx;
  return {
    ...(typeof modalities?.vision === "boolean"
      ? { vision: modalities.vision }
      : {}),
    ...(typeof contextLength === "number" && contextLength > 0
      ? { contextLength }
      : {}),
  };
}

function parseLlamaCppNativeModels(
  data: unknown,
): LocalEndpointModelMetadata[] | undefined {
  if (!data || typeof data !== "object") return undefined;
  const container = data as { data?: unknown; models?: unknown };
  const entries = Array.isArray(container.data)
    ? container.data
    : Array.isArray(container.models)
      ? container.models
      : undefined;
  if (!entries) return undefined;

  const parsed: LocalEndpointModelMetadata[] = [];
  let sawMetadata = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as {
      id?: unknown;
      name?: unknown;
      status?: unknown;
      architecture?: unknown;
      meta?: unknown;
    };
    const id = record.id ?? record.name;
    if (typeof id !== "string" || id.length === 0) continue;
    const statusRecord =
      record.status && typeof record.status === "object"
        ? (record.status as { value?: unknown; failed?: unknown })
        : undefined;
    const status = statusRecord?.value;
    const architecture =
      record.architecture && typeof record.architecture === "object"
        ? (record.architecture as { input_modalities?: unknown })
        : undefined;
    const modalities = Array.isArray(architecture?.input_modalities)
      ? architecture.input_modalities.filter(
          (value): value is string => typeof value === "string",
        )
      : undefined;
    const meta =
      record.meta && typeof record.meta === "object"
        ? (record.meta as { n_ctx?: unknown; n_ctx_train?: unknown })
        : undefined;
    const nCtx =
      typeof meta?.n_ctx === "number" && meta.n_ctx > 0
        ? meta.n_ctx
        : undefined;
    const nCtxTrain =
      typeof meta?.n_ctx_train === "number" && meta.n_ctx_train > 0
        ? meta.n_ctx_train
        : undefined;
    if (
      status !== undefined ||
      modalities !== undefined ||
      nCtx !== undefined ||
      nCtxTrain !== undefined
    ) {
      sawMetadata = true;
    }
    const selectable =
      status === undefined ||
      status === "loaded" ||
      status === "sleeping" ||
      (status === "unloaded" && statusRecord?.failed !== true);
    if (!selectable) continue;
    parsed.push(
      llamaCppModelMetadata(id, {
        ...(modalities !== undefined
          ? { vision: modalities.includes("image") }
          : {}),
        ...(nCtx !== undefined
          ? { servedContextLength: nCtx }
          : nCtxTrain !== undefined
            ? { contextLength: nCtxTrain }
            : {}),
      }),
    );
  }
  return sawMetadata ? parsed : undefined;
}

function llamaCppModelMetadata(
  id: string,
  input: {
    vision?: boolean;
    servedContextLength?: number;
    contextLength?: number;
  },
): LocalEndpointModelMetadata {
  const maxTokens =
    input.servedContextLength ??
    input.contextLength ??
    LOCAL_ENDPOINT_DEFAULT_CONTEXT_WINDOW;
  return {
    id,
    ...(input.vision !== undefined ? { vision: input.vision } : {}),
    ...(input.servedContextLength !== undefined
      ? { servedContextLength: input.servedContextLength }
      : {}),
    ...(input.contextLength !== undefined
      ? { contextLength: input.contextLength }
      : {}),
    maxTokens,
  };
}

const llamaCppDiscover: LocalEndpointDiscover = async (context) => {
  try {
    const native = parseLlamaCppNativeModels(
      await context.fetchJson(`${context.nativeBaseURL}/models`),
    );
    if (native) return native.map(context.buildModel);
  } catch {}

  const list = await context.fetchJson(`${context.openAIBaseURL}/models`);
  const modelIds = modelIdsFromOpenAICompatibleList(list);
  return Promise.all(
    modelIds.map(async (modelId) => {
      try {
        const props = parseLlamaCppProps(
          await context.fetchJson(
            `${context.nativeBaseURL}/props?model=${encodeURIComponent(modelId)}`,
          ),
        );
        return context.buildModel(
          llamaCppModelMetadata(modelId, {
            ...(props.vision !== undefined ? { vision: props.vision } : {}),
            ...(props.contextLength
              ? { servedContextLength: props.contextLength }
              : {}),
          }),
        );
      } catch {
        return (
          context.lastKnown.get(modelId) ?? context.buildModel({ id: modelId })
        );
      }
    }),
  );
};

export function createLlamaCppPiProvider(
  options: LlamaCppPiProviderOptions,
): Provider<"openai-completions"> {
  return createLocalEndpointPiProvider({
    id: LLAMA_CPP_PI_PROVIDER_ID,
    name: "llama.cpp",
    baseURL: options.baseURL,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.discoveryTimeoutMs
      ? { discoveryTimeoutMs: options.discoveryTimeoutMs }
      : {}),
    discover: llamaCppDiscover,
  });
}
