import { describe, expect, test } from "bun:test";
import { SUBAGENT_STDOUT_LOST_MARKER } from "@/utils/subagent-stdout-failure";

const guardUrl = new URL("./headless-stdout-guard.ts", import.meta.url).href;

async function runWithStdoutError(options: {
  env?: Record<string, string>;
  code?: string;
}): Promise<{ status: number; stderr: string }> {
  const script = [
    `const { installHeadlessStdoutGuard } = await import(${JSON.stringify(guardUrl)});`,
    "installHeadlessStdoutGuard();",
    `process.stdout.emit("error", Object.assign(new Error("stream failed"), { code: ${JSON.stringify(options.code ?? "EPIPE")} }));`,
    "process.exit(42);",
  ].join("\n");

  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, LETTA_PARENT_AGENT_ID: "", ...options.env },
    stdout: "ignore",
    stderr: "pipe",
    timeout: 15_000,
  });
  const [status, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  return { status, stderr };
}

describe("installHeadlessStdoutGuard", async () => {
  test("subagent child exits 1 with the marker flushed to stderr", async () => {
    const { status, stderr } = await runWithStdoutError({
      env: { LETTA_PARENT_AGENT_ID: "agent-parent-1" },
    });
    expect(status).toBe(1);
    expect(stderr).toContain(SUBAGENT_STDOUT_LOST_MARKER);
    expect(stderr).toContain("EPIPE");
  });

  test("non-subagent EPIPE stays a clean exit 0", async () => {
    const { status, stderr } = await runWithStdoutError({});
    expect(status).toBe(0);
    expect(stderr).not.toContain(SUBAGENT_STDOUT_LOST_MARKER);
  });

  test("subagent child reports non-EPIPE stdout errors too", async () => {
    const { status, stderr } = await runWithStdoutError({
      env: { LETTA_PARENT_AGENT_ID: "agent-parent-1" },
      code: "ERR_STREAM_DESTROYED",
    });
    expect(status).toBe(1);
    expect(stderr).toContain(SUBAGENT_STDOUT_LOST_MARKER);
    expect(stderr).toContain("ERR_STREAM_DESTROYED");
  });
});
