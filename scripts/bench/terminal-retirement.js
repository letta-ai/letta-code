export class TerminalRetirement {
  pending = new Map();
  receipts = [];

  constructor(generation) {
    this.generation = generation;
  }

  async verify(work, wait) {
    const syncs = work.scopes.map((scope) =>
      work.sync(scope, performance.now()),
    );
    await wait(
      () => syncs.every((op) => op.received !== undefined),
      "post-retirement scoped sync",
    );
    if (syncs.some((op) => !op.success))
      throw Error("Post-retirement sync failed");
    for (const scope of work.scopes) {
      const id = `retirement-${this.generation}-${scope.conversation_id}`;
      this.pending.set(id, scope);
      if (
        !work.relay.send({
          type: "teleport_request",
          runtime: scope,
          request_id: id,
          teleport_id: id,
          target: {
            connection_id: "conn-bench-target",
            device_id: "device-bench-target",
            connection_name: "benchmark target",
          },
        })
      )
        throw Error(
          `Could not send retirement marker for ${scope.conversation_id}`,
        );
    }
    await wait(
      () => this.pending.size === 0,
      "queued control marker for every retired scope",
    );
  }

  observe(frame, generation, channel) {
    if (frame.type === "turn_finished") {
      throw Error(
        `Fully acknowledged terminal replayed after retirement: ${frame.idempotency_key}`,
      );
    }
    if (frame.type !== "teleport_ready") return;
    const scope = this.pending.get(frame.teleport_id);
    if (!scope) return;
    if (
      channel !== "control" ||
      generation !== this.generation ||
      frame.success !== true ||
      !Number.isSafeInteger(frame.event_seq) ||
      frame.event_seq < 1 ||
      frame.runtime?.agent_id !== scope.agent_id ||
      frame.runtime?.conversation_id !== scope.conversation_id
    ) {
      throw Error(`Invalid retirement marker for ${scope.conversation_id}`);
    }
    this.pending.delete(frame.teleport_id);
    this.receipts.push({
      runtime: frame.runtime,
      teleportId: frame.teleport_id,
      eventSeq: frame.event_seq,
      generation,
      channel,
    });
  }
}
