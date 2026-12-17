import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { journalEvidence, stateNamespace } from "./journal-evidence.js";

export class DurableScopes {
  expected = new Map();
  connections = new Map();

  constructor(scopes) {
    for (const { agent_id, conversation_id } of scopes) {
      if (
        !agent_id?.trim() ||
        !conversation_id?.trim() ||
        this.expected.has(conversation_id)
      )
        throw Error(`Invalid benchmark scope: ${agent_id}/${conversation_id}`);
      this.expected.set(conversation_id, agent_id);
    }
  }

  observe(frame, generation, registeredId) {
    if (frame.type !== "update_device_status") return;
    const conversationId = frame.runtime?.conversation_id;
    if (!this.expected.has(conversationId)) return;
    const agentId = frame.runtime.agent_id;
    const connectionId = frame.device_status?.current_connection_id;
    if (agentId !== this.expected.get(conversationId))
      throw Error(
        `Unexpected listener agent for ${conversationId}: ${agentId}`,
      );
    if (
      typeof connectionId !== "string" ||
      !/^conn-.+$/.test(connectionId) ||
      connectionId !== registeredId
    )
      throw Error(
        `Invalid listener connection for ${conversationId}: received ${connectionId}, registered ${registeredId}`,
      );
    this.connections.set(conversationId, {
      agentId,
      conversationId,
      connectionId,
      generation,
    });
  }

  connected(generation) {
    return (
      this.connections.size === this.expected.size &&
      [...this.connections.values()].every(
        (connection) => connection.generation === generation,
      )
    );
  }

  async readTurnRecords(
    root,
    baseUrl,
    firstKeys,
    generation,
    journal = false,
    scope,
  ) {
    const namespace = stateNamespace(baseUrl, scope);
    const turns = journal
      ? await journalEvidence(root, baseUrl, "turns", scope)
      : null;
    const directory = join(root, "config", "listener-state", namespace);
    const found = [];
    for (const [conversationId, agentId] of this.expected) {
      const connection = this.connections.get(conversationId);
      const key = firstKeys.get(conversationId);
      if (!connection || connection.generation !== generation || !key) continue;
      const rowKey = `agent:${agentId}::conversation:${conversationId}`;
      const file = turns
        ? `listener-journal/turns/${rowKey}`
        : `${agentId}_${conversationId}.json`;
      let record;
      try {
        record = turns
          ? turns.get(rowKey)
          : JSON.parse(await readFile(join(directory, file), "utf8"));
        if (!record) continue;
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (
        record.agentId === agentId &&
        record.conversationId === conversationId &&
        record.runId === `run-${key}` &&
        record.durableInputIdentities?.some(
          (id) => id.domain === "input" && id.id === key,
        )
      ) {
        found.push({ ...connection, file, key, runId: record.runId });
      }
    }
    return found;
  }
}
