import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildReflectionIntegrationMemoryScope } from "@/agent/memory-worktree";
import {
  type WrapSubagentLauncherInput,
  wrapSubagentLauncher,
} from "@/agent/subagents/sandbox";
import { getLocalBackendCrossAgentTreeRoot } from "@/backend/local/paths";
import {
  canonicalizeRoot,
  getDefaultAgentsTreeRoot,
} from "@/permissions/sandbox-policy";
import {
  detectSandboxBackend,
  isFsSandboxEnabled,
  isShellSandboxEnabled,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { SANDBOX_ENV_VAR } from "@/sandbox/policy";
import { SANDBOX_EXEC_PATH } from "@/sandbox/seatbelt";

const SEATBELT: SandboxAvailability = {
  backend: "seatbelt",
  reason: "test",
};

const LAUNCHER = {
  command: "bun",
  args: ["run", "src/index.ts", "--headless"],
};

test("sandboxed shell scratch files are writable while workspace writes stay denied", async () => {
  const availability = await detectSandboxBackend();
  if (!availability.backend) return;
  const workspace = mkdtempSync(join(tmpdir(), "memory-sandbox-test-"));
  try {
    const result = await wrapSubagentLauncher({
      ...baseInput(),
      availability,
      launcher: {
        command: process.execPath,
        args: [
          "-e",
          `const fs = require('node:fs');
           const path = require('node:path');
           const scratch = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'letta-background-'));
           try {
             fs.writeFileSync(path.join(scratch, 'output.log'), 'shell output');
             let denied = false;
             try { fs.writeFileSync(${JSON.stringify(join(workspace, "forbidden"))}, 'no'); }
             catch (error) { if (['EPERM', 'EACCES', 'EROFS'].includes(error.code)) denied = true; else throw error; }
             if (!denied) throw new Error('Workspace write was allowed');
           } finally { fs.rmSync(scratch, { recursive: true }); }`,
        ],
      },
    });
    if (!result) throw new Error("Expected sandbox launcher");
    expect(() =>
      execFileSync(result.command, result.args, {
        env: { ...process.env, ...result.sandboxEnv },
        cwd: workspace,
        stdio: "pipe",
      }),
    ).not.toThrow();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

function baseInput(): WrapSubagentLauncherInput {
  return {
    launcher: LAUNCHER,
    launchProfile: "memory-subagent",
    backendMode: "api",
    memoryRoots: ["/home/u/.letta/agents/parent/memory"],
    inheritedPrimaryRoot: "/home/u/.letta/agents/parent/memory",
    env: { LETTA_FS_SANDBOX: "1" } as NodeJS.ProcessEnv,
    availability: SEATBELT,
  };
}

function defineValues(args: string[], prefix: string): string[] {
  return args
    .filter((a) => a.startsWith(prefix))
    .map((a) => a.slice(prefix.length));
}

test("isFsSandboxEnabled is on by default and only an explicit off-switch disables it", () => {
  expect(isFsSandboxEnabled({})).toBe(true);
  expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "" })).toBe(true);
  expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "1" })).toBe(true);
  expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "true" })).toBe(true);
  expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "TRUE" })).toBe(true);
  expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "0" })).toBe(false);
  expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "false" })).toBe(false);
  expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "FALSE" })).toBe(false);
});

test("isShellSandboxEnabled is off by default and only an explicit on-switch enables it", () => {
  expect(isShellSandboxEnabled({})).toBe(false);
  expect(isShellSandboxEnabled({ LETTA_FS_SANDBOX: "" })).toBe(false);
  expect(isShellSandboxEnabled({ LETTA_FS_SANDBOX: "0" })).toBe(false);
  expect(isShellSandboxEnabled({ LETTA_FS_SANDBOX: "false" })).toBe(false);
  expect(isShellSandboxEnabled({ LETTA_FS_SANDBOX: "1" })).toBe(true);
  expect(isShellSandboxEnabled({ LETTA_FS_SANDBOX: "true" })).toBe(true);
  expect(isShellSandboxEnabled({ LETTA_FS_SANDBOX: "TRUE" })).toBe(true);
});

test("wraps an API subagent with the memory-subagent profile under the backend", async () => {
  const result = await wrapSubagentLauncher(baseInput());
  expect(result).not.toBeNull();
  expect(result?.command).toBe(SANDBOX_EXEC_PATH);
  const sep = result?.args.indexOf("--") ?? -1;
  expect(sep).toBeGreaterThan(0);
  expect(result?.args.slice(sep + 1)).toEqual([
    "bun",
    "run",
    "src/index.ts",
    "--headless",
  ]);
  expect(result?.sandboxEnv[SANDBOX_ENV_VAR]).toBe("seatbelt");
  expect(result?.backend).toBe("seatbelt");
  expect(defineValues(result?.args ?? [], "-DDENIED_")).toEqual([
    `0=${getDefaultAgentsTreeRoot()}`,
    `1=${canonicalizeRoot(getLocalBackendCrossAgentTreeRoot())}`,
  ]);
});

test("returns null when the flag is off", async () => {
  expect(
    await wrapSubagentLauncher({
      ...baseInput(),
      env: { LETTA_FS_SANDBOX: "0" },
    }),
  ).toBeNull();
});

test("returns null for non-memory-subagent launch profiles", async () => {
  expect(
    await wrapSubagentLauncher({ ...baseInput(), launchProfile: "default" }),
  ).toBeNull();
  expect(
    await wrapSubagentLauncher({ ...baseInput(), launchProfile: undefined }),
  ).toBeNull();
});

test("wraps a LOCAL subagent with the memory-subagent profile (deny-list against the memfs tree)", async () => {
  const storageDir = "/home/u/.letta/lc-local-backend";
  const memoryRoot = `${storageDir}/memfs/parent/memory`;
  const result = await wrapSubagentLauncher({
    ...baseInput(),
    backendMode: "local",
    memoryRoots: [memoryRoot],
    inheritedPrimaryRoot: memoryRoot,
    localBackendStorageDir: storageDir,
  });
  expect(result).not.toBeNull();
  expect(result?.command).toBe(SANDBOX_EXEC_PATH);
  expect(result?.sandboxEnv[SANDBOX_ENV_VAR]).toBe("seatbelt");
  expect(new Set(defineValues(result?.args ?? [], "-DDENIED_"))).toEqual(
    new Set([
      `0=${getDefaultAgentsTreeRoot()}`,
      `1=${canonicalizeRoot(getLocalBackendCrossAgentTreeRoot(storageDir))}`,
      `2=${canonicalizeRoot(getLocalBackendCrossAgentTreeRoot())}`,
    ]),
  );
});

test("returns null when no sandbox backend is available", async () => {
  expect(
    await wrapSubagentLauncher({
      ...baseInput(),
      availability: { backend: null, reason: "none" },
    }),
  ).toBeNull();
});

test("returns null when there are no memory roots to scope to", async () => {
  expect(
    await wrapSubagentLauncher({
      ...baseInput(),
      memoryRoots: [],
      inheritedPrimaryRoot: null,
    }),
  ).toBeNull();
});

test("memoryScope confines a reflection subagent to an exact worktree plus git metadata", async () => {
  const result = await wrapSubagentLauncher({
    ...baseInput(),
    memoryScope: {
      primaryRoot: "/home/u/.letta/agents/parent/memory-worktrees/reflection-1",
      writableRoots: [
        "/home/u/.letta/agents/parent/memory-worktrees/reflection-1",
        "/home/u/.letta/agents/parent/memory/.git",
      ],
      readonlyRoots: ["/home/u/.letta/agents/parent"],
    },
  });

  expect(result).not.toBeNull();
  expect(defineValues(result?.args ?? [], "-DWRITABLE_")).toEqual([
    `0=${canonicalizeRoot("/home/u/.letta/agents/parent/memory-worktrees/reflection-1")}`,
    `1=${canonicalizeRoot("/home/u/.letta/agents/parent/memory/.git")}`,
  ]);
  expect(
    defineValues(result?.args ?? [], "-DREADONLY_").map((value) =>
      value.replace(/^\d+=/, ""),
    ),
  ).toContain(canonicalizeRoot("/home/u/.letta/agents/parent"));
});

test("buildReflectionIntegrationMemoryScope confines explicit integration to the worktree and git metadata without writing live memory", async () => {
  const agentsRoot = getDefaultAgentsTreeRoot();
  const parentAgentDir = join(agentsRoot, "parent");
  const parentMemoryDir = join(parentAgentDir, "memory");
  const worktreeBaseDir = join(parentAgentDir, "memory-worktrees");
  const worktreeDir = join(worktreeBaseDir, "reflection-1");
  const gitCommonDir = join(parentMemoryDir, ".git");
  const scope = buildReflectionIntegrationMemoryScope({
    id: "1",
    parentMemoryDir,
    worktreeBaseDir,
    worktreeDir,
    branchName: "letta/reflection/1",
    baseHead: "abc123",
    gitCommonDir,
  });

  const result = await wrapSubagentLauncher({
    ...baseInput(),
    memoryScope: scope,
  });

  expect(result).not.toBeNull();
  const writable = defineValues(result?.args ?? [], "-DWRITABLE_");
  expect(writable).toEqual([
    `0=${canonicalizeRoot(worktreeDir)}`,
    `1=${canonicalizeRoot(gitCommonDir)}`,
  ]);
  expect(
    writable.some((entry) =>
      entry.endsWith(`=${canonicalizeRoot(parentMemoryDir)}`),
    ),
  ).toBe(false);
  expect(
    defineValues(result?.args ?? [], "-DREADONLY_").map((value) =>
      value.replace(/^\d+=/, ""),
    ),
  ).toContain(canonicalizeRoot(parentAgentDir));
});

test("memoryScope grants a shared-repository repair worker write access to the worktree and shared repo git dir", async () => {
  const agentsRoot = getDefaultAgentsTreeRoot();
  const parentAgentDir = join(agentsRoot, "parent");
  const worktreeDir = join(parentAgentDir, "memory-worktrees", "sync-shared-1");
  const sharedLiveDir = join(parentAgentDir, "shared-notes");
  const sharedGitDir = join(sharedLiveDir, ".git");
  const result = await wrapSubagentLauncher({
    ...baseInput(),
    memoryScope: {
      primaryRoot: worktreeDir,
      writableRoots: [worktreeDir, sharedGitDir],
      readonlyRoots: [parentAgentDir],
    },
  });

  expect(result).not.toBeNull();
  const writable = defineValues(result?.args ?? [], "-DWRITABLE_");
  expect(writable).toEqual([
    `0=${canonicalizeRoot(worktreeDir)}`,
    `1=${canonicalizeRoot(sharedGitDir)}`,
  ]);
  expect(
    writable.some((entry) =>
      entry.endsWith(`=${canonicalizeRoot(sharedLiveDir)}`),
    ),
  ).toBe(false);
  const profile = result?.args[1] ?? "";
  expect(profile.indexOf('"WRITABLE_1"')).toBeGreaterThan(
    profile.indexOf('"READONLY_1"'),
  );
  expect(profile.indexOf('"WRITABLE_0"')).toBeGreaterThan(
    profile.indexOf('"READONLY_0"'),
  );
});

test("an inherited scratchpad outside ~/.letta stays writable", async () => {
  const parent = mkdtempSync(join(tmpdir(), "memory-sandbox-scratch-"));
  const scratchpad = join(parent, "scratch");
  try {
    const result = await wrapSubagentLauncher({
      ...baseInput(),
      scratchpadDir: scratchpad,
    });
    expect(result).not.toBeNull();
    expect(existsSync(scratchpad)).toBe(true);
    expect(
      defineValues(result?.args ?? [], "-DBASEWRITABLE_").map((value) =>
        value.replace(/^\d+=/, ""),
      ),
    ).toContain(canonicalizeRoot(scratchpad));
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
