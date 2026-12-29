import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runPermissionRequestHooks,
  runPostToolUseFailureHooks,
  runPreCompactHooks,
  runPreToolUseHooks,
  runUserPromptSubmitHooks,
} from "@/hooks";
import { saveHooksToLocation } from "@/hooks/writer";
import { permissionMode } from "@/permissions/mode";
import { updateCommandPolicy } from "@/permissions/org-command-policy";
import { settingsManager } from "@/settings-manager";
import { workspaceKey } from "@/utils/workspace-trust";

const isWindows = process.platform === "win32";

describe.skipIf(isWindows)("Hooks Integration Tests", () => {
  let tempDir: string;
  let fakeHome: string;
  let originalHome: string | undefined;
  let originalConfig: string | undefined;

  beforeEach(async () => {
    permissionMode.setMode("standard");
    await settingsManager.reset();

    const baseDir = join(
      tmpdir(),
      `hooks-integration-${process.pid}-${Math.random().toString(36).slice(2)}`,
    );
    fakeHome = join(baseDir, "home");
    tempDir = join(baseDir, "project");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
    originalConfig = process.env.LETTA_CONFIG_DIR;
    process.env.LETTA_CONFIG_DIR = join(fakeHome, ".letta");

    await settingsManager.initialize();
    settingsManager.updateSettings({
      trustedWorkspaces: [workspaceKey(tempDir)],
    });
  });

  afterEach(async () => {
    await settingsManager.reset();

    process.env.HOME = originalHome;
    if (originalConfig === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = originalConfig;
    try {
      const baseDir = join(tempDir, "..");
      rmSync(baseDir, { recursive: true, force: true });
    } catch {}
  });

  function createHooksConfig(hooks: Record<string, unknown>) {
    const settingsDir = join(tempDir, ".letta");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.json"),
      JSON.stringify({ hooks }),
    );
  }

  test("host settings saves still persist hooks under organization policy", async () => {
    await updateCommandPolicy([{ command: "git push", description: null }]);
    const hooks = {
      SessionStart: [
        { hooks: [{ type: "command" as const, command: "echo ready" }] },
      ],
    };
    await saveHooksToLocation(hooks, "user", tempDir);
    await saveHooksToLocation(hooks, "project", tempDir);
    await settingsManager.flush();
    for (const root of [fakeHome, tempDir]) {
      const settings = await Bun.file(
        join(root, ".letta", "settings.json"),
      ).json();
      expect(settings.hooks).toEqual(hooks);
    }
  });

  describe("PreToolUse hooks", () => {
    test("blocks tool execution (exit 2)", async () => {
      createHooksConfig({
        PreToolUse: [
          {
            matcher: "Write",
            hooks: [
              {
                type: "command",
                command:
                  "echo 'Blocked: write to sensitive file' >&2 && exit 2",
              },
            ],
          },
        ],
      });

      const result = await runPreToolUseHooks(
        "Write",
        { file_path: "/etc/passwd" },
        undefined,
        tempDir,
      );

      expect(result.blocked).toBe(true);
      expect(result.feedback[0]).toContain("Blocked: write to sensitive file");
    });
  });

  describe("PostToolUseFailure hooks", () => {
    test("never blocks even with exit 2", async () => {
      createHooksConfig({
        PostToolUseFailure: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: "echo 'feedback with exit 2' >&2 && exit 2",
              },
            ],
          },
        ],
      });

      const result = await runPostToolUseFailureHooks(
        "Bash",
        { command: "bad" },
        "error",
        undefined,
        undefined,
        tempDir,
      );

      expect(result.blocked).toBe(false);
      expect(result.feedback).toHaveLength(1);
      expect(result.feedback[0]).toContain("feedback with exit 2");
    });
  });

  describe("PermissionRequest hooks", () => {
    test("can auto-allow permission (exit 0)", async () => {
      createHooksConfig({
        PermissionRequest: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: "exit 0" }],
          },
        ],
      });

      const result = await runPermissionRequestHooks(
        "Bash",
        { command: "ls" },
        "ask",
        "session",
        tempDir,
      );

      expect(result.blocked).toBe(false);
    });

    test("can auto-deny permission (exit 2)", async () => {
      createHooksConfig({
        PermissionRequest: [
          {
            matcher: "Bash",
            hooks: [
              {
                type: "command",
                command: "echo 'Denied: dangerous command' >&2 && exit 2",
              },
            ],
          },
        ],
      });

      const result = await runPermissionRequestHooks(
        "Bash",
        { command: "rm -rf /" },
        "ask",
        undefined,
        tempDir,
      );

      expect(result.blocked).toBe(true);
      expect(result.feedback[0]).toContain("Denied: dangerous command");
    });
  });

  describe("UserPromptSubmit hooks", () => {
    test("can block prompt submission (exit 2)", async () => {
      createHooksConfig({
        UserPromptSubmit: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: "echo 'Blocked: contains sensitive info' && exit 2",
              },
            ],
          },
        ],
      });

      const result = await runUserPromptSubmitHooks(
        "My password is secret123",
        false,
        undefined,
        undefined,
        tempDir,
      );

      expect(result.blocked).toBe(true);
    });
  });

  describe("PreCompact hooks", () => {
    test("can block compact operation (exit 2)", async () => {
      createHooksConfig({
        PreCompact: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: "echo 'Cannot compact now' >&2 && exit 2",
              },
            ],
          },
        ],
      });

      const result = await runPreCompactHooks(
        10000,
        100000,
        undefined,
        undefined,
        tempDir,
      );

      expect(result.blocked).toBe(true);
      expect(result.feedback[0]).toContain("Cannot compact now");
    });
  });

  describe("Complex scenarios", () => {
    test("first blocking hook stops subsequent hooks (sequential)", async () => {
      createHooksConfig({
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              { type: "command", command: "echo 'check 1'" },
              { type: "command", command: "echo 'BLOCKED' >&2 && exit 2" },
              { type: "command", command: "echo 'should not run'" },
            ],
          },
        ],
      });

      const result = await runPreToolUseHooks("Write", {}, undefined, tempDir);

      expect(result.blocked).toBe(true);
      expect(result.results).toHaveLength(2);
      expect(result.feedback[0]).toContain("BLOCKED");
    });

    test("error hooks do not block subsequent hooks", async () => {
      createHooksConfig({
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              { type: "command", command: "echo 'error' >&2 && exit 1" },
              { type: "command", command: "echo 'continued'" },
            ],
          },
        ],
      });

      const result = await runPreToolUseHooks("Read", {}, undefined, tempDir);

      expect(result.blocked).toBe(false);
      expect(result.errored).toBe(true);
      expect(result.results).toHaveLength(2);
      expect(result.results[1]?.stdout).toBe("continued");
    });
  });
});
