import type { Provider } from "@earendil-works/pi-ai";
import {
  createLocalEndpointPiProvider,
  type LocalEndpointDiscover,
  type LocalEndpointModelMetadata,
  positiveFiniteNumber,
} from "./pi-local-endpoint-provider";
import { OPENAI_COMPATIBLE_PI_PROVIDER_ID } from "./pi-provider-registry";

export interface OpenAICompatiblePiProviderOptions {
  baseURL: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  discoveryTimeoutMs?: number;
}

function includesImage(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((v) => typeof v === "string" && v.toLowerCase() === "image")
  );
}

function parseOpenAICompatibleModels(
  data: unknown,
): LocalEndpointModelMetadata[] {
  if (!data || typeof data !== "object") return [];
  const records = (data as { data?: unknown }).data;
  if (!Array.isArray(records)) return [];
  const models: LocalEndpointModelMetadata[] = [];
  for (const entry of records) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as {
      id?: unknown;
      context_length?: unknown;
      max_model_len?: unknown;
      max_context_length?: unknown;
      context_window?: unknown;
      max_output_tokens?: unknown;
      max_completion_tokens?: unknown;
      reasoning?: unknown;
      architecture?: { input_modalities?: unknown };
      input_modalities?: unknown;
      modalities?: unknown[] | { vision?: unknown; input?: unknown };
      capabilities?: { vision?: unknown };
      vision?: unknown;
    };
    if (typeof record.id !== "string" || record.id.length === 0) continue;
    const servedContextLength =
      positiveFiniteNumber(record.context_length) ??
      positiveFiniteNumber(record.max_model_len) ??
      positiveFiniteNumber(record.max_context_length) ??
      positiveFiniteNumber(record.context_window);
    const maxTokens =
      positiveFiniteNumber(record.max_output_tokens) ??
      positiveFiniteNumber(record.max_completion_tokens);
    const thinking =
      record.reasoning === true ||
      (typeof record.reasoning === "object" &&
        record.reasoning !== null &&
        (record.reasoning as { default_enabled?: unknown }).default_enabled ===
          true);
    const { modalities } = record;
    const vision =
      record.vision === true ||
      record.capabilities?.vision === true ||
      includesImage(record.architecture?.input_modalities) ||
      includesImage(record.input_modalities) ||
      (Array.isArray(modalities)
        ? includesImage(modalities)
        : modalities?.vision === true || includesImage(modalities?.input));
    models.push({
      id: record.id,
      ...(vision ? { vision: true } : {}),
      ...(thinking ? { thinking: true } : {}),
      ...(servedContextLength !== undefined ? { servedContextLength } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    });
  }
  return models;
}

const openAICompatibleDiscover: LocalEndpointDiscover = async (context) => {
  const list = await context.fetchJson(`${context.openAIBaseURL}/models`);
  return parseOpenAICompatibleModels(list).map(context.buildModel);
};

export function createOpenAICompatiblePiProvider(
  options: OpenAICompatiblePiProviderOptions,
): Provider<"openai-completions"> {
  return createLocalEndpointPiProvider({
    id: OPENAI_COMPATIBLE_PI_PROVIDER_ID,
    name: "OpenAI-compatible API",
    baseURL: options.baseURL,
    ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.discoveryTimeoutMs
      ? { discoveryTimeoutMs: options.discoveryTimeoutMs }
      : {}),
    discover: openAICompatibleDiscover,
  });
}
