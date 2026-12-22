import WebSocket from "ws";
import type { ConversationRuntimeScope } from "@/types/runtime-scope";
import type {
  LaunchSubagentCommand,
  LaunchSubagentResponse,
  ReadSubagentEventsCommand,
  ReadSubagentEventsResponse,
  SubagentMessageCommand,
  SubagentMessageResponse,
  SubagentStopCommand,
  SubagentStopResponse,
} from "@/types/subagent-protocol";
import type {
  MonitorStopCommand,
  MonitorStopResponse,
} from "@/types/task-control-protocol";
import { getErrorMessage } from "@/utils/error";
import {
  getConversationRuntime,
  getConversationRuntimeKey,
  markLocalTurnScope,
  markSidebandOnlyScope,
} from "@/websocket/listener/runtime";
import type { ListenerRuntime } from "@/websocket/listener/types";
import { handleMonitorStopCommand } from "./monitors";
import { stopListenerConversation } from "./stop-conversation";
import {
  handleSubagentMessageCommand,
  handleSubagentStopCommand,
} from "./subagent-control";
import { handleReadSubagentEventsCommand } from "./subagent-events";
import { handleLaunchSubagentCommand } from "./subagents";
import type {
  GetOrCreateScopedRuntime,
  RunDetachedListenerTask,
  SafeSocketSend,
} from "./types";

type TaskControlCommand =
  | LaunchSubagentCommand
  | MonitorStopCommand
  | ReadSubagentEventsCommand
  | SubagentMessageCommand
  | SubagentStopCommand;

type TaskControlResponse =
  | LaunchSubagentResponse
  | MonitorStopResponse
  | ReadSubagentEventsResponse
  | SubagentMessageResponse
  | SubagentStopResponse;

function taskControlFailure(
  command: TaskControlCommand,
  error: unknown,
): TaskControlResponse {
  const base = {
    request_id: command.request_id,
    runtime: command.runtime,
    success: false as const,
    error: getErrorMessage(error),
  };
  switch (command.type) {
    case "launch_subagent": {
      const { agent_id, conversation_id } = command.runtime;
      return {
        ...base,
        type: "launch_subagent_response",
        runtime: { agent_id, conversation_id },
      };
    }
    case "subagent_message":
      return { ...base, type: "subagent_message_response" };
    case "subagent_stop":
      return {
        ...base,
        type: "subagent_stop_response",
        agent_id: command.agent_id,
        stopped: false,
      };
    case "monitor_stop":
      return {
        ...base,
        type: "monitor_stop_response",
        process_id: command.process_id,
        stopped: false,
      };
    case "read_subagent_events":
      return {
        ...base,
        type: "read_subagent_events_response",
        subagent_id: command.subagent_id,
      };
  }
}

export async function handleTaskControlCommand(
  command: TaskControlCommand,
  context: {
    runtime: ListenerRuntime;
    abortConversation?: (scope: ConversationRuntimeScope) => Promise<boolean>;
    socket: WebSocket;
    connectionId?: string;
    getOrCreateScopedRuntime: GetOrCreateScopedRuntime;
    runDetachedListenerTask: RunDetachedListenerTask;
    safeSocketSend: SafeSocketSend;
  },
): Promise<void> {
  const {
    runtime,
    socket,
    connectionId,
    getOrCreateScopedRuntime,
    runDetachedListenerTask,
    safeSocketSend,
  } = context;
  const arrivedOnRelay =
    connectionId !== undefined && connectionId === runtime.connectionId;
  const sendReply = (response: TaskControlResponse) => {
    if (
      command.type === "monitor_stop" ||
      command.type === "read_subagent_events"
    ) {
      safeSocketSend(socket, response, response.type, command.type);
      return;
    }
    const replySocket =
      socket.readyState !== WebSocket.OPEN &&
      arrivedOnRelay &&
      runtime.socket?.readyState === WebSocket.OPEN
        ? runtime.socket
        : socket;
    safeSocketSend(replySocket, response, response.type, command.type);
  };
  const dispatch = async (): Promise<TaskControlResponse> => {
    if (command.type === "subagent_stop" && command.conversation) {
      return stopListenerConversation(
        command,
        context.abortConversation ??
          (async () => {
            throw new Error("Listener cancellation is unavailable");
          }),
      );
    }
    if (command.type === "monitor_stop")
      return handleMonitorStopCommand(command, runtime);
    if (command.type === "read_subagent_events")
      return handleReadSubagentEventsCommand(command);
    const { agent_id, conversation_id } = command.runtime;
    const sidebandOnly =
      command.type !== "launch_subagent" || command.notify === "caller";
    if (
      sidebandOnly &&
      !getConversationRuntime(runtime, agent_id, conversation_id)
    ) {
      markSidebandOnlyScope(
        runtime,
        getConversationRuntimeKey(agent_id, conversation_id),
      );
    }
    const parent = getOrCreateScopedRuntime(runtime, agent_id, conversation_id);
    if (!sidebandOnly) markLocalTurnScope(parent);
    const deviceId = connectionId
      ? runtime.connections.get(connectionId)?.options.deviceId
      : undefined;
    if (command.type === "launch_subagent")
      return handleLaunchSubagentCommand(command, parent, connectionId);
    if (command.type === "subagent_message")
      return handleSubagentMessageCommand(command, parent, { deviceId });
    return handleSubagentStopCommand(command, parent, deviceId);
  };
  const execute = async () => {
    const response = await dispatch().catch((error) =>
      taskControlFailure(command, error),
    );
    sendReply(response);
  };
  if (
    command.type === "launch_subagent" ||
    command.type === "subagent_message"
  ) {
    runDetachedListenerTask(command.type, execute);
  } else {
    await execute();
  }
}
