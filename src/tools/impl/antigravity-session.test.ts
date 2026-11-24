import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  runAntigravityTurn,
  sendAntigravityMessage,
} from "./antigravity-session";
import { persistNativeSessionOwner } from "./native-session-owner";

test("a different agent cannot resume or enqueue a turn on an owned Antigravity conversation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "letta-antigravity-owner-"));
  const configDir = process.env.LETTA_CONFIG_DIR;
  try {
    process.env.LETTA_CONFIG_DIR = dir;
    const id = randomUUID();
    persistNativeSessionOwner("antigravity", id, {
      agentId: "owner",
      conversationId: "conversation",
    });
    const options = {
      parentAgentId: "other",
      resumeSessionId: id,
      prompt: "continue",
      cwd: dir,
    };
    expect(() => sendAntigravityMessage(options, {}, {})).toThrow(
      "does not belong",
    );
    const result = await runAntigravityTurn(options, {}, {});
    expect(result.success).toBe(false);
    expect(result.error).toContain("does not belong");
  } finally {
    if (configDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = configDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "headless tool permission follows the parent and an empty denied turn fails",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "letta-antigravity-tool-"));
    const configDir = process.env.LETTA_CONFIG_DIR;
    try {
      process.env.LETTA_CONFIG_DIR = dir;
      await writeFile(
        join(dir, "agy"),
        `#!/usr/bin/env node
const conversation_id = require("node:crypto").randomUUID();
process.stdin.once("data", () => {
  const allowed = process.argv.includes("--dangerously-skip-permissions");
  console.log(JSON.stringify({ event: "init", conversation_id }));
  console.log(JSON.stringify({ event: "result", result: { conversation_id, status: "SUCCESS", response: allowed ? "Linux" : "", denied_actions: allowed ? [] : [{action: "command", display_name: "Bash"}] } }));
});`,
        { mode: 0o755 },
      );
      const run = () =>
        runAntigravityTurn(
          { cwd: dir, parentAgentId: "owner", prompt: "Run uname -s" },
          { PATH: `${dir}:${process.env.PATH}` },
          {},
        );
      const denied = await runWithRuntimeContext(
        { permissionMode: "standard" },
        run,
      );
      expect(denied.success).toBe(false);
      expect(denied.error).toContain("permission denied");
      const allowed = await runWithRuntimeContext(
        { permissionMode: "unrestricted" },
        run,
      );
      expect(allowed.success).toBe(true);
      expect(allowed.report).toBe("Linux");
    } finally {
      if (configDir === undefined) delete process.env.LETTA_CONFIG_DIR;
      else process.env.LETTA_CONFIG_DIR = configDir;
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("Antigravity rejects a queued steer when its active turn has ended", async () => {
  const dir = await mkdtemp(join(tmpdir(), "letta-antigravity-owner-"));
  const configDir = process.env.LETTA_CONFIG_DIR;
  try {
    process.env.LETTA_CONFIG_DIR = dir;
    const id = randomUUID();
    persistNativeSessionOwner("antigravity", id, {
      agentId: "owner",
      conversationId: "conversation",
    });
    const rejected = new Error("Queued steer could not be delivered");
    expect(() =>
      sendAntigravityMessage(
        {
          parentAgentId: "owner",
          resumeSessionId: id,
          prompt: "continue",
          cwd: dir,
          beforeResume: () => {
            throw rejected;
          },
        },
        {},
        {},
      ),
    ).toThrow(rejected);
  } finally {
    if (configDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = configDir;
    await rm(dir, { recursive: true, force: true });
  }
});
