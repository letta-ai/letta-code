import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSubagentProcess } from "@/agent/subagents/subagent-process";
import { runClaudeTurn } from "./claude-stream-session";
import { CodexAppServerClient } from "./codex-app-server-client";

const prompt = "x".repeat(4 * 1024 * 1024);

function exitingWorker(signal?: AbortSignal) {
  return spawnSubagentProcess(
    process.execPath,
    ["-e", 'process.stdin.once("data", () => process.exit(1))'],
    { cwd: process.cwd(), env: {}, signal },
  );
}

test("Codex closes pending requests when the child exits during a notification write", async () => {
  const worker = exitingWorker();
  const client = new CodexAppServerClient(
    worker.process,
    () => {},
    () => {},
  );
  const pending = client.request("initialize", {});
  const rejected = assert.rejects(pending);
  client.notify("initialized", { prompt });
  await worker.completion;
  await rejected;
  assert.ok(client.closeError);
});

test("Claude fails the turn when the child exits during the initial write", async () => {
  const result = await runClaudeTurn(
    { parentAgentId: "parent", cwd: process.cwd(), prompt },
    { createTransport: ({ signal }) => exitingWorker(signal) },
  );
  assert.equal(result.success, false);
  assert.match(
    result.error ?? "",
    /EPIPE|ECONNRESET|exited before a final result/,
  );
});
