export function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(p * sorted.length) - 1] ?? null;
  return {
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: sorted.at(-1) ?? null,
  };
}

export class WireMetrics {
  operations = new Map();
  phase = "attach";
  errors = [];

  offer(id, kind, scope, scheduled, frameType) {
    if (this.operations.has(id)) throw Error(`Duplicate operation: ${id}`);
    const op = {
      id,
      kind,
      scope,
      phase: this.phase,
      scheduled,
      sent: performance.now(),
      frameType,
    };
    this.operations.set(id, op);
    return op;
  }

  receive(id, frame, now = performance.now()) {
    const op = this.operations.get(id);
    if (!op || op.frameType !== frame.type || op.received !== undefined) return;
    op.received = now;
    if (frame.type === "input_accepted") op.success = frame.accepted === true;
    else if (
      frame.type.endsWith("_response") ||
      frame.type === "client_tool_end"
    )
      op.success = frame.success === true;
    else op.success = true;
    if (
      frame.runtime &&
      (op.scope !== frame.runtime.conversation_id ||
        (op.agent !== undefined && op.agent !== frame.runtime.agent_id))
    ) {
      op.success = false;
      this.errors.push(`Foreign response for ${id}`);
    }
    if (!op.success)
      this.errors.push(`${id}: ${frame.error ?? "negative response"}`);
    return op;
  }

  summary(filter = () => true) {
    const groups = Map.groupBy(
      [...this.operations.values()].filter(filter),
      (op) => op.kind,
    );
    return Object.fromEntries(
      [...groups].map(([kind, offers]) => {
        const received = offers.filter((op) => op.received !== undefined);
        const completed = received.filter((op) => op.success);
        return [
          kind,
          {
            offered: offers.length,
            completed: completed.length,
            negative: received.length - completed.length,
            missing: offers.length - received.length,
            missingDuringFault: offers.filter(
              (op) => op.fault && op.received === undefined,
            ).length,
            scheduledToWireMs: distribution(
              completed.map((op) => op.received - op.scheduled),
            ),
            sentToWireMs: distribution(
              completed.map((op) => op.received - op.sent),
            ),
          },
        ];
      }),
    );
  }

  probeGap(start, end) {
    const arrivals = [...this.operations.values()]
      .filter((op) => op.kind === "probe" && op.success)
      .map((op) => op.received)
      .filter((t) => t >= start && t <= end)
      .sort((a, b) => a - b);
    const times = [start, ...arrivals, end];
    return times.reduce(
      (max, t, i) => (i ? Math.max(max, t - times[i - 1]) : max),
      0,
    );
  }
}

export function seededRandom(seed) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return value / 2 ** 32;
  };
}
