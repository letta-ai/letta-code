import type {
  Api,
  AssistantMessage,
  ImageContent,
  JsonObject,
  JsonValue,
  Message as PiMessage,
  ProviderId,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { AudioContent, VideoContent } from "@/utils/audio-media";

export interface LocalMessageProviderMetadata {
  provider_id?: string;
  model_id?: string;
  response_id?: string;
  provider_metadata?: unknown;
  warnings?: unknown[];
  usage?: unknown;
}

export type LocalCompactionSummarySource =
  | "self"
  | "transcript"
  | "transcript_after_overflow"
  | "transcript_after_no_text";

export interface LocalCompactionStats {
  trigger?: string;
  context_tokens_before?: number;
  context_tokens_after?: number;
  context_window?: number;
  messages_count_before?: number;
  messages_count_after?: number;
  summary_source?: LocalCompactionSummarySource;
}

export interface LocalMessageMetadata {
  created_at?: string;
  updated_at?: string;
  agent_id?: string;
  conversation_id?: string;
  provider?: LocalMessageProviderMetadata;
  compaction?: {
    summary: string;
    stats?: LocalCompactionStats;
  };
}

export interface LocalMessageBase {
  id: string;
  metadata?: LocalMessageMetadata;
}

export type LocalTextContent = TextContent;
export type LocalThinkingContent = ThinkingContent;
export type LocalImageContent = ImageContent;
export type LocalToolCall = ToolCall;
export type LocalInputPart =
  | LocalTextContent
  | LocalImageContent
  | AudioContent
  | VideoContent;

export interface LocalUserMessage
  extends Omit<UserMessage, "timestamp" | "content">,
    LocalMessageBase {
  role: "user";
  content: string | LocalInputPart[];
  otid?: string;
  timestamp: number;
}

export interface LocalAssistantMessage
  extends Omit<AssistantMessage, "timestamp" | "usage">,
    LocalMessageBase {
  role: "assistant";
  content: (LocalTextContent | LocalThinkingContent | LocalToolCall)[];
  api: Api;
  provider: ProviderId;
  model: string;
  usage: Usage;
  timestamp: number;
}

export interface LocalToolResultMessage
  extends Omit<ToolResultMessage, "timestamp" | "content">,
    LocalMessageBase {
  role: "toolResult";
  content: LocalInputPart[];
  timestamp: number;
}

export type LocalMessage =
  | LocalUserMessage
  | LocalAssistantMessage
  | LocalToolResultMessage;

export type LocalPiMessage = PiMessage;

export function localToolArgumentsFromUnknown(value: unknown): JsonObject {
  const serialized = JSON.stringify(value ?? {});
  const parsed =
    serialized === undefined ? null : (JSON.parse(serialized) as JsonValue);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as JsonObject)
    : { input: parsed };
}

export function emptyLocalUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}
