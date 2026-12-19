import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  spawnManagedWorkloadProcess,
  spawnSubagentProcess,
} from "@/agent/subagents/subagent-process";

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Process ${pid} remained alive`);
}

describe.skipIf(process.platform === "win32")("subagent process", () => {
  test("stops the launcher and a descendant that outlives graceful cancellation", async () => {
    const descendantScript = [
      'process.on("SIGINT", () => {});',
      'process.stdout.write("ready\\n");',
      "setInterval(() => {}, 1000);",
    ].join("");
    const launcherScript = [
      'const { spawn } = require("node:child_process");',
      'const descendant = spawn(process.execPath, ["-e", process.argv[1]], { stdio: ["ignore", "pipe", "ignore"] });',
      'descendant.stdout.once("data", () => process.stdout.write(String(descendant.pid) + "\\n"));',
      'process.on("SIGINT", () => process.exit(130));',
      "setInterval(() => {}, 1000);",
    ].join("");
    const controller = new AbortController();
    const running = spawnSubagentProcess(
      process.execPath,
      ["-e", launcherScript, descendantScript],
      {
        cwd: process.cwd(),
        env: process.env,
        signal: controller.signal,
        forceKillGraceMs: 100,
      },
    );

    const [chunk] = await once(running.process.stdout, "data");
    const descendantPid = Number(String(chunk).trim());
    expect(descendantPid).toBeGreaterThan(0);

    controller.abort();
    const result = await running.completion;

    expect(running.wasAborted()).toBe(true);
    expect(result.exitCode).toBe(130);
    await waitForProcessExit(descendantPid);
  }, 10_000);
});

test.skipIf(process.platform !== "win32")(
  "managed cancellation kills a Windows cmd wrapper and its descendant",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "managed-cmd-tree-"));
    const launcher = join(dir, "launcher.cjs");
    const shim = join(dir, "codex.cmd");
    writeFileSync(
      launcher,
      [
        'const { spawn } = require("node:child_process");',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'child.once("spawn", () => process.stdout.write(String(child.pid) + "\\n"));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${launcher}"\r\n`);
    const controller = new AbortController();
    const running = await spawnManagedWorkloadProcess(shim, [], {
      cwd: dir,
      env: process.env,
      signal: controller.signal,
    });
    try {
      const [chunk] = await once(running.process.stdout, "data");
      const descendantPid = Number(String(chunk).trim());
      expect(descendantPid).toBeGreaterThan(0);
      expect(() => process.kill(descendantPid, 0)).not.toThrow();
      controller.abort();
      await running.completion;
      expect(running.wasAborted()).toBe(true);
      await waitForProcessExit(descendantPid);
      if (running.process.pid) await waitForProcessExit(running.process.pid);
    } finally {
      controller.abort();
      await running.completion;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  10_000,
);

test("subagent launch inherits an ephemeral broker and closes it on process exit", async () => {
  const { runWithRuntimeContext } = await import("@/runtime-context");
  const { createMcpSubprocessBrokerClient } = await import(
    "@/backend/api/mcp-subprocess-client"
  );
  const running = runWithRuntimeContext({ agentId: "parent" }, () =>
    spawnSubagentProcess(
      process.execPath,
      [
        "-e",
        "process.stdout.write(JSON.stringify({ LETTA_MCP_SUBPROCESS_BROKER_KEY: process.env.LETTA_MCP_SUBPROCESS_BROKER_KEY, LETTA_MCP_SUBPROCESS_BROKER_SOCKET: process.env.LETTA_MCP_SUBPROCESS_BROKER_SOCKET }));",
      ],
      { cwd: process.cwd(), env: process.env },
    ),
  );
  let output = "";
  running.process.stdout.on("data", (chunk) => {
    output += chunk;
  });
  await running.completion;
  const env = JSON.parse(output);
  expect(env.LETTA_MCP_SUBPROCESS_BROKER_KEY).toHaveLength(64);
  expect(env.LETTA_MCP_SUBPROCESS_BROKER_SOCKET).toBeTruthy();
  const client = createMcpSubprocessBrokerClient(env);
  if (!client) throw new Error("missing broker");
  await expect(client.post("/v1/subagent-tools/list")).rejects.toThrow();
});
