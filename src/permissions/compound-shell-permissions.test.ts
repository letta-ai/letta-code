import { expect, test } from "bun:test";
import { checkPermission } from "./checker";
import { cliPermissions } from "./cli-permissions-instance";
import { isReadOnlyShellCommand } from "./read-only-shell";
import { sessionPermissions } from "./session";
import { extractShellDenyCandidates } from "./shell-command-normalization";

test.each([
  ["pwd & pwd", true],
  ["pwd |& pwd", true],
  ["pwd 2>&1", true],
  ["pwd 1>&2", true],
  ["pwd >&2", true],
  ["pwd <&3", true],
  ["pwd &>/dev/null", true],
  ["pwd &>>/dev/null", true],
  ["pwd &>out.txt", false],
  ["pwd >&out.txt", false],
  ["echo '& policy-fixture'", true],
  ["echo \\& policy-fixture", true],
  ["echo fixture & policy-fixture", false],
] as const)("read-only analysis of %s", (command, expected) => {
  expect(isReadOnlyShellCommand(command)).toBe(expected);
});

for (const engine of ["0", "1"]) {
  for (const mode of ["standard", "acceptEdits", "unrestricted"] as const) {
    for (const source of ["settings", "CLI"]) {
      test(`compound shell rules through ${source}, engine ${engine}, ${mode}`, () => {
        const originalEngine = process.env.LETTA_PERMISSIONS_V2;
        const originalDisallowed = cliPermissions.getDisallowedTools();
        const rule = "Bash(policy-fixture)";
        process.env.LETTA_PERMISSIONS_V2 = engine;
        cliPermissions.setDisallowedTools(source === "CLI" ? rule : "");
        try {
          const check = (command: string, tool = "Bash") =>
            checkPermission(
              tool,
              { command },
              source === "settings" ? { deny: [rule] } : {},
              process.cwd(),
              { mode },
            );
          for (const separator of [";", "&&", "||", "|", "|&", "&", "\n"]) {
            expect(
              check(`echo fixture ${separator} policy-fixture`).decision,
            ).toBe("deny");
          }
          for (const command of [
            '"policy-fixture"',
            "policy-\\fixture",
            "/usr/bin/policy-fixture",
            "sudo -u user env -- command exec nohup nice -n 2 timeout 3 policy-fixture",
            "env -S 'policy-fixture'",
            "eval 'policy-fixture'",
            "pwsh -c 'policy-fixture'",
            "cmd /c policy-fixture",
            "echo fixture > sample.txt; policy-fixture",
            "echo fixture \\ #literal; policy-fixture",
            "echo fixture; policy-fixture>sample.txt",
            "echo fixture; >sample.txt policy-fixture",
            'echo "$(echo fixture; policy-fixture)"',
            "echo `echo fixture; policy-fixture`",
            "echo <(echo fixture; policy-fixture) >(echo fixture)",
            "echo >(echo fixture; policy-fixture)",
            'echo "$(echo "$(policy-fixture)")"',
            "echo fixture; bash -c 'echo fixture; policy-fixture'",
            "echo fixture; X=1 policy-fixture",
            "echo fixture; env X=1 policy-fixture",
            "if echo fixture; then policy-fixture; fi",
            "cat <<EOF\n$(policy-fixture)\nEOF",
            "cat <<EOF\nfixture\nEOF\npolicy-fixture",
          ]) {
            expect(check(command).decision).toBe("deny");
          }
          expect(
            check("echo fixture; policy-fixture", "exec_command").decision,
          ).toBe("deny");
          expect(
            check('echo "<(policy-fixture) >(policy-fixture)"').decision,
          ).not.toBe("deny");
          expect(check("cat <<EOF\npolicy-fixture\nEOF").decision).not.toBe(
            "deny",
          );
          expect(
            check("cat <<'EOF'\n$(policy-fixture)\nEOF").decision,
          ).not.toBe("deny");
        } finally {
          cliPermissions.setDisallowedTools(originalDisallowed.join(","));
          if (originalEngine === undefined) {
            delete process.env.LETTA_PERMISSIONS_V2;
          } else {
            process.env.LETTA_PERMISSIONS_V2 = originalEngine;
          }
        }
      });
    }
  }
}

test("a prefix grant covers only independently approved shell segments", () => {
  const check = (command: string) =>
    checkPermission(
      "Bash",
      { command },
      { allow: ["Bash(build:*)"] },
      process.cwd(),
      { mode: "standard" },
    ).decision;
  for (const command of [
    "build; publish",
    "build | publish",
    "build && publish",
    "build $(publish)",
    'build "`publish`"',
    "build > output",
    "bash -lc 'build; publish'",
    "X=1 bash -lc 'build; publish'",
    "env X=1 bash -lc 'build $(publish)'",
    "bash -lc 'build' && publish",
    "cd src && build && publish",
  ]) {
    expect(check(command)).toBe("ask");
  }
  expect(check("build 'a;b' 2>/dev/null")).toBe("allow");
  expect(check("cd src && build")).toBe("allow");
  expect(check("build one && build two")).toBe("allow");
  const original = cliPermissions.getAllowedTools();
  try {
    cliPermissions.setAllowedTools("Bash(prepare:*)");
    sessionPermissions.addRule("Bash(publish:*)", "allow");
    expect(check("prepare && publish && unknown")).toBe("ask");
    expect(check("publish && unknown")).toBe("ask");
    expect(check("prepare && build && publish")).toBe("allow");
  } finally {
    cliPermissions.setAllowedTools(original.join(","));
    sessionPermissions.clear();
  }
});

test("whole-shell grants cover commands that cannot use a prefix grant", () => {
  const check = (command: string, allow: string[]) =>
    checkPermission("Bash", { command }, { allow }, process.cwd(), {
      mode: "standard",
    }).decision;
  const commands = [
    "echo hi > out.txt",
    "echo $(date)",
    "cat <<EOF\nhi\nEOF",
    "",
  ];
  const original = cliPermissions.getAllowedTools();
  try {
    for (const rule of ["Bash", "*", "Bash()", "Bash(:*)"]) {
      for (const command of commands)
        expect(check(command, [rule])).toBe("allow");
    }
    for (const command of ["git status > out.txt", "git status $(id)"]) {
      expect(check(command, ["Bash(git status:*)"])).toBe("ask");
    }
    for (const tool of ["Bash", "exec_command"]) {
      cliPermissions.setAllowedTools(tool);
      for (const command of commands) expect(check(command, [])).toBe("allow");
    }
  } finally {
    cliPermissions.setAllowedTools(original.join(","));
  }
});

test("shell ask rules override saved grants but honor CLI and session approvals", () => {
  const check = () =>
    checkPermission(
      "Bash",
      { command: "git push origin main" },
      { allow: ["Bash(git:*)"], ask: ["Bash(git push:*)"] },
      process.cwd(),
      { mode: "standard" },
    );
  const original = cliPermissions.getAllowedTools();
  try {
    expect(check()).toMatchObject({
      decision: "ask",
      matchedRule: "Bash(git push:*)",
    });
    cliPermissions.setAllowedTools("Bash");
    expect(check().decision).toBe("allow");
    cliPermissions.setAllowedTools("");
    sessionPermissions.addRule("Bash(git push:*)", "allow");
    expect(check().decision).toBe("allow");
  } finally {
    cliPermissions.setAllowedTools(original.join(","));
    sessionPermissions.clear();
  }
});

test("whole-shell grants respect the engine's shell aliases", () => {
  const original = process.env.LETTA_PERMISSIONS_V2;
  const check = (tool: string, rule: string) =>
    checkPermission(
      tool,
      { command: "echo hi > out.txt" },
      { allow: [rule] },
      process.cwd(),
      { mode: "standard" },
    ).decision;
  try {
    process.env.LETTA_PERMISSIONS_V2 = "1";
    for (const rule of [
      "exec_command",
      "Shell",
      "run_shell_command(:*)",
      "Shell( :* )",
    ]) {
      expect(check("Bash", rule)).toBe("allow");
    }
    expect(check("Bash", "Shell(echo:*)")).toBe("ask");
    process.env.LETTA_PERMISSIONS_V2 = "0";
    expect(check("Bash", "Shell")).toBe("ask");
    expect(check("Shell", "Shell")).toBe("allow");
  } finally {
    if (original === undefined) delete process.env.LETTA_PERMISSIONS_V2;
    else process.env.LETTA_PERMISSIONS_V2 = original;
  }
});

test("normalized command words and Git flags apply only to guards", () => {
  for (const command of [
    "sudo /usr/bin/git -c key=value --no-pager -C repo 'push' origin",
    "git --git-dir repo push origin",
    "env -S 'sudo git push origin'",
  ]) {
    const rule = "Bash(git push:*)";
    const check = (rules: Parameters<typeof checkPermission>[2]) =>
      checkPermission("Bash", { command }, rules, process.cwd(), {
        mode: "standard",
      }).decision;
    expect(check({ deny: [rule] })).toBe("deny");
    expect(check({ allow: [rule] })).toBe("ask");
  }
});

test("guards recognize a POSIX escape at the start of an argument", () => {
  expect(extractShellDenyCandidates("git \\push")).toContain("git push");
  const command = "policy-fixture \\-rf";
  const rule = "Bash(policy-fixture -rf:*)";
  const check = (rules: Parameters<typeof checkPermission>[2]) =>
    checkPermission("Bash", { command }, rules, process.cwd(), {
      mode: "standard",
    }).decision;
  expect(check({ deny: [rule] })).toBe("deny");
  expect(check({ allow: [rule] })).toBe("ask");
});
