import type { MessageSearchResponse } from "@letta-ai/letta-client/resources/messages";
import { recompileAgentSystemPrompt } from "@/agent/modify";
import { getBackend } from "@/backend";
import {
  getFeedbackClientType,
  submitFeedbackMetadata,
} from "@/backend/api/metadata";
import { searchMessagesForBackend } from "@/backend/message-search";
import { getDeviceType, getLocalTime } from "@/cli/helpers/session-context";
import { settingsManager } from "@/settings-manager";
import { telemetry } from "@/telemetry";
import type {
  CommandSearchResult,
  ExecuteCommandResponseMessage,
} from "@/types/protocol_v2";
import { debugLogFile } from "@/utils/debug";
import { isRecord } from "@/utils/type-guards";
import { getVersion } from "@/version";
import { getConversationWorkingDirectory } from "@/websocket/listener/cwd";
import type { ConversationRuntime } from "@/websocket/listener/types";

type CommandResult = Pick<
  ExecuteCommandResponseMessage,
  "output" | "conversation_id" | "search_results"
>;

const SEARCH_LIMIT = 50;
const FEEDBACK_MESSAGE_MAX = 10_000;

function requireAgent(runtime: ConversationRuntime, command: string): string {
  if (!runtime.agentId)
    throw new Error(`No agent ID available for /${command} command`);
  return runtime.agentId;
}

export async function forkConversationCommand(
  runtime: ConversationRuntime,
  args: string | undefined,
): Promise<CommandResult> {
  const agentId = requireAgent(runtime, "fork");
  const backend = getBackend();
  const forked = await backend.forkConversation(
    runtime.conversationId,
    runtime.conversationId === "default" ? { agentId } : {},
  );
  const summary = args?.trim();
  if (summary) await backend.updateConversation(forked.id, { summary });
  return {
    output: "Forked conversation (use /resume to switch back)",
    conversation_id: forked.id,
  };
}

export async function recompileConversationCommand(
  runtime: ConversationRuntime,
): Promise<string> {
  const agentId = requireAgent(runtime, "recompile");
  await recompileAgentSystemPrompt(runtime.conversationId, agentId);
  return [
    "Recompiled current agent and conversation.",
    "(warning: this will evict the cache and increase costs)",
  ].join("\n");
}

function searchText(message: Record<string, unknown>): string {
  const content = message.content ?? message.reasoning ?? message.text;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      isRecord(part) && typeof part.text === "string" ? [part.text] : [],
    )
    .join(" ");
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export async function searchMessagesCommand(
  runtime: ConversationRuntime,
  args: string | undefined,
): Promise<CommandResult> {
  const agentId = requireAgent(runtime, "search");
  const query = args?.trim();
  if (!query) throw new Error("Usage: /search <query>");
  const backend = getBackend();
  const response = await searchMessagesForBackend<MessageSearchResponse>(
    {
      query,
      search_mode: backend.capabilities.localModelCatalog ? "fts" : "hybrid",
      limit: SEARCH_LIMIT,
      agent_id: agentId,
    },
    backend,
  );
  const results: CommandSearchResult[] = response.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const text = searchText(entry).replace(/\s+/g, " ").trim();
    if (!text) return [];
    return {
      agent_id: optionalString(entry.agent_id) ?? agentId,
      conversation_id: optionalString(entry.conversation_id),
      message_type: optionalString(entry.message_type) ?? "message",
      text,
      date: optionalString(entry.created_at) ?? optionalString(entry.date),
    };
  });
  const lines = results
    .slice(0, 10)
    .map(
      (result) =>
        `  ${result.conversation_id ?? "default"} · ${result.text.slice(0, 120)}`,
    );
  return {
    output: results.length
      ? [`${results.length} results for "${query}"`, ...lines].join("\n")
      : `No results found for "${query}"`,
    search_results: results,
  };
}

export async function submitFeedbackCommand(
  runtime: ConversationRuntime,
  args: string | undefined,
): Promise<string> {
  const message = args?.trim();
  if (!message) throw new Error("Usage: /feedback <message>");
  if (message.length > FEEDBACK_MESSAGE_MAX)
    throw new Error(
      `Feedback message is too long. Maximum is ${FEEDBACK_MESSAGE_MAX.toLocaleString()} characters.`,
    );
  const settings = settingsManager.getSettings();
  const apiKey = process.env.LETTA_API_KEY || settings.env?.LETTA_API_KEY;
  const { env: _env, refreshToken: _refreshToken, ...safeSettings } = settings;
  await submitFeedbackMetadata(apiKey, settingsManager.getOrCreateDeviceId(), {
    message,
    feature: "letta-code",
    submission_source: "slash_command",
    client_type: getFeedbackClientType(),
    agent_id: runtime.agentId ?? undefined,
    conversation_id: runtime.conversationId,
    session_id: telemetry.getSessionId(),
    version: getVersion(),
    platform: process.platform,
    settings: JSON.stringify(safeSettings),
    local_time: getLocalTime(),
    device_type: getDeviceType(),
    cwd: getConversationWorkingDirectory(
      runtime.listener,
      runtime.agentId,
      runtime.conversationId,
    ),
    server_version: telemetry.getServerVersion() ?? undefined,
    debug_log_tail: debugLogFile.getTail(),
  });
  return "Feedback submitted! To chat with the Letta dev team live, join our Discord (https://discord.gg/letta).";
}
