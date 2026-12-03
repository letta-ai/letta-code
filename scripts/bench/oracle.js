export class CrashOracle {
  inputs = new Map();
  terminalKeys = new Map();
  events = [];
  errors = [];

  get(key, scope) {
    return this.inputs.get(
      JSON.stringify([scope?.agent_id, scope?.conversation_id, key]),
    );
  }

  offer(key, runtime, consumer, effect = "exact") {
    if (effect !== "exact" && effect !== "at-most-once")
      throw Error(`Unknown effect policy: ${effect}`);
    const identity = JSON.stringify([
      runtime.agent_id,
      runtime.conversation_id,
      key,
    ]);
    const entry = this.inputs.get(identity) ?? {
      key,
      runtime,
      effect,
      consumers: new Set(),
      accepted: new Set(),
      acks: new Set(),
      starts: 0,
      attempts: 0,
      deliveries: [],
      terminal: null,
    };
    this.inputs.set(identity, entry);
    this.events.push({
      atMs: performance.now(),
      kind: "offer",
      key,
      runtime,
      consumer,
    });
    entry.consumers.add(consumer);
    return entry;
  }

  observe(kind, key, scope, detail = {}) {
    this.events.push({
      atMs: performance.now(),
      kind,
      key,
      runtime: scope,
      ...detail,
    });
    const entry = this.get(key, scope);
    if (!entry) {
      this.errors.push(`Unknown input or foreign scope: ${kind} ${key}`);
      return;
    }
    if (kind === "accept") {
      if (!entry.consumers.has(detail.consumer))
        this.errors.push(`Unknown accepted consumer for ${key}`);
      entry.accepted.add(detail.consumer);
    }
    if (kind === "backend") {
      entry.starts++;
      const run = this.get(detail.runKey ?? key, scope);
      if (!run) {
        this.errors.push(`Unknown backend run for ${key}`);
        return;
      }
      entry.runKey = run.key;
      run.members ??= new Set();
      run.members.add(entry);
    }
    if (kind === "effect") {
      if (detail.call !== `call-${key}`)
        this.errors.push(`Unexpected effect key for ${key}`);
      entry.attempts++;
    }
    if (kind === "terminal") {
      const { terminal, consumers, generation } = detail;
      if (
        !terminal ||
        (entry.terminal && entry.terminal !== terminal) ||
        (this.terminalKeys.has(terminal) &&
          this.terminalKeys.get(terminal) !== entry)
      ) {
        this.errors.push(`Unstable terminal identity for ${key}: ${terminal}`);
      }
      const required = new Set();
      for (const member of entry.members ?? [entry]) {
        for (const consumer of member.consumers) required.add(consumer);
        member.terminal = terminal;
        member.deliveries.push(generation);
      }
      if (
        consumers.length !== required.size ||
        ![...required].every((id) => consumers.includes(id))
      ) {
        this.errors.push(`Wrong terminal consumers for ${key}: ${consumers}`);
      }
      entry.required = required;
      this.terminalKeys.set(terminal, entry);
    }
    if (kind === "ack") {
      if (
        detail.terminal !== entry.terminal ||
        !entry.required?.has(detail.consumer)
      ) {
        this.errors.push(`Unknown consumer or terminal ACK for ${key}`);
      } else {
        for (const member of entry.members ?? [entry]) {
          if (member.consumers.has(detail.consumer))
            member.acks.add(detail.consumer);
        }
      }
    }
  }

  verify() {
    const errors = [...this.errors];
    for (const entry of this.inputs.values()) {
      if (
        !entry.terminal ||
        entry.starts !== 1 ||
        [...entry.consumers].some(
          (id) => !entry.accepted.has(id) || !entry.acks.has(id),
        )
      ) {
        errors.push(
          `Incomplete input ${entry.key}: ${entry.starts} backend starts, ${entry.deliveries.length} terminals, ${entry.accepted.size}/${entry.acks.size}/${entry.consumers.size} accepted/acked/required`,
        );
      }
      if (
        entry.attempts > 1 ||
        (entry.effect === "exact" && entry.attempts !== 1)
      ) {
        errors.push(
          `Effect attempts for ${entry.key}: ${entry.attempts} (${entry.effect})`,
        );
      }
    }
    return errors;
  }
}
