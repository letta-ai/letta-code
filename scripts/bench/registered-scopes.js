export class RegisteredScopes {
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
}
