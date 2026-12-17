import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildReflectionIntegrationMemoryScope } from "@/agent/memory-worktree";
import {
  clearSubagentConfigCache,
  discoverSubagents,
  getAllSubagentConfigs,
  resolveSubagentConfigForMemoryFormat,
} from "@/agent/subagents";
import {
  cleanupSubagentScratchDirs,
  type WrapSubagentLauncherInput,
  wrapSubagentLauncher,
} from "@/agent/subagents/sandbox";
import { getLocalBackendCrossAgentTreeRoot } from "@/backend/local/paths";
import {
  getLettaHomeRoot,
  getSandboxScratchBaseDir,
  getTranscriptTreeRoots,
} from "@/permissions/memory-perimeter";
import {
  resetSandboxUnavailableWarnings,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { SANDBOX_EXEC_PATH } from "@/sandbox/seatbelt";
import {
  canonicalizeRoot,
  SANDBOX_ENV_VAR,
  SANDBOX_READONLY_CONFIG_ENV,
  SANDBOX_READONLY_MEMORY_ENV,
  SANDBOX_SCRATCH_DIR_ENV,
} from "@/sandbox/spec";
import {
  createSandboxBoundaryFixture,
  createTempDirTracker,
  getSeatbeltDefineValues,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";

const SEATBELT: SandboxAvailability = {
  backend: "seatbelt",
  reason: "test",
};

const LAUNCHER = {
  command: "bun",
  args: ["run", "src/index.ts", "--headless"],
};

const { makeTempDir: createTempDir, cleanup: cleanupTempDirs } =
  createTempDirTracker("subagent-sandbox-");

afterEach(() => {
  clearSubagentConfigCache();
  resetSandboxUnavailableWarnings();
  cleanupTempDirs();
});

function baseInput(
  overrides: Partial<WrapSubagentLauncherInput> = {},
): WrapSubagentLauncherInput & {
  env: NodeJS.ProcessEnv & { LETTA_CONFIG_DIR: string };
} {
  const configDir = createTempDir("subagent-sandbox-config-");
  const parentMemory = join(configDir, "agents", "parent", "memory");
  return {
    launcher: LAUNCHER,
    sandbox: "memory-write",
    launchProfile: "memory-subagent",
    backendMode: "api",
    memoryRoots: [parentMemory],
    inheritedPrimaryRoot: parentMemory,
    parentAgentId: "parent",
    env: {
      HOME: join(configDir, "home"),
      LETTA_CONFIG_DIR: configDir,
      LETTA_FS_SANDBOX: "1",
    },
    availability: SEATBELT,
    ...overrides,
  } as WrapSubagentLauncherInput & {
    env: NodeJS.ProcessEnv & { LETTA_CONFIG_DIR: string };
  };
}

test("builtin subagents declare expected sandbox profiles and preserve them across memfs-v2 resolution and overlays", async () => {
  const workDir = createTempDir("subagent-config-work-");
  const configDir = createTempDir("subagent-config-global-");
  const prevConfigDir = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = configDir;
  try {
    clearSubagentConfigCache();
    const configs = await getAllSubagentConfigs(workDir);

    expect(configs.init?.sandbox).toBe("memory-write");
    expect(configs.init?.launchProfile).toBe("memory-subagent");
    expect(configs.reflection?.sandbox).toBe("memory-write");
    expect(configs.reflection?.launchProfile).toBe("memory-subagent");
    expect(configs.memory?.sandbox).toBe("memory-write");
    expect(configs.memory?.launchProfile).toBe("memory-subagent");
    expect(configs.recall?.sandbox).toBe("read-only");
    expect(configs.recall?.fork).toBe(true);
    expect(configs.recall?.launchProfile).toBe("default");
    expect(configs["general-purpose"]?.sandbox).toBe("none");
    expect(configs.fork?.sandbox).toBe("none");

    const initConfig = configs.init;
    const reflectionConfig = configs.reflection;
    if (!initConfig || !reflectionConfig) {
      throw new Error("Expected builtin init and reflection configs");
    }
    const initV2 = resolveSubagentConfigForMemoryFormat(
      initConfig,
      "memfs-v2",
      false,
    );
    const reflectionV2 = resolveSubagentConfigForMemoryFormat(
      reflectionConfig,
      "memfs-v2",
      false,
    );
    expect(initV2.sandbox).toBe("memory-write");
    expect(reflectionV2.sandbox).toBe("memory-write");

    const projectAgentsDir = join(workDir, ".letta", "agents");
    mkdirSync(projectAgentsDir, { recursive: true });
    writeFileSync(
      join(projectAgentsDir, "recall.md"),
      "---\nname: recall\nsandbox: none\n---\n",
    );
    writeFileSync(
      join(projectAgentsDir, "reflection.md"),
      "---\nname: reflection\nmodel: sonnet\nsandbox: none\n---\n",
    );
    writeFileSync(
      join(projectAgentsDir, "general-purpose.md"),
      "---\nname: general-purpose\nsandbox: read-only\n---\n",
    );
    writeFileSync(
      join(projectAgentsDir, "custom-writer.md"),
      "---\nname: custom-writer\ndescription: Custom memory worker\nlaunchProfile: memory-subagent\n---\nBody\n",
    );
    writeFileSync(
      join(projectAgentsDir, "custom-cross.md"),
      "---\nname: custom-cross\ndescription: Cross-agent worker\nsandbox: cross-agent\n---\nBody\n",
    );

    const { subagents } = await discoverSubagents(workDir);
    const byName = Object.fromEntries(subagents.map((s) => [s.name, s]));
    expect(byName.recall?.sandbox).toBe("read-only");
    expect(byName.reflection?.sandbox).toBe("memory-write");
    expect(byName.reflection?.recommendedModel).toBe("sonnet");
    expect(byName["general-purpose"]?.sandbox).toBe("read-only");
    expect(byName["custom-writer"]?.sandbox).toBe("memory-write");
    expect(byName["custom-cross"]?.sandbox).toBe("cross-agent");
  } finally {
    if (prevConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = prevConfigDir;
  }
});

test("wraps memory-write with read-only ~/.letta, carved parent transcript root, and per-run scratch env", async () => {
  const input = baseInput({ subagentId: "run-123" });
  const env = input.env;
  const result = await wrapSubagentLauncher(input);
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

  const expectedScratch = canonicalizeRoot(
    join(getSandboxScratchBaseDir({ env }), "run-123"),
  );
  expect(result?.backend).toBe("seatbelt");
  expect(result?.scratchDir).toBe(expectedScratch);
  expect(result?.sandboxEnv).toEqual({
    [SANDBOX_ENV_VAR]: "seatbelt",
    [SANDBOX_SCRATCH_DIR_ENV]: expectedScratch,
    TMPDIR: expectedScratch,
    TMP: expectedScratch,
    TEMP: expectedScratch,
    LETTA_SCRATCHPAD: expectedScratch,
    [SANDBOX_READONLY_CONFIG_ENV]: "1",
  });

  const baseWritable = getSeatbeltDefineValues(
    result?.args ?? [],
    "-DBASEWRITABLE_",
  );
  expect(baseWritable).toContain(expectedScratch);
  expect(baseWritable).not.toContain(getLettaHomeRoot(undefined, env));

  const denied = getSeatbeltDefineValues(result?.args ?? [], "-DDENIED_");
  expect(denied).toContain(
    canonicalizeRoot(join(env.LETTA_CONFIG_DIR, "agents")),
  );
  for (const transcriptTree of getTranscriptTreeRoots({ env })) {
    expect(denied).toContain(transcriptTree);
  }

  const readonly = getSeatbeltDefineValues(result?.args ?? [], "-DREADONLY_");
  expect(readonly).toContain(
    canonicalizeRoot(join(env.LETTA_CONFIG_DIR, "transcripts", "parent")),
  );
});

test("wraps standalone read-only subagent without writable roots and allows empty memoryRoots", async () => {
  const input = baseInput({
    sandbox: "read-only",
    launchProfile: "default",
    memoryRoots: [],
    inheritedPrimaryRoot: null,
    subagentId: "recall-1",
  });
  const env = input.env;
  const result = await wrapSubagentLauncher(input);
  expect(result).not.toBeNull();
  expect(getSeatbeltDefineValues(result?.args ?? [], "-DWRITABLE_")).toEqual(
    [],
  );
  expect(getSeatbeltDefineValues(result?.args ?? [], "-DREADONLY_")).toContain(
    canonicalizeRoot(join(env.LETTA_CONFIG_DIR, "transcripts", "parent")),
  );
  expect(result?.sandboxEnv[SANDBOX_READONLY_CONFIG_ENV]).toBe("1");
  expect(result?.sandboxEnv[SANDBOX_READONLY_MEMORY_ENV]).toBe("1");
  expect(result?.sandboxEnv[SANDBOX_SCRATCH_DIR_ENV]).toBe(result?.scratchDir);
});

test("wraps cross-agent subagent with defaultWrite allow and omits LETTA_SANDBOX_READONLY_CONFIG", async () => {
  const input = baseInput({
    sandbox: "cross-agent",
    launchProfile: "default",
    subagentId: "cross-1",
  });
  const result = await wrapSubagentLauncher(input);
  expect(result).not.toBeNull();
  expect(result?.sandboxEnv[SANDBOX_READONLY_CONFIG_ENV]).toBeUndefined();
  expect(result?.sandboxEnv[SANDBOX_ENV_VAR]).toBe("seatbelt");
  const profile = result?.args[1] ?? "";
  expect(profile).not.toContain('(deny file-write* (subpath "/"))');
  expect(getSeatbeltDefineValues(result?.args ?? [], "-DWRITABLE_")).toContain(
    canonicalizeRoot(join(input.env.LETTA_CONFIG_DIR, "agents", "parent")),
  );
});

test("disables wrapping on LETTA_FS_SANDBOX=0, skips double-wrapping when LETTA_SANDBOX is set, and fails closed on strict", async () => {
  const off = baseInput();
  off.env.LETTA_FS_SANDBOX = "0";
  expect(await wrapSubagentLauncher(off)).toBeNull();

  const nested = baseInput();
  nested.env[SANDBOX_ENV_VAR] = "seatbelt";
  expect(await wrapSubagentLauncher(nested)).toBeNull();

  expect(
    await wrapSubagentLauncher(
      baseInput({ sandbox: "none", launchProfile: "default" }),
    ),
  ).toBeNull();

  expect(
    await wrapSubagentLauncher(
      baseInput({
        availability: { backend: null, reason: "no backend" },
      }),
    ),
  ).toBeNull();

  const strict = baseInput({
    availability: { backend: null, reason: "no backend" },
  });
  strict.env.LETTA_FS_SANDBOX = "strict";
  await expect(wrapSubagentLauncher(strict)).rejects.toThrow(
    "memory-write subagent sandbox requires a kernel sandbox backend",
  );
});

test("wraps a LOCAL subagent with localBackendStorageDir writable and memfs denied", async () => {
  const input = baseInput();
  const storageDir = join(input.env.LETTA_CONFIG_DIR, "lc-local-backend");
  const memoryRoot = join(storageDir, "memfs", "parent", "memory");
  const result = await wrapSubagentLauncher({
    ...input,
    backendMode: "local",
    memoryRoots: [memoryRoot],
    inheritedPrimaryRoot: memoryRoot,
    localBackendStorageDir: storageDir,
  });
  expect(result).not.toBeNull();
  expect(
    getSeatbeltDefineValues(result?.args ?? [], "-DBASEWRITABLE_"),
  ).toContain(canonicalizeRoot(storageDir));
  expect(getSeatbeltDefineValues(result?.args ?? [], "-DDENIED_")).toContain(
    canonicalizeRoot(getLocalBackendCrossAgentTreeRoot(storageDir)),
  );
  expect(getSeatbeltDefineValues(result?.args ?? [], "-DWRITABLE_")).toContain(
    canonicalizeRoot(memoryRoot),
  );
});

test("returns null for memory-write when there are no memory roots to scope to", async () => {
  expect(
    await wrapSubagentLauncher(
      baseInput({
        memoryRoots: [],
        inheritedPrimaryRoot: null,
      }),
    ),
  ).toBeNull();
});

test("memoryScope and buildReflectionIntegrationMemoryScope confine reflection to worktree + git metadata", async () => {
  const input = baseInput();
  const agentsRoot = canonicalizeRoot(
    join(input.env.LETTA_CONFIG_DIR, "agents"),
  );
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
    ...input,
    memoryScope: scope,
  });

  expect(result).not.toBeNull();
  const writable = getSeatbeltDefineValues(result?.args ?? [], "-DWRITABLE_");
  expect(writable).toEqual([
    canonicalizeRoot(worktreeDir),
    canonicalizeRoot(gitCommonDir),
  ]);
  expect(writable).not.toContain(canonicalizeRoot(parentMemoryDir));
  expect(getSeatbeltDefineValues(result?.args ?? [], "-DREADONLY_")).toContain(
    canonicalizeRoot(parentAgentDir),
  );
});

test("preserves parent-supplied LETTA_SCRATCHPAD while allocating and cleaning up generated scratch dirs", async () => {
  const parent = createTempDir("memory-sandbox-parent-scratch-");
  const parentScratchpad = join(parent, "parent-scratch");
  const symlinkAlias = join(parent, "parent-scratch-link");
  const result = await wrapSubagentLauncher(
    baseInput({
      scratchpadDir: parentScratchpad,
      subagentId: "cleanup-test",
    }),
  );

  if (!result) throw new Error("Expected wrapped sandbox launcher");
  expect(existsSync(parentScratchpad)).toBe(true);
  expect(existsSync(result.scratchDir)).toBe(true);
  expect(result.sandboxEnv.LETTA_SCRATCHPAD).toBe(parentScratchpad);
  expect(result.sandboxEnv[SANDBOX_SCRATCH_DIR_ENV]).toBe(result.scratchDir);
  expect(result.sandboxEnv.TMPDIR).toBe(result.scratchDir);
  const baseWritable = getSeatbeltDefineValues(result.args, "-DBASEWRITABLE_");
  expect(baseWritable).toContain(canonicalizeRoot(parentScratchpad));
  expect(baseWritable).toContain(result.scratchDir);

  if (process.platform !== "win32") {
    symlinkSync(parentScratchpad, symlinkAlias);
  }
  await cleanupSubagentScratchDirs(
    [
      result.scratchDir,
      parentScratchpad,
      process.platform !== "win32" ? symlinkAlias : undefined,
    ],
    parentScratchpad,
  );
  expect(existsSync(result.scratchDir)).toBe(false);
  expect(existsSync(parentScratchpad)).toBe(true);
});

test("real OS sandbox enforces memory-write and read-only subagent boundaries end-to-end", async () => {
  const availability = await requireOsSandboxBackend();
  if (!availability) return;

  const fx = createSandboxBoundaryFixture(createTempDir, {
    prefix: "subagent-real-os-",
    selfAgentId: "agent-parent",
  });
  const parentMemory = fx.selfMemory;
  const parentTranscriptSlice = fx.selfTranscriptSlice;
  const siblingSecret = fx.victimSecret;
  const siblingTranscript = fx.victimTranscript;
  const workspace = fx.workspaceRoot;
  const settingsFile = fx.settingsFile;

  const baseEnv: NodeJS.ProcessEnv = {
    ...fx.env,
    LETTA_FS_SANDBOX: "1",
  };
  delete baseEnv[SANDBOX_ENV_VAR];

  const assertBlockedPrelude = `const fs = require('node:fs');
const assertBlocked = (fn, label) => {
  let ok = false;
  try { fn(); } catch (e) { ok = ['EPERM','EACCES','EROFS','ENOENT'].includes(e.code); }
  if (!ok) throw new Error('Expected blocked: ' + label);
};`;

  const memWrite = await wrapSubagentLauncher({
    launcher: {
      command: process.execPath,
      args: [
        "-e",
        `${assertBlockedPrelude}
         const path = require('node:path');
         fs.writeFileSync(${JSON.stringify(join(parentMemory, "written.md"))}, 'ok');
         fs.writeFileSync(path.join(process.env.LETTA_SANDBOX_SCRATCH_DIR, 'scratch.txt'), 'ok');
         if (fs.readFileSync(${JSON.stringify(parentTranscriptSlice)}, 'utf8').trim() !== '{"slice":1}') {
           throw new Error('Could not read parent transcript slice');
         }
         assertBlocked(() => fs.readFileSync(${JSON.stringify(siblingSecret)}, 'utf8'), 'sibling memory read');
         assertBlocked(() => fs.readFileSync(${JSON.stringify(siblingTranscript)}, 'utf8'), 'sibling transcript read');
         assertBlocked(() => fs.writeFileSync(${JSON.stringify(join(workspace, "forbidden.txt"))}, 'no'), 'workspace write');
         assertBlocked(() => fs.writeFileSync(${JSON.stringify(settingsFile)}, '{}'), 'settings write');`,
      ],
    },
    sandbox: "memory-write",
    launchProfile: "memory-subagent",
    backendMode: "api",
    memoryRoots: [parentMemory],
    inheritedPrimaryRoot: parentMemory,
    parentAgentId: "agent-parent",
    cwd: workspace,
    env: baseEnv,
    availability,
  });
  if (!memWrite) throw new Error("Expected wrapped memory-write launcher");
  try {
    execFileSync(memWrite.command, memWrite.args, {
      env: { ...baseEnv, ...memWrite.sandboxEnv },
      cwd: workspace,
      stdio: "pipe",
    });
    expect(existsSync(join(parentMemory, "written.md"))).toBe(true);
  } finally {
    await cleanupSubagentScratchDirs([memWrite.scratchDir]);
  }

  const readOnly = await wrapSubagentLauncher({
    launcher: {
      command: process.execPath,
      args: [
        "-e",
        `${assertBlockedPrelude}
         if (fs.readFileSync(${JSON.stringify(join(parentMemory, "fact.md"))}, 'utf8').trim() !== 'self-fact') {
           throw new Error('Could not read parent memory');
         }
         if (fs.readFileSync(${JSON.stringify(parentTranscriptSlice)}, 'utf8').trim() !== '{"slice":1}') {
           throw new Error('Could not read parent transcript');
         }
         assertBlocked(() => fs.writeFileSync(${JSON.stringify(join(parentMemory, "ro-fail.md"))}, 'no'), 'parent memory write');
         assertBlocked(() => fs.writeFileSync(${JSON.stringify(join(workspace, "ro-fail.txt"))}, 'no'), 'workspace write');
         assertBlocked(() => fs.writeFileSync(${JSON.stringify(settingsFile)}, '{}'), 'settings write');
         assertBlocked(() => fs.readFileSync(${JSON.stringify(siblingSecret)}, 'utf8'), 'sibling memory read');
         assertBlocked(() => fs.readFileSync(${JSON.stringify(siblingTranscript)}, 'utf8'), 'sibling transcript read');`,
      ],
    },
    sandbox: "read-only",
    launchProfile: "default",
    backendMode: "api",
    memoryRoots: [parentMemory],
    inheritedPrimaryRoot: parentMemory,
    parentAgentId: "agent-parent",
    cwd: workspace,
    env: baseEnv,
    availability,
  });
  if (!readOnly) throw new Error("Expected wrapped read-only launcher");
  try {
    execFileSync(readOnly.command, readOnly.args, {
      env: { ...baseEnv, ...readOnly.sandboxEnv },
      cwd: workspace,
      stdio: "pipe",
    });
  } finally {
    await cleanupSubagentScratchDirs([readOnly.scratchDir]);
  }
});
