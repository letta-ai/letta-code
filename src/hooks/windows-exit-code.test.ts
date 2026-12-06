import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeCommandHook } from "@/hooks/executor";
import { HookExitCode, type PreToolUseHookInput } from "@/hooks/types";

function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function runtimeCommand(...args: string[]): string {
  return `& ${quotePowerShellLiteral(process.execPath)} ${args.map(quotePowerShellLiteral).join(" ")}`;
}

describe.skipIf(process.platform !== "win32")(
  "Windows command hook exit codes",
  () => {
    let tempDir: string;
    let hookScript: string;

    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), "hook-exit-code-"));
      hookScript = join(tempDir, "exit-hook.mjs");
      writeFileSync(
        hookScript,
        `const code = Number(process.argv[2]);
process.stderr.write("native exit " + code);
process.exit(code);
`,
      );
    });

    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true });
    });

    test("preserves native allow, error, and block statuses", async () => {
      const input: PreToolUseHookInput = {
        event_type: "PreToolUse",
        working_directory: tempDir,
        tool_name: "Agent",
        tool_input: {},
      };

      for (const [nativeCode, expected] of [
        [0, HookExitCode.ALLOW],
        [1, HookExitCode.ERROR],
        [2, HookExitCode.BLOCK],
      ] as const) {
        const result = await executeCommandHook(
          {
            type: "command",
            command: runtimeCommand(hookScript, String(nativeCode)),
            quiet: true,
          },
          input,
          tempDir,
        );

        expect(result.exitCode).toBe(expected);
        expect(result.stderr).toBe(`native exit ${nativeCode}`);
      }
    });

    test("does not reuse a native exit after a language failure", async () => {
      const input: PreToolUseHookInput = {
        event_type: "PreToolUse",
        working_directory: tempDir,
        tool_name: "Agent",
        tool_input: {},
      };

      const result = await executeCommandHook(
        {
          type: "command",
          command: `${runtimeCommand(hookScript, "2")}; $null.NoSuchMethod()`,
          quiet: true,
        },
        input,
        tempDir,
      );

      expect(result.exitCode).toBe(HookExitCode.ERROR);
      expect(result.exitCode).not.toBe(HookExitCode.BLOCK);
    });

    test("preserves a native block when native errors are enabled", async () => {
      const input: PreToolUseHookInput = {
        event_type: "PreToolUse",
        working_directory: tempDir,
        tool_name: "Agent",
        tool_input: {},
      };

      const result = await executeCommandHook(
        {
          type: "command",
          command: `$PSNativeCommandUseErrorActionPreference = $true; ${runtimeCommand(hookScript, "2")}`,
          quiet: true,
        },
        input,
        tempDir,
      );

      expect(result.exitCode).toBe(HookExitCode.BLOCK);
    });
  },
);
