#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { runTrial } from "./trial.js";

const { values } = parseArgs({
  options: {
    scenario: { type: "string", default: "steady-100" },
    scopes: { type: "string", default: "100" },
    seed: { type: "string", default: "37" },
    duration: { type: "string", default: "720" },
    drain: { type: "string", default: "90" },
    barrier: { type: "string", default: "30" },
    disk: { type: "string", default: "idle" },
    writers: { type: "string", default: "1" },
    "input-bytes": { type: "string", default: "1024" },
    journal: {
      type: "boolean",
      default: process.env.LETTA_LISTENER_STATE_JOURNAL === "1",
    },
    strace: { type: "boolean" },
    single: { type: "boolean" },
    runtime: { type: "string", default: "bun" },
    entry: { type: "string" },
    output: { type: "string" },
  },
});
for (const [name, choices] of Object.entries({
  scenario: [
    "steady-100",
    "reconnect-storm",
    "slow-consumer",
    "no-io-floor",
    "crash-recovery",
  ],
  runtime: ["bun", "node"],
  disk: ["idle", "contended", "both"],
})) {
  if (!choices.includes(values[name]))
    throw Error(`--${name} must be one of ${choices.join(", ")}`);
}
for (const name of [
  "scopes",
  "duration",
  "seed",
  "drain",
  "barrier",
  "writers",
  "input-bytes",
]) {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < (name === "seed" ? 0 : 1))
    throw Error(`Invalid --${name}: ${values[name]}`);
  values[name] = value;
}
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () =>
    controller.abort(new Error(`Benchmark received ${signal}`)),
  );
}
const options = {
  signal: controller.signal,
  ...values,
  paired: !values.single,
  scratch: resolve(".cache/shared-listener"),
  entry: resolve(
    values.entry ?? (values.runtime === "node" ? "letta.js" : "src/index.ts"),
  ),
};
const results = [];
for (const disk of values.disk === "both"
  ? ["idle", "contended"]
  : [values.disk]) {
  if (controller.signal.aborted) break;
  const result = await runTrial({ ...options, disk });
  results.push(result);
  console.error(
    `${result.scenario}  ${disk}  live ${result.peakLiveScopes}/${result.scopes}  reconnects ${result.reconnects ?? 0}  max probe gap ${result.controlProbeGapMaxMs?.toFixed(1) ?? "-"} ms`,
  );
  console.error(
    `healthy inputs/s ${result.healthyInputThroughput.completedPerSecond?.toFixed(2) ?? "-"}  cancellations ${result.healthyCancellations}  errors ${result.healthyErrors}  unexpected socket closes ${result.unexpectedTransportCloses}`,
  );
  if (Array.isArray(result.trace)) {
    for (const { pid, groups } of result.trace) {
      console.error(
        `PID ${pid}  fsync/fdatasync  ${Object.entries(groups)
          .map(([name, n]) => `${name} ${n.fsync}/${n.fdatasync}`)
          .join("  ")}`,
      );
    }
  }
  console.error(
    "operation              completed/offered    p50 ms    p95 ms    p99 ms    max ms",
  );
  function row(name, counts, stats) {
    console.error(
      name.padEnd(23) +
        counts.padStart(17) +
        ["p50", "p95", "p99", "max"]
          .map((k) => (stats[k]?.toFixed(2) ?? "-").padStart(10))
          .join(""),
    );
  }
  for (const loop of result.loopMs)
    row("listener loop", String(loop.samples), loop);
  for (const [phase, operations] of Object.entries(result.phases)) {
    for (const [kind, group] of Object.entries(operations))
      row(
        `${phase}/${kind}`,
        `${group.completed}/${group.offered}`,
        group.scheduledToWireMs,
      );
  }
  if (result.failures.length) {
    console.error([...new Set(result.failures)].slice(0, 10).join("\n"));
    process.exitCode = 1;
  }
  if (values.output) {
    await mkdir(dirname(resolve(values.output)), { recursive: true });
    await writeFile(values.output, `${JSON.stringify(results)}\n`);
  }
}
if (!values.output) console.log(JSON.stringify(results));
