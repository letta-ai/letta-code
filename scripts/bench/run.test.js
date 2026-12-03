import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { trackChild } from "./child-process.js";

let benchmark;
afterEach(async () => {
  try {
    await benchmark?.stop();
  } finally {
    benchmark = undefined;
  }
}, 10_000);

test("five simultaneous real listener turns persist, execute once and retire after ACK", async () => {
  const child = spawn(
    "node",
    [
      fileURLToPath(new URL("./run.js", import.meta.url)),
      "--scopes",
      "5",
      "--duration",
      "1",
      "--drain",
      "25",
    ],
    {
      detached: process.platform !== "win32",
      env: { ...process.env, LETTA_BENCH_INHERIT_PROCESS_GROUP: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  benchmark = trackChild(child);
  let output = "",
    table = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    table += chunk;
  });
  const status = await benchmark.wait(50_000);
  expect(status?.code, table || "Benchmark did not close successfully").toBe(0);
  const [result] = JSON.parse(output);
  expect(result.failures).toEqual([]);
  expect(result.peakLiveScopes).toBe(5);
  expect(result.connectionId).toMatch(/^conn-.+$/);
  expect(result.durableScopes).toHaveLength(5);
  for (let index = 0; index < 5; index++) {
    const agentId = `agent-bench-${Math.floor(index / 2)}`;
    const conversationId = `conv-bench-${index}`;
    const key = `input-37-${index}-0`;
    expect(result.durableScopes).toContainEqual(
      expect.objectContaining({
        agentId,
        conversationId,
        connectionId: result.connectionId,
        generation: 1,
        key,
        runId: `run-${key}`,
      }),
    );
  }
  expect(result.reconnects).toBe(0);
  for (const [kind, offered] of Object.entries({
    attach: 5,
    sync: 5,
    input: 6,
    tool: 6,
    toolUpdate: 5,
    toolProgress: 6,
  })) {
    expect(result.operations[kind]).toMatchObject({
      offered,
      completed: offered,
      missing: 0,
    });
  }
  expect(
    result.oracleEvents.find(
      (event) => event.kind === "backend" && event.key.startsWith("steer-"),
    )?.runKey,
  ).toBe("input-37-0-0");
  expect(result.operations.localSearch).toMatchObject({
    offered: 1,
    completed: 1,
  });
  expect(result.loopMs[0].samples).toBeGreaterThan(0);
  expect(result.controlProbeGapMaxMs).toBeGreaterThan(0);
  expect(
    result.oracleEvents.filter((event) => event.kind === "effect"),
  ).toHaveLength(6);
}, 60_000);
