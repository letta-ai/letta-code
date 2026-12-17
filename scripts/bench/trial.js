import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createBackend } from "./backend.js";
import { prepareDisk } from "./disk.js";
import { DurableScopes } from "./durable-scopes.js";
import { benchListenerScope, verifyStorage } from "./journal-evidence.js";
import {
  canTrace,
  describeArm,
  fileSystem,
  readPendingTerminals,
  readTrace,
  startProcess,
  waitFor,
} from "./process.js";
import { startRelay } from "./relay.js";
import { TerminalRetirement } from "./terminal-retirement.js";
import { Workload } from "./workload.js";

export async function runTrial(options) {
  const { seed, scenario, duration, drain, disk, scratch } = options;
  const stateScope = benchListenerScope(seed);
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, "trial-"));
  const floor = scenario === "no-io-floor";
  const storm = scenario === "reconnect-storm";
  const crash = scenario === "crash-recovery";
  const slow = scenario === "slow-consumer";
  const work = new Workload({ ...options, cwd: join(root, "cwd") });
  const { scopes, metrics, oracle } = work;
  const durable = new DurableScopes(scopes);
  const backend = createBackend({
    scopes,
    oracle,
    slow,
    outputDir: join(root, "background"),
    serviceMs: Math.min(15_000, duration * 500),
    onTool: (...args) => work.onTool(...args),
  });
  const failures = [];
  const result = {
    scenario,
    seed,
    disk,
    scopes: scopes.length,
    duration,
    runtime: options.runtime,
    entry: options.entry,
    barrierSeconds: options.barrier,
    drainSeconds: drain,
    filesystem: fileSystem(root),
    paired: options.paired,
    streamBytesPerSecond: slow ? 4 * 1024 * 1024 : null,
    failures,
    durableScopes: [],
    loopMs: [],
    processes: [],
    trace: options.strace ? [] : null,
  };
  const trace = options.strace && canTrace();
  if (options.strace && !trace) result.trace = "strace unavailable";
  let relay, listener, pressure, stopSchedule;
  let retirement;
  let start, end, wallStart, deadline;
  const guards = () => {
    options.signal?.throwIfAborted();
    listener?.check();
    if (relay?.errors.length) throw Error(relay.errors[0]);
  };
  const wait = (fn, label, ms = drain * 1000) =>
    waitFor(
      fn,
      label,
      Math.min(
        ms,
        deadline ? Math.max(1, deadline - performance.now()) : Infinity,
      ),
      guards,
    );
  const launch = async () => {
    listener = await startProcess({
      ...options,
      root,
      baseUrl: relay?.baseUrl,
      floor,
      trace,
      generation: result.processes.length + 1,
    });
    result.processes.push({ pid: listener.pid, prefix: listener.prefix });
    if (!floor)
      await wait(() => relay.ready, "registered listener connection", 30_000);
  };
  const attachAll = async () => {
    const attaches = scopes.map((scope) => work.attach(scope));
    await wait(
      () => attaches.every((op) => op.received !== undefined),
      "scope attaches",
    );
    if (metrics.errors.length) throw Error(metrics.errors[0]);
    await wait(
      () => durable.connected(relay.generation),
      "listener-reported connection and agent for every attached scope",
    );
  };
  const finishProbe = async (timeoutMs = drain * 1000) => {
    if (!listener) return;
    const remaining = Math.max(1000, Math.ceil(deadline - performance.now()));
    const histogram = await listener.probe(
      "stop",
      Math.min(remaining, timeoutMs),
    );
    result.loopMs.push({ pid: listener.pid, ...histogram });
  };
  try {
    result.arm = await describeArm(options.entry, floor);
    if (!floor) {
      relay = await startRelay({
        seed,
        paired: options.paired,
        streamBytesPerSecond: result.streamBytesPerSecond,
        backend: backend.handle,
        onFrame(frame, generation, channel) {
          durable.observe(frame, generation, relay.connectionId);
          work.handle(frame, generation);
          if (crash && frame.type === "turn_finished" && channel !== "control")
            throw Error(
              "Crash recovery terminal arrived outside the control queue",
            );
          retirement?.observe(frame, generation, channel);
        },
      });
      work.relay = relay;
    }
    pressure = await prepareDisk(
      root,
      seed,
      disk === "contended" ? options.writers : 0,
    );
    await launch();
    if (!floor) {
      await attachAll();
      result.storage = await verifyStorage(
        root,
        relay.baseUrl,
        options.journal,
        stateScope,
      );
    }
    if (storm) {
      metrics.phase = "prime";
      for (const [i, scope] of scopes.entries())
        work.input(scope, `prime-${seed}-${i}`, performance.now());
      await wait(
        () => work.held.size === scopes.length,
        "pending terminals for storm replay",
      );
      await sleep(30_100, undefined, { signal: options.signal });
    }
    result.probe = await listener.probe("start");
    metrics.phase = "load";
    pressure.start();
    start = performance.now();
    wallStart = Date.now();
    deadline = start + (duration + drain) * 1000;
    stopSchedule = work.schedule(
      start,
      floor ? () => listener.probe("ping") : null,
    );
    if (!floor) {
      await wait(
        () => backend.active.size === scopes.length,
        "distinct concurrent backend streams",
        options.barrier * 1000,
      );
      await wait(
        async () => {
          result.durableScopes = await durable.readTurnRecords(
            root,
            relay.baseUrl,
            work.firstKeys,
            relay.generation,
            options.journal,
            stateScope,
          );
          return (
            result.durableScopes.length === scopes.length &&
            backend.active.size === scopes.length
          );
        },
        "conn-backed live turn records",
        options.barrier * 1000,
      );
      if (scenario === "steady-100") {
        const scheduled = performance.now();
        const steering = scopes
          .filter((_, index) => index % 10 === 0)
          .map((scope) =>
            work.input(
              scope,
              `steer-${work.firstKeys.get(scope.conversation_id)}`,
              scheduled,
            ),
          );
        await wait(
          () => steering.every((op) => op.received !== undefined),
          "live steering admissions",
        );
      }
      if (crash) {
        for (const scope of scopes) {
          const key = work.firstKeys.get(scope.conversation_id);
          work.input(scope, key, performance.now(), `audit-${key}`);
        }
        await wait(
          () =>
            [...oracle.inputs.values()].every(
              (entry) => entry.accepted.size === 2,
            ),
          "both consumers admitted",
        );
      }
      if (storm) {
        metrics.phase = "reconnect";
        work.beginOutage();
        relay.disconnect();
        await wait(
          () => relay.generation > 1 && relay.ready,
          "replacement connection",
        );
        work.outage = false;
        const scheduled = performance.now();
        result.stormBurstAtMs = scheduled;
        for (const scope of scopes) {
          work.sync(scope, scheduled, 0, true);
          work.input(
            scope,
            work.firstKeys.get(scope.conversation_id),
            scheduled,
          );
        }
        await wait(
          () => durable.connected(relay.generation),
          "listener-reported scope connections after replacement",
        );
      }
      metrics.phase = "load";
      backend.release();
      if (crash) {
        await wait(async () => {
          if (work.held.size !== scopes.length) return false;
          const rows = await readPendingTerminals(
            root,
            relay.baseUrl,
            options.journal,
            stateScope,
          );
          return (
            rows.length === scopes.length &&
            rows.every(
              (row) =>
                oracle.terminalKeys.has(row.id) &&
                row.owner.connectionId === relay.connectionId &&
                row.acknowledgedConsumerIds.length === 1 &&
                row.acknowledgedConsumerIds[0] ===
                  `ui-${oracle.terminalKeys.get(row.id).key}`,
            )
          );
        }, "durable first ACK before SIGKILL");
        await finishProbe();
        work.beginOutage();
        metrics.phase = "restart";
        result.kill = await listener.stop("SIGKILL");
        await launch();
        work.outage = false;
        await listener.probe("start");
        await attachAll();
        for (const scope of scopes)
          work.input(
            scope,
            work.firstKeys.get(scope.conversation_id),
            performance.now(),
          );
      }
    }
    if (!crash)
      await sleep(
        Math.max(0, start + duration * 1000 - performance.now()),
        undefined,
        { signal: options.signal },
      );
    if (!floor) {
      if (slow) {
        await wait(() => work.held.size > 0, "withheld flooded-scope terminal");
        work.releaseConsumers = true;
        for (const { frame, key, consumer } of work.held.values())
          work.ack(frame, key, consumer);
        work.held.clear();
      }
      let nextReplay = 0;
      await wait(() => {
        if ((storm || crash) && performance.now() >= nextReplay) {
          for (const { frame } of work.held.values())
            work.sync(frame.runtime, performance.now());
          nextReplay = performance.now() + 2000;
        }
        return [...oracle.inputs.values()].every(
          (entry) => entry.terminal && entry.acks.size === entry.consumers.size,
        );
      }, "all required terminal consumers");
      await wait(
        async () =>
          (
            await readPendingTerminals(
              root,
              relay.baseUrl,
              options.journal,
              stateScope,
            )
          ).length === 0,
        "final ACK retirement",
      );
      if (crash) {
        retirement = new TerminalRetirement(relay.generation);
        result.retirementMarkers = retirement.receipts;
        await retirement.verify(work, wait);
      }
      await wait(
        () => backend.toolResults.settled(),
        "completed background tool outputs",
      );
    }
    end = performance.now();
    stopSchedule(true);
    await finishProbe();
    await wait(
      () =>
        [...metrics.operations.values()].every(
          (op) => op.received !== undefined || op.fault,
        ),
      "outstanding wire replies",
    );
  } catch (error) {
    failures.push(error.message);
    if (listener && start && !end) {
      stopSchedule?.(true);
      try {
        await finishProbe(10_000);
      } catch (error) {
        failures.push(error.message);
        result.partialLoopMs = listener.lastLoopSample;
      }
    }
  } finally {
    stopSchedule?.();
    backend.release();
    end ??= performance.now();
    if (relay)
      result.connections = relay.connections.map((entry) => ({ ...entry }));
    if (listener) {
      if (failures.length) result.listenerLog = listener.log;
      try {
        await listener.stop();
      } catch (error) {
        failures.push(`Listener teardown: ${error.message}`);
      }
    }
    if (pressure) {
      try {
        result.diskWriters = await pressure.stop();
      } catch (error) {
        failures.push(`Disk writer: ${error.message}`);
      }
    }
    if (relay) {
      result.connectionId = relay.connectionId;
      result.registrations = relay.registrations;
      result.reconnects = Math.max(
        0,
        relay.generation -
          1 -
          Number(
            crash &&
              (result.kill?.signal === "SIGKILL" ||
                result.kill?.method === "taskkill.exe"),
          ),
      );
      await relay.close();
      failures.push(...relay.errors);
    }
    if (trace && wallStart) {
      try {
        for (const proc of result.processes)
          result.trace.push(
            await readTrace(
              root,
              proc.prefix,
              proc.pid,
              wallStart,
              wallStart + end - start,
            ),
          );
      } catch (error) {
        failures.push(error.message);
      }
    }
    for (const proc of result.processes) delete proc.prefix;
    await rm(root, { recursive: true, force: true });
  }
  result.operations = metrics.summary();
  const healthy = (op) => !slow || op.scope !== scopes[0].conversation_id;
  result.healthyOperations = metrics.summary(healthy);
  result.healthyCancellations = 0;
  result.healthyErrors = 0;
  for (const { scope, reason } of work.faults.values()) {
    if (!healthy({ scope: scope?.conversation_id })) continue;
    if (/cancel/.test(reason)) result.healthyCancellations++;
    else result.healthyErrors++;
  }
  result.controlProbeGapMaxMs =
    start === undefined ? null : metrics.probeGap(start, end);
  result.peakLiveScopes = backend.peak;
  result.elapsedMs = start === undefined ? null : end - start;
  const measuredInputs = [...metrics.operations.values()].filter(
    (op) => op.kind === "input" && op.phase !== "prime" && healthy(op),
  );
  const completedInputs = measuredInputs.filter((op) => op.success).length;
  result.healthyInputThroughput = {
    offered: measuredInputs.length,
    completed: completedInputs,
    completedPerSecond: result.elapsedMs
      ? (completedInputs * 1000) / result.elapsedMs
      : null,
  };
  result.phases = Object.fromEntries(
    [...new Set([...metrics.operations.values()].map((op) => op.phase))].map(
      (phase) => [phase, metrics.summary((op) => op.phase === phase)],
    ),
  );
  result.byScope = Object.fromEntries(
    scopes.map((scope) => [
      scope.conversation_id,
      metrics.summary(
        (op) => op.scope === scope.conversation_id && op.phase === "load",
      ),
    ]),
  );
  result.timingTargets = {
    loopP99Below10Ms:
      !trace && result.loopMs.length
        ? result.loopMs.every((h) => h.samples > 0 && h.p99 < 10)
        : null,
    probeGapAtMost250Ms:
      !trace && start !== undefined ? result.controlProbeGapMaxMs <= 250 : null,
    noMainThreadFlushes:
      trace && result.trace.length
        ? result.trace.every(
            (t) => t.groups.main.fsync + t.groups.main.fdatasync === 0,
          )
        : null,
  };
  result.stalledBytes = work.stalledBytes;
  result.stalledFrames = work.stalledFrames;
  result.floodChunks = backend.floodChunks;
  result.backendIntervals = backend.intervals;
  result.backgroundTools = [...backend.toolResults.background.values()];
  result.oracleEvents = oracle.events;
  result.wireTimeline = [...metrics.operations.values()];
  result.unhandledRequests = Object.fromEntries(backend.unhandled);
  failures.push(
    ...metrics.errors,
    ...oracle.verify(),
    ...[...backend.unhandled.keys()].map(
      (path) => `Unhandled fixture request: ${path}`,
    ),
  );
  result.unexpectedTransportCloses =
    result.connections?.filter((c) => c.closeMs && !c.fault).length ?? 0;
  if (result.unexpectedTransportCloses)
    failures.push(
      `${result.unexpectedTransportCloses} unexpected transport closures`,
    );
  if (
    storm &&
    !result.connections?.some(
      (c) => c.channel === "control" && c.fault === scenario && c.code === 1006,
    )
  )
    failures.push("Missing injected WebSocket 1006");
  if (!floor && result.reconnects !== Number(storm))
    failures.push(`Unexpected reconnect count: ${result.reconnects}`);
  if (!floor && result.durableScopes.length !== scopes.length)
    failures.push(
      `On-disk turn records matched ${result.durableScopes.length}/${scopes.length} live, registered scopes`,
    );
  if (result.healthyCancellations || result.healthyErrors)
    failures.push("Healthy turns cancelled or errored");
  if (!result.loopMs.length || result.loopMs.some((h) => !h.samples))
    failures.push("Missing main-thread loop samples");
  if (slow && (!result.floodChunks || !result.stalledFrames))
    failures.push("Stalled scope did not receive the flood");
  if (
    (storm || crash) &&
    [...oracle.inputs.values()]
      .filter((e) => crash || e.key.startsWith("prime-"))
      .some((e) => !e.deliveries.includes(1) || !e.deliveries.includes(2))
  )
    failures.push("Missing terminal replay on replacement");
  for (const [kind, op] of Object.entries(result.healthyOperations)) {
    if (op.offered !== op.completed + op.missingDuringFault)
      failures.push(`${kind}: ${op.completed}/${op.offered} healthy replies`);
  }
  return result;
}
