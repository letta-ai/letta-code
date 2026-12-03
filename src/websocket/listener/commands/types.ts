import type { safeSocketSend } from "@/websocket/listener/socket-send";
import type {
  ConversationRuntime,
  ListenerRuntime,
} from "@/websocket/listener/types";

export type SafeSocketSend = typeof safeSocketSend;

export type RunDetachedListenerTask = (
  commandName: string,
  task: () => Promise<void>,
) => void;

export type GetOrCreateScopedRuntime = (
  listener: ListenerRuntime,
  agentId?: string | null,
  conversationId?: string | null,
) => ConversationRuntime;
