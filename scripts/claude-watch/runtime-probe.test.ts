import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureClaudeRuntime,
  createClaudeRuntimeCommandPlan,
  normalizeVolatile,
  parseClaudeStream,
} from "./runtime-probe.ts";
import {
  type CommandResult,
  type CommandRunner,
  type CommandSpec,
  sandboxClaudeCommand,
} from "./runtime-sandbox.ts";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "runtime-probe-test-"));
  tempRoots.push(root);
  return root;
}

function result(
  stdout = "",
  overrides: Partial<CommandResult> = {},
): CommandResult {
  return {
    exitCode: 0,
    stdout,
    stderr: "",
    timedOut: false,
    truncated: false,
    signal: null,
    ...overrides,
  };
}

describe("command planning", () => {
  test("rejects ranges and dist tags", () => {
    expect(() => createClaudeRuntimeCommandPlan("latest", "/tmp/x")).toThrow(
      "exact",
    );
    expect(() => createClaudeRuntimeCommandPlan("^1.2.3", "/tmp/x")).toThrow(
      "exact",
    );
  });

  test("container sandbox mounts only the disposable root and hides secret values from argv", () => {
    const plan = createClaudeRuntimeCommandPlan("1.2.3", "/tmp/probe-root", {
      env: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "sk-ant-never-in-argv",
        GH_TOKEN: "must-not-be-in-plan",
      },
    });
    const sandboxed = sandboxClaudeCommand(plan.init, plan.root);
    const serialized = sandboxed.args.join(" ");
    expect(sandboxed.command).toBe("/usr/bin/docker");
    expect(serialized).toContain("/tmp/probe-root:/watch:rw");
    expect(serialized).toContain("node:22.23.4-bookworm@sha256:");
    expect(serialized).toContain("--cap-drop ALL");
    expect(serialized).toContain("--read-only");
    expect(serialized).toContain("--env ANTHROPIC_API_KEY");
    expect(serialized).not.toContain("sk-ant-never-in-argv");
    expect(serialized).not.toContain("GH_TOKEN");
    expect(serialized).not.toContain(process.cwd());
  });
});

describe("stream parsing and normalization", () => {
  test("rejects malformed and empty streams without including raw data", () => {
    expect(() => parseClaudeStream('{"type":"system"}\n{secret')).toThrow(
      "line 2",
    );
    expect(() => parseClaudeStream(" \n")).toThrow("no events");
    try {
      parseClaudeStream("not-json-containing-sk-ant-supersecret");
    } catch (error) {
      expect(String(error)).not.toContain("supersecret");
    }
  });

  test("removes volatile fields, paths, identifiers, timestamps, and secrets", () => {
    expect(
      normalizeVolatile({
        session_id: "drop",
        timestamp: "drop",
        stable: "at /tmp/random-123/file",
        nested: { request_id: "drop", token: "sk-ant-abcdefghijk" },
      }),
    ).toEqual({ nested: {}, stable: "at <tmp>" });
  });
});

describe("capture orchestration", () => {
  function successfulRunner(
    version = "1.2.3",
    calls: CommandSpec[] = [],
  ): CommandRunner {
    return async (spec) => {
      calls.push(spec);
      switch (spec.label) {
        case "verify-package":
          return result(version);
        case "version":
          return result(`${version} (Claude Code)`);
        case "help":
          return result("--permission-mode auto (default: auto)");
        case "auto-mode-defaults":
          return result('{"allow":["Read"],"soft_deny":[]}');
        case "doctor":
          return result("Doctor OK");
        default:
          return result();
      }
    };
  }

  test("fails package version mismatch before invoking the binary", async () => {
    const root = await temporaryRoot();
    const calls: CommandSpec[] = [];
    await expect(
      captureClaudeRuntime({
        version: "1.2.3",
        tempDir: root,
        runner: successfulRunner("1.2.4", calls),
      }),
    ).rejects.toThrow("package version mismatch");
    expect(calls.some((call) => call.label === "version")).toBe(false);
  });

  test("nonzero authenticated stream fails safely", async () => {
    const root = await temporaryRoot();
    const base = successfulRunner();
    const runner: CommandRunner = async (spec) =>
      spec.label === "init-stream"
        ? result("", {
            exitCode: 2,
            stderr: "internal failure: sk-ant-do-not-print",
          })
        : base(spec);
    await expect(
      captureClaudeRuntime({
        version: "1.2.3",
        tempDir: root,
        env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "secret" },
        runner,
      }),
    ).rejects.toThrow("exited nonzero");
  });
});
