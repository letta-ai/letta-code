import type { ContextTracker } from "@/cli/helpers/context-tracker";
import type { PermissionMode } from "@/permissions/mode";

const MAX_PENDING_INTERACTION_REMINDERS = 25;

export interface CommandIoReminder {
  input: string;
  output: string;
  success: boolean;
  agentHint?: string;
}

export interface ToolsetChangeReminder {
  source: string;
  previousToolset: string | null;
  newToolset: string | null;
  previousTools: string[];
  newTools: string[];
}

export type SessionContextReason =
  | "initial_attach"
  | "cwd_changed"
  | "post_compaction";

export interface SharedReminderState {
  lastContextMessageId?: string;
  forkParentConversationId?: string;
  reminderDelivery: "delivered" | "pending" | "lost";
  hasSentAgentInfo: boolean;
  lastSentAgentInfoKey: string | null;
  hasSentSessionContext: boolean;
  lastSentSessionContextKey: string | null;
  workspaceTrustDirectory?: string;
  hasSentConversationBootstrap: boolean;
  pendingConversationBootstrap: boolean;
  hasSentVariablesInfo: boolean;
  lastSentVariablesKey: string | null;
  hasSentSecretsInfo: boolean;
  pendingSecretsInfoRefresh: boolean;
  lastSentSecretNamesKey: string | null;
  hasSentMcpServersInfo: boolean;
  lastSentMcpServerNamesKey: string | null;
  lastNotifiedPermissionMode: PermissionMode | null;
  turnCount: number;
  pendingReflectionTrigger: boolean;
  pendingCommandIoReminders: CommandIoReminder[];
  pendingToolsetChangeReminders: ToolsetChangeReminder[];
  hasNotifiedLowDiskSpace: boolean;
  pendingSessionContextReason?: SessionContextReason;
}

export function createSharedReminderState(): SharedReminderState {
  return {
    lastContextMessageId: undefined,
    forkParentConversationId: undefined,
    reminderDelivery: "delivered",
    hasSentAgentInfo: false,
    lastSentAgentInfoKey: null,
    hasSentSessionContext: false,
    lastSentSessionContextKey: null,
    workspaceTrustDirectory: undefined,
    hasSentConversationBootstrap: false,
    pendingConversationBootstrap: false,
    hasSentVariablesInfo: false,
    lastSentVariablesKey: null,
    hasSentSecretsInfo: false,
    pendingSecretsInfoRefresh: false,
    lastSentSecretNamesKey: null,
    hasSentMcpServersInfo: false,
    lastSentMcpServerNamesKey: null,
    lastNotifiedPermissionMode: null,
    turnCount: 0,
    pendingReflectionTrigger: false,
    pendingCommandIoReminders: [],
    pendingToolsetChangeReminders: [],
    hasNotifiedLowDiskSpace: false,
  };
}

export function resetSharedReminderState(state: SharedReminderState): void {
  Object.assign(state, createSharedReminderState());
}

export function markPostCompactionContextRemindersPending(
  state: SharedReminderState,
): void {
  state.reminderDelivery = "delivered";
  state.hasSentAgentInfo = false;
  state.lastSentAgentInfoKey = null;
  state.forkParentConversationId = undefined;
  state.hasSentSessionContext = false;
  state.lastSentSessionContextKey = null;
  state.workspaceTrustDirectory = undefined;
  state.pendingSessionContextReason ??= "post_compaction";
  state.hasSentVariablesInfo = false;
  state.hasSentSecretsInfo = false;
  state.hasSentMcpServersInfo = false;
  state.lastNotifiedPermissionMode = null;
  state.hasNotifiedLowDiskSpace = false;
}

export function syncReminderStateFromContextTracker(
  state: SharedReminderState,
  contextTracker: ContextTracker,
): void {
  if (contextTracker.pendingReflectionTrigger) {
    markPostCompactionContextRemindersPending(state);
    state.pendingReflectionTrigger = true;
    contextTracker.pendingReflectionTrigger = false;
  }
}

function pushBounded<T>(items: T[], entry: T): void {
  items.push(entry);
  if (items.length <= MAX_PENDING_INTERACTION_REMINDERS) {
    return;
  }
  items.splice(0, items.length - MAX_PENDING_INTERACTION_REMINDERS);
}

export function enqueueCommandIoReminder(
  state: SharedReminderState,
  reminder: CommandIoReminder,
): void {
  pushBounded(state.pendingCommandIoReminders, reminder);
}

export function enqueueToolsetChangeReminder(
  state: SharedReminderState,
  reminder: ToolsetChangeReminder,
): void {
  pushBounded(state.pendingToolsetChangeReminders, reminder);
}

export function markSecretsInfoReminderPending(
  state: SharedReminderState,
): void {
  state.hasSentVariablesInfo = false;
  state.hasSentSecretsInfo = false;
  state.pendingSecretsInfoRefresh = true;
}

export function syncReminderStateFromContextMessages(
  state: SharedReminderState,
  messageIds: readonly string[] | null | undefined,
): void {
  if (!messageIds) return;
  const firstMessageId = messageIds[1];
  if (
    state.lastContextMessageId &&
    state.lastContextMessageId !== firstMessageId
  ) {
    markPostCompactionContextRemindersPending(state);
  }
  state.lastContextMessageId = firstMessageId;
}
