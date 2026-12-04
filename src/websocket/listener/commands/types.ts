import type WebSocket from "ws";
import type {
  ConversationRuntime,
  ListenerRuntime,
} from "@/websocket/listener/types";

export type SafeSocketSend = (
  socket: WebSocket,
  payload: unknown,
  errorType: string,
  context: string,
  canSend?: () => boolean,
) => boolean;

export type RunDetachedListenerTask = (
  commandName: string,
  task: () => Promise<void>,
) => void;

export type GetOrCreateScopedRuntime = (
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
) => ConversationRuntime;
