import type {
  LettaCodeSession,
  ListMessagesResult,
} from "@letta-ai/letta-agent-sdk";
import type { ToolReturn } from "@letta-ai/letta-client/resources/agents/messages";

type HistoryMessage = ListMessagesResult["messages"][number];

function returnText(content: ToolReturn["tool_return"]) {
  return typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function split(message: HistoryMessage): HistoryMessage[] {
  if (
    (message.message_type === "approval_request_message" ||
      message.message_type === "tool_call_message") &&
    Array.isArray(message.tool_calls) &&
    message.tool_calls.length > 1
  )
    return message.tool_calls.map((call) => ({
      ...message,
      tool_call: call,
      tool_calls: [call],
    }));
  if (
    message.message_type === "tool_return_message" &&
    message.tool_returns &&
    message.tool_returns.length > 1
  )
    return message.tool_returns.map((entry) => ({
      ...message,
      tool_call_id: entry.tool_call_id,
      tool_return: returnText(entry.tool_return),
      status: entry.status,
      stdout: entry.stdout,
      stderr: entry.stderr,
      tool_returns: [entry],
    }));
  return [message];
}

export function splitParallelToolMessages(
  messages: Iterable<HistoryMessage>,
): HistoryMessage[] {
  return [...messages].flatMap(split);
}

export function historyMessageKey(message: HistoryMessage) {
  let callId: string | null | undefined;
  if (
    message.message_type === "tool_call_message" ||
    message.message_type === "approval_request_message"
  ) {
    const call = Array.isArray(message.tool_calls)
      ? message.tool_calls[0]
      : message.tool_call;
    callId = call?.tool_call_id;
  } else if (message.message_type === "tool_return_message")
    callId = message.tool_returns?.[0]?.tool_call_id ?? message.tool_call_id;
  return JSON.stringify([
    message.message_type,
    message.id,
    message.otid,
    callId,
  ]);
}

export async function loadTerminalHistory(
  session: LettaCodeSession,
  before?: string,
) {
  if (session.conversationId !== "default")
    return session.listMessages({
      ...(before && { before }),
      limit: 50,
      order: "desc",
    });
  const page = await session.sendCommand<{
    type: "conversation_messages_list_response";
    success: boolean;
    error?: string;
    messages: ListMessagesResult["messages"];
  }>(
    {
      type: "conversation_messages_list",
      conversation_id: "default",
      query: {
        agent_id: session.agentId,
        ...(before && { before }),
        limit: 50,
        order: "desc",
      },
    },
    { responseType: "conversation_messages_list_response" },
  );
  if (!page.success)
    throw new Error(page.error ?? "Could not read conversation history");
  return page;
}
