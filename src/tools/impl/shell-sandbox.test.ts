import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { getLocalBackendCrossAgentTreeRoot } from "@/backend/local/paths";
import {
  canonicalizeRoot,
  getDefaultAgentsTreeRoot,
} from "@/permissions/sandbox-policy";
import { runWithRuntimeContext } from "@/runtime-context";
import type { SandboxAvailability } from "@/sandbox/availability";
import { SANDBOX_ENV_VAR } from "@/sandbox/policy";
import { SANDBOX_EXEC_PATH } from "@/sandbox/seatbelt";
import { applyShellSandbox } from "@/tools/impl/shell-sandbox";

const SEATBELT: SandboxAvailability = { backend: "seatbelt", reason: "test" };
const NO_BACKEND: SandboxAvailability = { backend: null, reason: "test" };
const LAUNCHER = ["/bin/zsh", "-c", "echo hi"];
const REPO_CWD = process.cwd();

function defineValue(args: string[], prefix: string): string | undefined {
  return args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

function defineValues(args: string[], prefix: string): string[] {
  return args
    .filter((a) => a.startsWith(prefix))
    .map((a) => a.slice(prefix.length));
}

test("no-op when the flag is off", async () => {
  const result = await applyShellSandbox(LAUNCHER, REPO_CWD, {}, SEATBELT);
  expect(result.backend).toBeNull();
  expect(result.launcher).toBe(LAUNCHER);
});

test("runtime workspace sandbox is fail-closed and does not need the global flag", async () => {
  const base = mkdtempSync(join(tmpdir(), "shell-workspace-sandbox-"));
  const isolationRoot = join(base, "runs");
  const root = join(isolationRoot, "run-a");
  mkdirSync(root, { recursive: true });
  try {
    const result = await runWithRuntimeContext(
      { workspaceSandbox: { root, isolationRoot } },
      () => applyShellSandbox(LAUNCHER, root, {}, SEATBELT),
    );
    expect(result.backend).toBe("seatbelt");
    expect(result.env[SANDBOX_ENV_VAR]).toBe("seatbelt");
    expect(defineValue(result.launcher, "-DDENIED_0=")).toBe(
      canonicalizeRoot(isolationRoot),
    );
    expect(defineValue(result.launcher, "-DWRITABLE_0=")).toBe(
      canonicalizeRoot(root),
    );
    expect(result.launcher[2]).toContain("(deny file-write*");

    await expect(
      runWithRuntimeContext({ workspaceSandbox: { root, isolationRoot } }, () =>
        applyShellSandbox(LAUNCHER, root, {}, NO_BACKEND),
      ),
    ).rejects.toThrow("requires a kernel sandbox backend");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("no-op when already inside a sandbox (no nested sandbox-exec)", async () => {
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    {
      LETTA_FS_SANDBOX: "1",
      [SANDBOX_ENV_VAR]: "seatbelt",
      MEMORY_DIR: "/tmp/x/memory",
    },
    SEATBELT,
  );
  expect(result.backend).toBeNull();
  expect(result.launcher).toBe(LAUNCHER);
});

test("wraps unsandboxed subagent shell commands", async () => {
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    {
      LETTA_FS_SANDBOX: "1",
      LETTA_CODE_AGENT_ROLE: "subagent",
      MEMORY_DIR: "/tmp/x/memory",
    },
    SEATBELT,
  );
  expect(result.backend).toBe("seatbelt");
  expect(result.env[SANDBOX_ENV_VAR]).toBe("seatbelt");
});

test("no-op for already sandboxed subagent processes", async () => {
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    {
      LETTA_FS_SANDBOX: "1",
      LETTA_CODE_AGENT_ROLE: "subagent",
      [SANDBOX_ENV_VAR]: "bwrap",
      MEMORY_DIR: "/tmp/x/memory",
    },
    SEATBELT,
  );
  expect(result.backend).toBeNull();
});

test("no-op when no sandbox backend is available", async () => {
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    { LETTA_FS_SANDBOX: "1", MEMORY_DIR: "/tmp/x/memory" },
    NO_BACKEND,
  );
  expect(result.backend).toBeNull();
});

test("no-op when cwd is inside the agents tree (Seatbelt empty-env hazard)", async () => {
  const cwdInTree = join(homedir(), ".letta", "agents", "self", "memory");
  const result = await applyShellSandbox(
    LAUNCHER,
    cwdInTree,
    { LETTA_FS_SANDBOX: "1", MEMORY_DIR: cwdInTree },
    SEATBELT,
  );
  expect(result.backend).toBeNull();
});

test("wraps an agent shell launcher: denies agents tree, carves self, sets sentinel", async () => {
  const memDir = join(REPO_CWD, "nonexistent-mem", "memory");
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    { LETTA_FS_SANDBOX: "1", MEMORY_DIR: memDir },
    SEATBELT,
  );

  expect(result.backend).toBe("seatbelt");
  expect(result.launcher[0]).toBe(SANDBOX_EXEC_PATH);
  expect(result.launcher).toContain("--");
  expect(result.launcher.slice(-3)).toEqual(LAUNCHER);
  expect(result.env[SANDBOX_ENV_VAR]).toBe("seatbelt");

  expect(defineValue(result.launcher, "-DDENIED_0=")).toBe(
    getDefaultAgentsTreeRoot(),
  );
  expect(defineValue(result.launcher, "-DWRITABLE_0=")).toBe(
    canonicalizeRoot(memDir),
  );
});

test("api backend: also walls off the local memfs tree", async () => {
  const storageDir = join(REPO_CWD, "custom-local-backend");
  const memfsTree = getLocalBackendCrossAgentTreeRoot(storageDir);
  const apiMemDir = join(getDefaultAgentsTreeRoot(), "api-agent-xyz", "memory");
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    {
      LETTA_FS_SANDBOX: "1",
      LETTA_LOCAL_BACKEND_DIR: storageDir,
      MEMORY_DIR: apiMemDir,
    },
    SEATBELT,
  );

  expect(result.backend).toBe("seatbelt");
  expect(new Set(defineValues(result.launcher, "-DDENIED_"))).toEqual(
    new Set([
      `0=${getDefaultAgentsTreeRoot()}`,
      `1=${canonicalizeRoot(memfsTree)}`,
      `2=${canonicalizeRoot(getLocalBackendCrossAgentTreeRoot())}`,
    ]),
  );
});

test("local backend: walls off both local memfs and ~/.letta/agents", async () => {
  const storageDir = join(REPO_CWD, "custom-local-backend");
  const memfsTree = getLocalBackendCrossAgentTreeRoot(storageDir);
  const memDir = join(memfsTree, "local-agent-xyz", "memory");
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    {
      LETTA_FS_SANDBOX: "1",
      LETTA_LOCAL_BACKEND_EXPERIMENTAL: "1",
      LETTA_LOCAL_BACKEND_DIR: storageDir,
      MEMORY_DIR: memDir,
    },
    SEATBELT,
  );

  expect(result.backend).toBe("seatbelt");
  expect(new Set(defineValues(result.launcher, "-DDENIED_"))).toEqual(
    new Set([
      `0=${getDefaultAgentsTreeRoot()}`,
      `1=${canonicalizeRoot(memfsTree)}`,
      `2=${canonicalizeRoot(getLocalBackendCrossAgentTreeRoot())}`,
    ]),
  );
  const writables = result.launcher.filter((a) => a.startsWith("-DWRITABLE_"));
  expect(writables).toEqual([
    `-DWRITABLE_0=${canonicalizeRoot(join(memfsTree, "local-agent-xyz"))}`,
  ]);
});

test("carves the whole self agent dir for an in-tree memory root", async () => {
  const agentDir = join(getDefaultAgentsTreeRoot(), "test-cross-agent-xyz");
  const memDir = join(
    homedir(),
    ".letta",
    "agents",
    "test-cross-agent-xyz",
    "memory",
  );
  const result = await applyShellSandbox(
    LAUNCHER,
    REPO_CWD,
    { LETTA_FS_SANDBOX: "1", MEMORY_DIR: memDir },
    SEATBELT,
  );

  expect(result.backend).toBe("seatbelt");
  const writables = result.launcher.filter((a) => a.startsWith("-DWRITABLE_"));
  expect(writables).toEqual([`-DWRITABLE_0=${canonicalizeRoot(agentDir)}`]);
});
