import type { Letta } from "@letta-ai/letta-client";
import { apiRequest } from "./request";

export interface ForkConversationOptions {
  agentId?: string;
  hidden?: boolean;
  tags?: string[];
  isSubagent?: boolean;
  messageId?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export type ConversationDescriptionUpdateBody = Record<string, unknown> & {
  description: string | null;
};

export type SummarizeConversationBody = Record<string, unknown> & {
  prompt: string;
  messages: Array<{
    role: "user" | "assistant" | "system";
    content: string;
  }>;
  model?: string;
};

export interface ConversationForkContextOptions {
  agentId: string;
  conversationOnly: boolean;
  includeToolSummaries?: boolean;
  maxTotalChars: number;
  signal?: AbortSignal;
}

export async function getConversationForkContext(
  client: Letta,
  conversationId: string,
  options: ConversationForkContextOptions,
): Promise<string | null> {
  const context = await client.get<{
    payload: string;
    has_summary: boolean;
    included_message_count: number;
    omitted_message_count: number;
  }>(`/v1/conversations/${encodeURIComponent(conversationId)}/fork-context`, {
    query: {
      agent_id: options.agentId,
      conversation_only: options.conversationOnly,
      ...(options.includeToolSummaries && { include_tool_summaries: true }),
      max_total_chars: options.maxTotalChars,
    },
    signal: options.signal,
  });
  if (
    !context.has_summary &&
    context.included_message_count === 0 &&
    context.omitted_message_count === 0
  )
    return null;
  return context.payload;
}

export async function forkConversation(
  conversationId: string,
  options: ForkConversationOptions = {},
): Promise<{ id: string }> {
  const query = {
    ...(options.agentId ? { agent_id: options.agentId } : {}),
    ...(options.hidden !== undefined ? { hidden: options.hidden } : {}),
    ...(options.messageId ? { message_id: options.messageId } : {}),
  };

  const body = {
    ...(options.tags ? { tags: options.tags } : {}),
    ...(options.isSubagent ? { is_subagent: true } : {}),
  };

  return apiRequest<{ id: string }>(
    "POST",
    `/v1/conversations/${encodeURIComponent(conversationId)}/fork`,
    Object.keys(body).length > 0 ? body : undefined,
    {
      query,
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    },
  );
}

export async function updateConversationDescription(
  conversationId: string,
  body: ConversationDescriptionUpdateBody,
): Promise<Record<string, unknown>> {
  return apiRequest<Record<string, unknown>>(
    "PATCH",
    `/v1/conversations/${encodeURIComponent(conversationId)}`,
    body,
  );
}

export async function summarizeConversation(
  conversationId: string,
  body: SummarizeConversationBody,
  options: { signal?: AbortSignal; actingUserId?: string | null } = {},
): Promise<{ summary: string }> {
  return apiRequest<{ summary: string }>(
    "POST",
    `/v1/conversations/${encodeURIComponent(conversationId)}/summarize`,
    body,
    options,
  );
}
