import { toolsGroup } from "./backend.js";
import { seededRandom, WireMetrics } from "./metrics.js";
import { CrashOracle } from "./oracle.js";

export class Workload {
  metrics = new WireMetrics();
  oracle = new CrashOracle();
  held = new Map();
  firstKeys = new Map();
  faults = new Map();
  stalledFrames = 0;
  stalledBytes = 0;
  seq = 0;

  constructor(options) {
    this.options = options;
    this.random = seededRandom(options.seed);
    this.scopes = Array.from({ length: options.scopes }, (_, index) => ({
      agent_id: `agent-bench-${Math.floor(index / 2)}`,
      conversation_id: `conv-bench-${index}`,
    }));
  }

  request(
    kind,
    frame,
    runtime,
    expected,
    scheduled = performance.now(),
    extra = {},
  ) {
    const id = `${kind}-${++this.seq}`;
    const op = this.metrics.offer(
      id,
      kind,
      runtime?.conversation_id,
      scheduled,
      expected,
    );
    Object.assign(op, {
      agent: runtime?.agent_id,
      ...extra,
    });
    if (this.outage && kind === "probe") op.fault = true;
    if (!this.relay.send({ ...frame, request_id: id })) op.sent = null;
    return op;
  }

  beginOutage() {
    this.outage = true;
    const generation = this.relay.generation;
    for (const connection of this.relay.connections) {
      if (connection.generation === generation && !connection.closeMs)
        connection.fault = this.options.scenario;
    }
    for (const op of this.metrics.operations.values()) {
      if (op.kind === "probe" && op.received === undefined) op.fault = true;
    }
  }

  attach(scope) {
    return this.request(
      "attach",
      {
        type: "runtime_start",
        ...scope,
        cwd: this.options.cwd,
        mode: "unrestricted",
        external_tools: toolsGroup,
        recover_approvals: false,
        force_device_status: true,
        wait_for_replay: true,
      },
      scope,
      "runtime_start_response",
    );
  }

  sync(scope, at, index = 0, forceDeviceStatus = index % 2 === 1) {
    return this.request(
      "sync",
      {
        type: "sync",
        runtime: scope,
        recover_approvals: index % 2 === 0,
        force_device_status: forceDeviceStatus,
      },
      scope,
      "sync_response",
      at,
    );
  }

  input(scope, key, at, consumer = `ui-${key}`) {
    this.oracle.offer(key, scope, consumer);
    const bytes =
      scope === this.scopes[0] &&
      key === this.firstKeys.get(scope.conversation_id)
        ? this.options["input-bytes"]
        : 1024;
    return this.request(
      "input",
      {
        type: "input",
        runtime: scope,
        terminal_consumer_id: consumer,
        payload: {
          kind: "create_message",
          client_toolset: { base: "default", include: ["Grep", "Glob"] },
          messages: [
            {
              role: "user",
              client_message_id: key,
              content: key.padEnd(bytes, "."),
            },
          ],
        },
      },
      scope,
      "input_accepted",
      at,
      { key, consumer },
    );
  }

  onTool(key, scope, at, search) {
    if (search)
      this.metrics.offer(
        `search-${key}`,
        "localSearch",
        scope.conversation_id,
        at,
        "client_tool_end",
      );
    this.metrics.offer(
      `tool-${key}`,
      "tool",
      scope.conversation_id,
      at,
      "external_tool_call_request",
    );
  }

  ack(frame, key, consumer) {
    if (
      this.relay.send({
        type: "turn_finished_ack",
        runtime: frame.runtime,
        idempotency_key: frame.idempotency_key,
        consumer_id: consumer,
      })
    ) {
      this.oracle.observe("ack", key, frame.runtime, {
        terminal: frame.idempotency_key,
        consumer,
      });
    }
  }

  handle(frame, generation) {
    const now = performance.now();
    const op = this.metrics.receive(frame.request_id, frame, now);
    if (op?.kind === "input" && op.success) {
      this.oracle.observe("accept", op.key, frame.runtime, {
        consumer: op.consumer,
        generation,
      });
    }
    const scope = frame.runtime;
    const stalled =
      this.options.scenario === "slow-consumer" &&
      scope?.conversation_id === this.scopes[0].conversation_id;
    if (frame.type === "external_tool_call_request") {
      const key = frame.tool_call_id.replace(/^call-/, "");
      if (frame.tool_name !== "bench_echo" || frame.input.key !== key)
        throw Error(`Unexpected tool call ${frame.tool_call_id}`);
      this.oracle.observe("effect", key, scope, {
        generation,
        call: frame.tool_call_id,
      });
      this.metrics.receive(`tool-${key}`, frame, now);
      const scheduled = now + 50;
      this.metrics.offer(
        `progress-${key}`,
        "toolProgress",
        scope.conversation_id,
        scheduled,
        "client_tool_end",
      );
      setTimeout(
        () => {
          if (this.relay.generation !== generation) return;
          this.metrics.operations.get(`progress-${key}`).sent =
            performance.now();
          this.relay.send({
            type: "external_tool_call_response",
            request_id: frame.request_id,
            result: { content: [{ type: "text", text: key }] },
          });
        },
        Math.max(0, scheduled - performance.now()),
      );
    } else if (frame.type === "stream_delta") {
      if (
        stalled &&
        !this.releaseConsumers &&
        frame.delta.message_type === "assistant_message"
      ) {
        const bytes = Buffer.byteLength(JSON.stringify(frame.delta.content));
        if (bytes >= 8192) {
          this.stalledFrames++;
          this.stalledBytes += bytes;
        }
      }
      if (frame.delta.message_type === "client_tool_end") {
        const id = frame.delta.tool_call_id.replace(/^call-/, "progress-");
        this.metrics.receive(
          id,
          {
            type: "client_tool_end",
            runtime: scope,
            success: frame.delta.status === "success",
          },
          now,
        );
      }
      if (frame.delta.message_type === "loop_error")
        this.faults.set(frame.idempotency_key, {
          scope,
          reason: frame.delta.stop_reason,
          error: frame.delta.message,
        });
    } else if (frame.type === "turn_finished") {
      const key =
        frame.run_id?.replace(/^run-/, "") ??
        frame.terminal_consumer_ids?.[0]?.replace(/^(ui|audit)-/, "");
      const consumers = frame.terminal_consumer_ids ?? [];
      this.oracle.observe("terminal", key, scope, {
        terminal: frame.idempotency_key,
        consumers,
        generation,
      });
      if (frame.stop_reason !== "end_turn" || frame.error)
        this.faults.set(frame.idempotency_key, {
          scope,
          reason: frame.stop_reason,
          error: frame.error,
        });
      for (const consumer of consumers) {
        const hold =
          !this.releaseConsumers &&
          (stalled ||
            (generation === 1 &&
              (key?.startsWith("prime-") ||
                (this.options.scenario === "crash-recovery" &&
                  consumer.startsWith("audit-")))));
        if (!this.oracle.get(key, scope)?.required?.has(consumer)) continue;
        const receipt = JSON.stringify([frame.idempotency_key, consumer]);
        if (hold) this.held.set(receipt, { frame, key, consumer });
        else {
          this.held.delete(receipt);
          this.ack(frame, key, consumer);
        }
      }
    }
  }

  schedule(start, floorPing) {
    const events = [];
    const duration = this.options.duration * 1000;
    const add = (offset, fn) => events.push({ at: start + offset, fn });
    if (!floorPing)
      this.scopes.forEach((scope, index) => {
        const periodic = (period, fn) => {
          const phase = this.random() * Math.min(period, duration / 3, 2000);
          for (let t = phase, n = 0; t < duration; t += period, n++) {
            const sequence = n;
            add(t, (at) => fn(at, sequence));
            if (this.options.scenario === "crash-recovery") break;
          }
        };
        periodic(20_000, (at, n) => {
          const key = `input-${this.options.seed}-${index}-${n}`;
          if (!n) this.firstKeys.set(scope.conversation_id, key);
          this.input(scope, key, at);
        });
        periodic(2000, (at, n) => {
          if (
            this.options.scenario !== "reconnect-storm" ||
            this.relay.generation > 1
          )
            this.sync(scope, at, index + n);
        });
        periodic(5000, (at) =>
          this.request(
            "toolUpdate",
            {
              type: "runtime_external_tools_update",
              updates: [{ runtimes: [scope], external_tools: toolsGroup }],
            },
            scope,
            "runtime_external_tools_update_response",
            at,
          ),
        );
      });
    events.sort((a, b) => a.at - b.at);
    let next = 0;
    let probe = start;
    const tick = () => {
      const now = performance.now();
      while (next < events.length && events[next].at <= now) {
        const { at, fn } = events[next++];
        fn(at);
      }
      while (probe <= now) {
        if (floorPing) {
          const id = `probe-${++this.seq}`;
          this.metrics.offer(id, "probe", undefined, probe, "pong");
          floorPing().then(
            () => this.metrics.receive(id, { type: "pong" }),
            () => {},
          );
        } else
          this.request(
            "probe",
            { type: "app_server_info" },
            undefined,
            "app_server_info_response",
            probe,
          );
        probe += 20;
      }
    };
    const timer = setInterval(() => {
      try {
        tick();
      } catch (error) {
        this.metrics.errors.push(error.message);
        clearInterval(timer);
      }
    }, 5);
    return (flush = false) => {
      clearInterval(timer);
      if (flush) tick();
    };
  }
}
