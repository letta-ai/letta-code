import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeApprovalContext } from "./analyzer";
import { checkPermission } from "./checker";
import { cliPermissions } from "./cli-permissions-instance";
import { updateCommandPolicy } from "./org-command-policy";
import type { PermissionRules } from "./types";

const originalEngine = process.env.LETTA_PERMISSIONS_V2;
const originalConfigDir = process.env.LETTA_CONFIG_DIR;
let configDir: string;

beforeAll(async () => {
  configDir = await realpath(await mkdtemp(join(tmpdir(), "exec-shell-")));
  process.env.LETTA_CONFIG_DIR = configDir;
});

afterEach(async () => {
  cliPermissions.setDisallowedTools("");
  await updateCommandPolicy([]);
});

afterAll(async () => {
  if (originalEngine === undefined) delete process.env.LETTA_PERMISSIONS_V2;
  else process.env.LETTA_PERMISSIONS_V2 = originalEngine;
  if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = originalConfigDir;
  await rm(configDir, { recursive: true, force: true });
});

function decide(
  tool: string,
  args: Record<string, unknown>,
  rules: PermissionRules,
  mode: "standard" | "unrestricted",
) {
  return checkPermission(tool, args, rules, process.cwd(), { mode }).decision;
}

for (const engine of ["0", "1"]) {
  for (const mode of ["standard", "unrestricted"] as const) {
    test(`exec_command shell is checked against deny rules, engine ${engine}, ${mode}`, () => {
      process.env.LETTA_PERMISSIONS_V2 = engine;
      const python = { deny: ["Bash(python3:*)"] };
      const attack = `"echo" f"{open('attack.txt','w').write('x')}"`;
      for (const shell of ["python3", "/usr/bin/python3", " python3 "]) {
        expect(
          decide("exec_command", { cmd: attack, shell }, python, mode),
        ).toBe("deny");
      }
      expect(
        decide(
          "exec_command",
          { cmd: "printf x", shell: "bash" },
          { deny: ["Bash(printf:*)"] },
          mode,
        ),
      ).toBe("deny");
      expect(
        decide(
          "exec_command",
          { cmd: "echo x", shell: "/bin/bash" },
          { deny: ["Bash(bash:*)"] },
          mode,
        ),
      ).toBe("deny");
      expect(
        decide("exec_command", { cmd: "echo x", shell: "bash" }, python, mode),
      ).toBe("allow");
      cliPermissions.setDisallowedTools("Bash(python3:*)");
      expect(
        decide("exec_command", { cmd: attack, shell: "python3" }, {}, mode),
      ).toBe("deny");
    });

    test(`write_stdin input is checked against shell deny rules, engine ${engine}, ${mode}`, async () => {
      process.env.LETTA_PERMISSIONS_V2 = engine;
      const rules = { deny: ["Bash(printf:*)"] };
      const stdin = (chars: string, r: PermissionRules = rules) =>
        decide("write_stdin", { session_id: "1", chars }, r, mode);
      expect(stdin("!printf CANARY > attack.txt\n")).toBe("deny");
      expect(stdin(":!printf CANARY\n")).toBe("deny");
      expect(stdin("q\nprintf CANARY\n")).toBe("deny");
      expect(stdin("!pri")).toBe("alwaysAsk");
      expect(stdin("ntf CANARY\n")).toBe("alwaysAsk");
      expect(stdin("")).toBe("allow");
      expect(stdin("\u0003")).toBe("allow");
      expect(stdin("rm -rf /\n", {})).toBe("deny");
      expect(stdin("y\n", {})).toBe(mode === "standard" ? "ask" : "allow");
      expect(stdin("", {})).toBe("allow");
      await updateCommandPolicy([{ command: "printf", description: null }]);
      expect(stdin("!printf CANARY\n", {})).toBe("deny");
      expect(stdin("y\n", {})).toBe("alwaysAsk");
    });
  }

  test(`exec_command auto-allow skips tty sessions and interpreter shells, engine ${engine}`, () => {
    process.env.LETTA_PERMISSIONS_V2 = engine;
    const run = (args: Record<string, unknown>) =>
      decide("exec_command", args, {}, "standard");
    expect(run({ cmd: "less a.txt" })).toBe("allow");
    expect(run({ cmd: "less a.txt", tty: true })).toBe("ask");
    expect(run({ cmd: "echo x", shell: "bash" })).toBe("allow");
    expect(run({ cmd: "echo x", shell: "python3" })).toBe("ask");
    for (const cmd of [
      "less -o log.txt a.txt",
      "less -Olog.txt a.txt",
      "less --log-file=log.txt a.txt",
      "less '+!touch x' a.txt",
    ]) {
      expect(run({ cmd })).toBe("ask");
    }
  });
}

test("approval context names the interpreter and interactive input", () => {
  expect(
    analyzeApprovalContext(
      "exec_command",
      { cmd: "print(1)", shell: "python3" },
      process.cwd(),
    ).recommendedRule,
  ).toStartWith("Bash(python3");
  expect(
    analyzeApprovalContext(
      "write_stdin",
      { session_id: "1", chars: "y\n" },
      process.cwd(),
    ).recommendedRule,
  ).toBe("Bash(write_stdin)");
});
