import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  conversationStateFile,
  pruneBaselineFiles,
} from "@/agent/client-skills-baseline-store";
import type { Backend } from "@/backend";
import { getConversationRuntimeKey } from "@/websocket/listener/scope";
import {
  type SharedReminderState,
  syncReminderStateFromContextMessages,
} from "./state";

type DeliveredReminders = {
  version: 1;
  scope: string;
  contextMessageId: string;
  forkParentConversationId?: string;
  agentInfoKey: string | null;
  variablesKey?: string | null;
  secretNamesKey: string | null;
  mcpServerNamesKey: string | null;
  sessionContextKey?: string | null;
};

const prunedDirectories = new Set<string>();

function deliveredRemindersFile(backend: object, scope: string): string | null {
  return conversationStateFile(backend, "delivered-reminders", scope);
}

function isKey(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

async function loadDeliveredReminders(
  backend: object,
  scope: string,
): Promise<DeliveredReminders | null> {
  try {
    const path = deliveredRemindersFile(backend, scope);
    if (!path) return null;
    const saved = JSON.parse(
      await readFile(path, "utf8"),
    ) as Partial<DeliveredReminders> | null;
    return saved?.version === 1 &&
      saved.scope === scope &&
      typeof saved.contextMessageId === "string" &&
      (saved.forkParentConversationId === undefined ||
        typeof saved.forkParentConversationId === "string") &&
      isKey(saved.agentInfoKey) &&
      isKey(saved.variablesKey ?? null) &&
      isKey(saved.secretNamesKey) &&
      isKey(saved.mcpServerNamesKey) &&
      isKey(saved.sessionContextKey ?? null)
      ? (saved as DeliveredReminders)
      : null;
  } catch {
    return null;
  }
}

export async function syncConversationReminderState(
  state: SharedReminderState,
  backend: object,
  scope: string,
  messageIds: readonly string[] | null | undefined,
): Promise<void> {
  const contextMessageId = messageIds?.[1];
  if (
    contextMessageId &&
    state.turnCount === 0 &&
    state.lastContextMessageId === undefined
  ) {
    const saved = await loadDeliveredReminders(backend, scope);
    if (saved?.contextMessageId === contextMessageId) {
      state.forkParentConversationId = saved.forkParentConversationId;
      state.lastSentAgentInfoKey = saved.agentInfoKey;
      state.lastSentVariablesKey = saved.variablesKey ?? null;
      state.hasSentVariablesInfo = state.lastSentVariablesKey !== null;
      state.hasSentSecretsInfo = saved.secretNamesKey !== null;
      state.lastSentSecretNamesKey = saved.secretNamesKey;
      state.hasSentMcpServersInfo = saved.mcpServerNamesKey !== null;
      state.lastSentMcpServerNamesKey = saved.mcpServerNamesKey;
      state.lastSentSessionContextKey = saved.sessionContextKey ?? null;
    }
  }
  syncReminderStateFromContextMessages(state, messageIds);
}

export async function saveDeliveredReminders(
  state: SharedReminderState,
  backend: object,
  scope: string,
): Promise<void> {
  if (state.reminderDelivery === "lost") return;
  state.reminderDelivery = "delivered";
  state.forkParentConversationId = undefined;
  if (!state.lastContextMessageId) return;
  await writeDeliveredReminders(backend, {
    version: 1,
    scope,
    contextMessageId: state.lastContextMessageId,
    agentInfoKey: state.hasSentAgentInfo ? state.lastSentAgentInfoKey : null,
    variablesKey: state.hasSentVariablesInfo
      ? state.lastSentVariablesKey
      : null,
    secretNamesKey: state.hasSentSecretsInfo
      ? state.lastSentSecretNamesKey
      : null,
    mcpServerNamesKey: state.hasSentMcpServersInfo
      ? state.lastSentMcpServerNamesKey
      : null,
    sessionContextKey: state.hasSentSessionContext
      ? state.lastSentSessionContextKey
      : null,
  });
}

export async function prepareForkDeliveredReminders(
  backend: Backend,
  agentId: string,
  parentConversationId: string,
): Promise<((forkConversationId: string) => Promise<void>) | undefined> {
  const parent = await loadDeliveredReminders(
    backend,
    getConversationRuntimeKey(agentId, parentConversationId),
  );
  if (!parent) return;
  return async (forkConversationId) => {
    let contextMessageId = parent.contextMessageId;
    if (backend.getLocalStorageDir?.()) {
      try {
        const sourceIds =
          parentConversationId === "default"
            ? (await backend.retrieveAgent(agentId)).message_ids
            : (await backend.retrieveConversation(parentConversationId))
                .in_context_message_ids;
        if (sourceIds?.[1] !== contextMessageId) return;
        const fork = await backend.retrieveConversation(forkConversationId);
        const clonedId = fork.in_context_message_ids?.[1];
        if (!clonedId) return;
        contextMessageId = clonedId;
      } catch {
        return;
      }
    }
    await writeDeliveredReminders(backend, {
      ...parent,
      scope: getConversationRuntimeKey(agentId, forkConversationId),
      contextMessageId,
      forkParentConversationId: parentConversationId,
    });
  };
}

async function writeDeliveredReminders(
  backend: object,
  saved: DeliveredReminders,
): Promise<void> {
  const path = deliveredRemindersFile(backend, saved.scope);
  if (!path) return;
  const directory = dirname(path);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(saved), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
    if (!prunedDirectories.has(directory)) {
      prunedDirectories.add(directory);
      pruneBaselineFiles(directory, Date.now());
    }
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
