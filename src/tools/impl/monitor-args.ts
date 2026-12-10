import { isQueueBridgeConnected } from "@/utils/message-queue-bridge.js";
import type { UrlMonitorMatch } from "./monitor-url-cloud";

export interface MonitorWebSocketSource {
  url: string;
  protocols?: string[];
}

export interface MonitorArgs {
  resume?: string;
  description?: string;
  timeout_ms?: number;
  persistent?: boolean;
  command?: string;
  ws?: MonitorWebSocketSource;
  script?: string;
  args?: unknown;
  url?: string;
  interval_seconds?: number;
  headers?: Record<string, string>;
  select?: string;
  match?: UrlMonitorMatch;
  stop_on_match?: boolean;
  toolCallId?: string;
  backup_after_seconds?: number;
  backup_prompt?: string;
  secretEnv?: Record<string, string>;
  variableEnv?: Record<string, string>;
  parentScope?: { agentId: string; conversationId: string };
  signal?: AbortSignal;
}

export function assertMonitorNotificationSupport(
  cloud: boolean,
  signal?: AbortSignal,
): void {
  signal?.throwIfAborted();
  if (!cloud && !isQueueBridgeConnected()) {
    throw new Error(
      "Monitor is not available in one-shot headless runs because this session cannot receive background event notifications and exits when the turn ends. Wait synchronously or run in an interactive or bidirectional stream-json session.",
    );
  }
}
