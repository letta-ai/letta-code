import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildClaudePolicyHookCommand } from "@/tools/impl/external-command-policy";
import {
  COMMAND_POLICY_HOOK_SUBCOMMAND,
  evaluateCommandPolicyHook,
} from "./command-policy-hook";
import {
  getCommandPolicyPath,
  updateCommandPolicy,
} from "./org-command-policy";

let originalConfigDir: string | undefined;
let dir: string;

beforeEach(async () => {
  originalConfigDir = process.env.LETTA_CONFIG_DIR;
  dir = await realpath(await mkdtemp(join(tmpdir(), "command-policy-hook-")));
  process.env.LETTA_CONFIG_DIR = dir;
  await updateCommandPolicy([
    { command: "gcloud", description: "restricted" },
    { command: "git push", description: null },
  ]);
});

afterEach(async () => {
  if (originalConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
  else process.env.LETTA_CONFIG_DIR = originalConfigDir;
  await rm(dir, { recursive: true, force: true });
});

test("denies blocked commands across paths, wrappers, and nested shells and allows non-blocked commands", () => {
  for (const command of [
    "/opt/homebrew/bin/gcloud auth list",
    "sh -c '/opt/homebrew/bin/git -C repo push origin'",
    'env -S "FOO=1 git push origin"',
    "timeout 10 git -C repo push",
  ]) {
    const decision = evaluateCommandPolicyHook(
      JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    );
    expect(decision?.hookSpecificOutput.hookEventName, command).toBe(
      "PreToolUse",
    );
    expect(decision?.hookSpecificOutput.permissionDecision, command).toBe(
      "deny",
    );
    expect(
      decision?.hookSpecificOutput.permissionDecisionReason,
      command,
    ).toContain("Blocked by organization command policy");
  }

  expect(
    evaluateCommandPolicyHook(
      JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
    ),
  ).toBeNull();
});

test("fails closed on invalid policy file or malformed stdin JSON", async () => {
  const malformed = evaluateCommandPolicyHook("{not-json");
  expect(malformed?.hookSpecificOutput.permissionDecision).toBe("deny");

  const corruptDir = await realpath(
    await mkdtemp(join(tmpdir(), "command-policy-corrupt-")),
  );
  try {
    const policyPath = getCommandPolicyPath(corruptDir);
    await mkdir(dirname(policyPath), { recursive: true });
    await writeFile(policyPath, "{invalid");
    process.env.LETTA_CONFIG_DIR = corruptDir;
    const decision = evaluateCommandPolicyHook(
      JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "git status" },
      }),
    );
    expect(decision?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(decision?.hookSpecificOutput.permissionDecisionReason).toContain(
      "Blocked by organization command policy",
    );
  } finally {
    await rm(corruptDir, { recursive: true, force: true });
  }
});

test("resolves hook command without relying on letta on PATH across Node CLI and compiled Bun binary", () => {
  const nodeCommand = buildClaudePolicyHookCommand({
    env: {},
    argv: ["/usr/local/bin/node", "/opt/letta/dist/letta.js"],
    execPath: "/usr/local/bin/node",
    platform: "linux",
  });
  expect(nodeCommand).toBe(
    `'/usr/local/bin/node' '/opt/letta/dist/letta.js' '${COMMAND_POLICY_HOOK_SUBCOMMAND}'`,
  );

  const npmSymlink = buildClaudePolicyHookCommand({
    env: {},
    argv: ["/usr/local/bin/node", "/opt/custom/bin/letta"],
    execPath: "/usr/local/bin/node",
    platform: "linux",
  });
  expect(npmSymlink).toBe(
    `'/usr/local/bin/node' '/opt/custom/bin/letta' '${COMMAND_POLICY_HOOK_SUBCOMMAND}'`,
  );

  const bunCompiled = buildClaudePolicyHookCommand({
    env: {},
    argv: ["bun", "/$bunfs/root/letta"],
    execPath: "/opt/letta/bin/letta-bin",
    platform: "linux",
  });
  expect(bunCompiled).toBe(
    `'/opt/letta/bin/letta-bin' '${COMMAND_POLICY_HOOK_SUBCOMMAND}'`,
  );
});
