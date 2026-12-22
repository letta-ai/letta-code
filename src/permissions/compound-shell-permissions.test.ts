import { expect, test } from "bun:test";
import { checkPermission } from "./checker";
import { cliPermissions } from "./cli-permissions-instance";
import { isReadOnlyShellCommand } from "./read-only-shell";
import { sessionPermissions } from "./session";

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
