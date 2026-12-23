import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  hasInternalSandboxAppliedFlag,
  INTERNAL_SANDBOX_APPLIED_FLAG,
  parseCliArgs,
  preprocessCliArgs,
  stripInternalSandboxAppliedFlag,
} from "@/cli/args";
import {
  maybeReexecHeadlessSandbox,
  type PlanHeadlessSandboxReexecOptions,
  planHeadlessSandboxReexec,
  runHeadlessSandboxReexec,
} from "@/cli/sandbox-reexec";
import type { SandboxAvailability } from "@/sandbox/availability";
import {
  buildSandboxSpec,
  canonicalizeRoot,
  SANDBOX_ENV_VAR,
  SANDBOX_READONLY_CONFIG_ENV,
  SANDBOX_READONLY_MEMORY_ENV,
  SANDBOX_SCRATCH_DIR_ENV,
} from "@/sandbox/spec";
import {
  createSandboxBoundaryFixture,
  createTempDirTracker,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";

const REEXEC_MODULE_URL = pathToFileURL(
  join(import.meta.dir, "sandbox-reexec.ts"),
).href;
const MOCK_BWRAP: SandboxAvailability = {
  backend: "bwrap",
  bwrapPath: "/usr/bin/bwrap",
  reason: "bwrap available",
};
const STRIPPED_ENV_KEYS = [
  "LETTA_CODE_BIN",
  "LETTA_CODE_BIN_ARGS_JSON",
  "LETTA_SANDBOX",
  "LETTA_SANDBOX_SCRATCH_DIR",
  "LETTA_SANDBOX_READONLY_CONFIG",
  "LETTA_SANDBOX_READONLY_MEMORY",
  "LETTA_CODE_AGENT_ROLE",
  "LETTA_SCRATCHPAD",
  "LETTA_FS_SANDBOX",
  "MEMORY_DIR",
  "LETTA_MEMORY_DIR",
  "LETTA_LOCAL_BACKEND_EXPERIMENTAL",
  "LETTA_LOCAL_BACKEND_DIR",
  "LETTA_CONFIG_DIR",
  "LETTA_TRANSCRIPT_ROOT",
  "TRANSCRIPT_PATH",
  "LETTA_BASE_URL",
];

const { makeTempDir, cleanup: cleanupTempDirs } = createTempDirTracker(
  "sandbox-reexec-test-",
);

function cleanBaseEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_ENV_KEYS) delete env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function createSandboxFixture() {
  const fx = createSandboxBoundaryFixture(makeTempDir, {
    prefix: "sandbox-reexec-fx-",
    envBase: cleanBaseEnv(),
  });
  const env = cleanBaseEnv({ HOME: fx.home, LETTA_CONFIG_DIR: fx.configDir });
  return {
    base: fx.base,
    home: fx.home,
    configDir: fx.configDir,
    settingsFile: fx.settingsFile,
    selfMemory: fx.selfMemory,
    selfWorktrees: fx.selfWorktreesRoot,
    victimSecret: fx.victimSecret,
    selfTranscriptFile: fx.selfTranscriptSlice,
    victimTranscriptFile: fx.victimTranscript,
    workspace: fx.workspaceRoot,
    workspaceFile: fx.workspaceFile,
    freshLocalBackendDir: join(fx.base, "fresh-local-backend"),
    env,
  };
}

type SandboxFixture = ReturnType<typeof createSandboxFixture>;

function makePlanOpts(
  fx: SandboxFixture,
  overrides: PlanHeadlessSandboxReexecOptions = {},
): PlanHeadlessSandboxReexecOptions {
  return {
    env: fx.env,
    homeDir: fx.home,
    cwd: fx.workspace,
    detectBackend: async () => MOCK_BWRAP,
    ...overrides,
  };
}

function makeDummySpec(scratchDir: string) {
  return buildSandboxSpec({
    filesystem: {
      defaultWrite: "deny",
      baseWritableRoots: [scratchDir],
      ensureWritableRoots: [scratchDir],
    },
    process: { isolatePid: true, newSession: true },
  });
}

function writeProbeScript(dir: string): string {
  const probePath = join(dir, "reexec-probe.ts");
  const lines = [
    'import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    `import { maybeReexecHeadlessSandbox } from ${JSON.stringify(REEXEC_MODULE_URL)};`,
    "const args = await maybeReexecHeadlessSandbox(process.argv.slice(2));",
    "const counterFile = process.env.PROBE_COUNTER_FILE;",
    'if (counterFile) appendFileSync(counterFile, String(process.pid) + "\\n");',
    'const stdinText = process.env.PROBE_READ_STDIN === "1" ? await new Response(Bun.stdin.stream()).text() : "";',
    "const tryRead = (p: string | undefined) => { if (!p) return null; try { return { ok: true, data: readFileSync(p, 'utf8') }; } catch (e) { return { ok: false, code: (e as NodeJS.ErrnoException).code ?? 'ERR' }; } };",
    "const tryWrite = (p: string | undefined, c: string) => { if (!p) return null; try { writeFileSync(p, c); return { ok: true }; } catch (e) { return { ok: false, code: (e as NodeJS.ErrnoException).code ?? 'ERR' }; } };",
    "const scratchDir = process.env.LETTA_SANDBOX_SCRATCH_DIR;",
    "const scratchpad = process.env.LETTA_SCRATCHPAD;",
    "const localDir = process.env.LETTA_LOCAL_BACKEND_DIR;",
    "console.log(JSON.stringify({",
    "  args, cwd: process.cwd(), stdinText,",
    "  sandboxEnv: process.env.LETTA_SANDBOX ?? null,",
    "  scratchDir: scratchDir ?? null, scratchpad: scratchpad ?? null,",
    "  readonlyConfig: process.env.LETTA_SANDBOX_READONLY_CONFIG ?? null,",
    "  selfRead: tryRead(process.env.PROBE_SELF_FILE),",
    "  victimRead: tryRead(process.env.PROBE_VICTIM_FILE),",
    "  selfTranscriptRead: tryRead(process.env.PROBE_SELF_TRANSCRIPT),",
    "  victimTranscriptRead: tryRead(process.env.PROBE_VICTIM_TRANSCRIPT),",
    "  workspaceRead: tryRead(process.env.PROBE_WORKSPACE_FILE),",
    "  workspaceWrite: tryWrite(process.env.PROBE_WORKSPACE_WRITE, 'ws-write'),",
    "  settingsWrite: tryWrite(process.env.PROBE_SETTINGS_FILE, 'bad'),",
    "  selfMemoryWrite: tryWrite(process.env.PROBE_SELF_WRITE, 'self-write'),",
    "  worktreeWrite: tryWrite(process.env.PROBE_WORKTREE_WRITE, 'wt-write'),",
    "  scratchWrite: scratchDir ? tryWrite(join(scratchDir, 'tmp.txt'), 'ok') : null,",
    "  scratchpadWrite: scratchpad ? tryWrite(join(scratchpad, 'pad.txt'), 'pad-ok') : null,",
    "  localDirWrite: localDir ? tryWrite(join(localDir, 'marker.json'), '{}') : null,",
    "  localMemfsExists: localDir ? existsSync(join(localDir, 'memfs')) : null,",
    "}));",
    "process.exit(Number(process.env.PROBE_EXIT_CODE ?? '0'));",
  ];
  writeFileSync(probePath, `${lines.join("\n")}\n`);
  return probePath;
}

afterEach(() => {
  cleanupTempDirs();
});

describe("CLI --sandbox internal re-exec marker", () => {
  test("strips internal marker only before --", () => {
    const raw = [
      "node",
      "letta",
      INTERNAL_SANDBOX_APPLIED_FLAG,
      "-p",
      "--sandbox",
      "cross-agent",
      "--",
      INTERNAL_SANDBOX_APPLIED_FLAG,
      "--conv",
    ];
    expect(hasInternalSandboxAppliedFlag(raw)).toBe(true);
    expect(
      hasInternalSandboxAppliedFlag([
        "-p",
        "--",
        INTERNAL_SANDBOX_APPLIED_FLAG,
      ]),
    ).toBe(false);
    expect(stripInternalSandboxAppliedFlag(raw)).toEqual([
      "node",
      "letta",
      "-p",
      "--sandbox",
      "cross-agent",
      "--",
      INTERNAL_SANDBOX_APPLIED_FLAG,
      "--conv",
    ]);

    const parsed = parseCliArgs(preprocessCliArgs(raw), true);
    expect(parsed.values.prompt).toBe(true);
    expect(parsed.values.sandbox).toBe("cross-agent");
    expect(parsed.positionals.slice(2)).toEqual([
      INTERNAL_SANDBOX_APPLIED_FLAG,
      "--conv",
    ]);
  });
});

describe("planHeadlessSandboxReexec", () => {
  test("rejects invalid profiles, non-headless invocations, --computer, and unscoped cross-agent/memory-write launches", async () => {
    const fx = createSandboxFixture();
    const invalidCases: Array<
      [string[], RegExp, PlanHeadlessSandboxReexecOptions?]
    > = [
      [["-p", "hi", "--sandbox", "workspace"], /Invalid --sandbox value/],
      [
        ["--agent", "agent-self", "--sandbox", "cross-agent"],
        /only supported in headless mode/,
        { stdinIsTTY: true },
      ],
      [
        [
          "-p",
          "hi",
          "--agent",
          "agent-self",
          "--computer",
          "cloud",
          "--sandbox",
          "read-only",
        ],
        /cannot be used with --computer/,
      ],
      [
        ["-p", "hi", "--ephemeral", "--sandbox", "memory-write"],
        /cannot be used with --ephemeral/,
        { env: { ...fx.env, MEMORY_DIR: fx.selfMemory } },
      ],
      [
        [
          "dream",
          fx.workspace,
          "--budget-usd",
          "5",
          "--sandbox",
          "cross-agent",
        ],
        /--new-agent/,
        { stdinIsTTY: true },
      ],
      [
        ["-p", "hi", "--conv", "conv-123", "--sandbox", "cross-agent"],
        /--conversation without --agent/,
      ],
      [
        ["-p", "hi", "--name", "MyAgent", "--sandbox", "memory-write"],
        /--name without --agent/,
      ],
      [
        ["-p", "hi", "--sandbox", "memory-write"],
        /requires --agent <id> or MEMORY_DIR\/LETTA_MEMORY_DIR/,
      ],
    ];
    for (const [args, pattern, extra] of invalidCases) {
      await expect(
        planHeadlessSandboxReexec(args, makePlanOpts(fx, extra)),
      ).rejects.toThrow(pattern);
    }

    for (const envKey of ["MEMORY_DIR", "LETTA_MEMORY_DIR"] as const) {
      const plan = await planHeadlessSandboxReexec(
        ["-p", "hi", "--sandbox", "memory-write"],
        makePlanOpts(fx, { env: { ...fx.env, [envKey]: fx.selfMemory } }),
      );
      expect(plan.kind).toBe("reexec");
    }
  });
  test("passes through without probing backend when inactive, applied, help, subcommand, or after --", async () => {
    const fx = createSandboxFixture();
    const noProbe = makePlanOpts(fx, {
      stdinIsTTY: true,
      detectBackend: async () => {
        throw new Error("detectBackend must not run on passthrough");
      },
    });

    const passthroughCases: Array<[string[], string[]]> = [
      [
        ["-p", "hello"],
        ["-p", "hello"],
      ],
      [
        [INTERNAL_SANDBOX_APPLIED_FLAG, "-p", "hi", "--sandbox", "cross-agent"],
        ["-p", "hi", "--sandbox", "cross-agent"],
      ],
      [
        ["--sandbox", "off"],
        ["--sandbox", "off"],
      ],
      [
        ["-p", "--", "--sandbox", "invalid"],
        ["-p", "--", "--sandbox", "invalid"],
      ],
      [
        ["--sandbox", "read-only", "--help"],
        ["--sandbox", "read-only", "--help"],
      ],
      [
        ["sandbox", "upload", "file.txt", "--sandbox", "read-only"],
        ["sandbox", "upload", "file.txt", "--sandbox", "read-only"],
      ],
    ];
    for (const [inputArgs, expectedArgs] of passthroughCases) {
      expect(await planHeadlessSandboxReexec(inputArgs, noProbe)).toEqual({
        kind: "passthrough",
        args: expectedArgs,
      });
    }
  });

  test("handles dream read-only, piped stdin, --run, Bun/Node launchers, and ignores LETTA_FS_SANDBOX=0", async () => {
    const fx = createSandboxFixture();

    const dreamReadOnly = await planHeadlessSandboxReexec(
      ["dream", fx.workspace, "--sandbox", "read-only", "--lock-worker-effort"],
      makePlanOpts(fx, {
        stdinIsTTY: true,
        env: { ...fx.env, LETTA_LOCAL_BACKEND_EXPERIMENTAL: "1" },
        argv: ["/usr/bin/bun", "/repo/src/index.ts"],
        execPath: "/usr/bin/bun",
      }),
    );
    expect(dreamReadOnly.kind).toBe("reexec");
    if (dreamReadOnly.kind === "reexec") {
      expect(dreamReadOnly.args.slice(-6)).toEqual([
        INTERNAL_SANDBOX_APPLIED_FLAG,
        "dream",
        fx.workspace,
        "--sandbox",
        "read-only",
        "--lock-worker-effort",
      ]);
    }

    const pipedNodePlan = await planHeadlessSandboxReexec(
      ["--agent", "agent-self", "--sandbox", "cross-agent"],
      makePlanOpts(fx, {
        env: { ...fx.env, LETTA_FS_SANDBOX: "0" },
        stdinIsTTY: false,
        argv: ["/opt/node/bin/node", "/opt/letta/letta.js"],
        execPath: "/opt/node/bin/node",
      }),
    );
    expect(pipedNodePlan.kind).toBe("reexec");
    if (pipedNodePlan.kind === "reexec") {
      expect(pipedNodePlan.command).toBe("/usr/bin/bwrap");
      expect(pipedNodePlan.args).toContain("--chdir");
      expect(pipedNodePlan.args).toContain(canonicalizeRoot(fx.workspace));
      const sepIdx = pipedNodePlan.args.indexOf("--");
      expect(pipedNodePlan.args.slice(sepIdx + 1)).toEqual([
        "/opt/node/bin/node",
        "/opt/letta/letta.js",
        INTERNAL_SANDBOX_APPLIED_FLAG,
        "--agent",
        "agent-self",
        "--sandbox",
        "cross-agent",
      ]);
      expect(pipedNodePlan.env[SANDBOX_ENV_VAR]).toBe("bwrap");
      expect(pipedNodePlan.env[SANDBOX_READONLY_CONFIG_ENV]).toBeUndefined();
      expect(pipedNodePlan.env[SANDBOX_READONLY_MEMORY_ENV]).toBeUndefined();
      expect(pipedNodePlan.env[SANDBOX_SCRATCH_DIR_ENV]).toBe(
        pipedNodePlan.scratchDir,
      );
      expect(pipedNodePlan.env.TMPDIR).toBe(pipedNodePlan.scratchDir);
      expect(pipedNodePlan.env.TMP).toBe(pipedNodePlan.scratchDir);
      expect(pipedNodePlan.env.TEMP).toBe(pipedNodePlan.scratchDir);
      expect(pipedNodePlan.env.LETTA_SCRATCHPAD).toBe(pipedNodePlan.scratchDir);
    }

    const runBunPlan = await planHeadlessSandboxReexec(
      ["--run", "--ephemeral", "--sandbox", "read-only"],
      makePlanOpts(fx, {
        env: { ...fx.env, LETTA_FS_SANDBOX: "false" },
        stdinIsTTY: true,
        argv: ["/usr/bin/bun", "/repo/src/index.ts"],
        execPath: "/usr/bin/bun",
      }),
    );
    expect(runBunPlan.kind).toBe("reexec");
    if (runBunPlan.kind === "reexec") {
      expect(runBunPlan.env[SANDBOX_READONLY_CONFIG_ENV]).toBe("1");
      expect(runBunPlan.spec.filesystem.writableRoots).toEqual([]);
      expect(runBunPlan.spec.process).toEqual({
        isolatePid: true,
        newSession: true,
      });
      const sepIdx = runBunPlan.args.indexOf("--");
      expect(runBunPlan.args.slice(sepIdx + 1, sepIdx + 7)).toEqual([
        "/usr/bin/bun",
        "--loader=.md:text",
        "--loader=.mdx:text",
        "--loader=.txt:text",
        "run",
        "/repo/src/index.ts",
      ]);
    }
  });

  test("read-only local startup rejects new memory before creating storage", async () => {
    const fx = createSandboxFixture();
    const options = makePlanOpts(fx, {
      env: {
        ...fx.env,
        LETTA_LOCAL_BACKEND_DIR: fx.freshLocalBackendDir,
        LETTA_LOCAL_BACKEND_EXPERIMENTAL: "1",
      },
    });
    const args = ["-p", "hi", "--sandbox", "read-only"];
    await expect(
      planHeadlessSandboxReexec([...args, "--new-agent"], options),
    ).rejects.toThrow("--no-memfs");
    expect(existsSync(fx.freshLocalBackendDir)).toBe(false);
    for (const flags of [
      ["--new-agent", "--no-memfs"],
      ["--ephemeral"],
      ["--agent", "agent-local-1", "--stateless"],
    ]) {
      const plan = await planHeadlessSandboxReexec(
        [...args, ...flags],
        options,
      );
      expect(plan.kind).toBe("reexec");
      if (plan.kind === "reexec")
        expect(plan.env[SANDBOX_READONLY_MEMORY_ENV]).toBe("1");
    }
  });

  test("resolves local backend dir from --backend, env, agent-local prefix, and saved settings, and preserves caller LETTA_SCRATCHPAD", async () => {
    const fx = createSandboxFixture();
    const customScratchpad = join(fx.base, "caller-scratchpad");
    const canonLocal = canonicalizeRoot(fx.freshLocalBackendDir);

    const fromAgentId = await planHeadlessSandboxReexec(
      ["-p", "hi", "--conv", "agent-local-99", "--sandbox", "memory-write"],
      makePlanOpts(fx, {
        env: {
          ...fx.env,
          LETTA_LOCAL_BACKEND_DIR: fx.freshLocalBackendDir,
          LETTA_SCRATCHPAD: customScratchpad,
        },
      }),
    );
    expect(fromAgentId.kind).toBe("reexec");
    if (fromAgentId.kind === "reexec") {
      expect(fromAgentId.spec.filesystem.baseWritableRoots).toContain(
        canonLocal,
      );
      expect(fromAgentId.spec.filesystem.baseWritableRoots).toContain(
        canonicalizeRoot(customScratchpad),
      );
      expect(fromAgentId.spec.filesystem.writableRoots).toContain(
        canonicalizeRoot(
          join(fx.freshLocalBackendDir, "memfs", "agent-local-99", "memory"),
        ),
      );
      expect(fromAgentId.spec.filesystem.writableRoots).toContain(
        canonicalizeRoot(
          join(
            fx.freshLocalBackendDir,
            "memfs",
            "agent-local-99",
            "memory-worktrees",
          ),
        ),
      );
      expect(fromAgentId.env.LETTA_SCRATCHPAD).toBe(customScratchpad);
      expect(fromAgentId.env[SANDBOX_READONLY_CONFIG_ENV]).toBe("1");
      expect(fromAgentId.env[SANDBOX_READONLY_MEMORY_ENV]).toBeUndefined();
    }

    const expectLocalWritable = async (
      args: string[],
      envOverrides: Record<string, string>,
      expected: boolean,
    ) => {
      const plan = await planHeadlessSandboxReexec(
        args,
        makePlanOpts(fx, {
          env: {
            ...fx.env,
            LETTA_LOCAL_BACKEND_DIR: fx.freshLocalBackendDir,
            ...envOverrides,
          },
        }),
      );
      expect(plan.kind).toBe("reexec");
      if (plan.kind === "reexec") {
        expect(
          plan.spec.filesystem.baseWritableRoots.includes(canonLocal),
        ).toBe(expected);
      }
    };

    const readOnlyArgs = ["-p", "hi", "--ephemeral", "--sandbox", "read-only"];
    await expectLocalWritable(
      readOnlyArgs,
      { LETTA_LOCAL_BACKEND_EXPERIMENTAL: "1" },
      true,
    );
    await expectLocalWritable(
      ["--backend", "local", ...readOnlyArgs],
      {},
      true,
    );
    writeFileSync(
      fx.settingsFile,
      JSON.stringify({ preferredBackendMode: "local" }),
    );
    await expectLocalWritable(readOnlyArgs, {}, true);
    await expectLocalWritable(
      readOnlyArgs,
      { LETTA_BASE_URL: "http://127.0.0.1:8283" },
      false,
    );
  });

  test("fails closed when no kernel sandbox backend is available", async () => {
    const fx = createSandboxFixture();
    await expect(
      planHeadlessSandboxReexec(
        ["-p", "hi", "--agent", "agent-self", "--sandbox", "cross-agent"],
        makePlanOpts(fx, {
          detectBackend: async () => ({
            backend: null,
            reason: "bwrap not found on PATH",
          }),
        }),
      ),
    ).rejects.toThrow(/requires a kernel sandbox backend/);
  });
});

describe("runHeadlessSandboxReexec and subprocess fail-fast lifecycle", () => {
  test("propagates exit code, forwards SIGTERM, cleans up generated scratch dir, and reports validation errors", async () => {
    const fx = createSandboxFixture();
    const scratchA = join(fx.base, "scratch-exit");
    mkdirSync(scratchA, { recursive: true });
    writeFileSync(join(scratchA, "temp.txt"), "data");

    const exitResult = await runHeadlessSandboxReexec({
      kind: "reexec",
      profile: "read-only",
      backend: "bwrap",
      command: process.execPath,
      args: ["-e", "process.exit(42)"],
      env: fx.env,
      cwd: fx.workspace,
      scratchDir: scratchA,
      spec: makeDummySpec(scratchA),
    });
    expect(exitResult).toEqual({ code: 42, signal: null });
    expect(existsSync(scratchA)).toBe(false);

    const scratchB = join(fx.base, "scratch-sigterm");
    const readyFile = join(fx.base, "child-ready");
    mkdirSync(scratchB, { recursive: true });
    const sigRun = runHeadlessSandboxReexec({
      kind: "reexec",
      profile: "read-only",
      backend: "bwrap",
      command: process.execPath,
      args: [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "1"); setInterval(() => {}, 1000);`,
      ],
      env: fx.env,
      cwd: fx.workspace,
      scratchDir: scratchB,
      spec: makeDummySpec(scratchB),
    });
    const deadline = Date.now() + 5000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(existsSync(readyFile)).toBe(true);
    process.emit("SIGTERM");
    const sigResult = await sigRun;
    if (process.platform === "win32") {
      expect(
        sigResult.signal === "SIGTERM" ||
          (sigResult.code !== null && sigResult.code !== 0),
      ).toBe(true);
    } else {
      expect(sigResult.signal).toBe("SIGTERM");
    }
    expect(existsSync(scratchB)).toBe(false);

    const errors: string[] = [];
    const exitCodes: number[] = [];
    await maybeReexecHeadlessSandbox(["-p", "hi", "--sandbox", "invalid"], {
      env: cleanBaseEnv(),
      onError: (msg) => errors.push(msg),
      onExit: (code) => exitCodes.push(code),
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Invalid --sandbox value "invalid"');
    expect(exitCodes).toEqual([1]);
  });

  test("fails fast with exit code 1 in subprocess on invalid profile and missing backend", () => {
    const base = makeTempDir("sandbox-cli-failfast-");
    const home = join(base, "home");
    const emptyPathDir = join(base, "empty-bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(emptyPathDir, { recursive: true });
    const probePath = writeProbeScript(base);

    const runProbe = (
      args: string[],
      envOverrides: Record<string, string | undefined> = {},
    ) =>
      spawnSync(process.execPath, [probePath, ...args], {
        cwd: tmpdir(),
        env: cleanBaseEnv({ LETTA_DEBUG: "0", HOME: home, ...envOverrides }),
        encoding: "utf8",
        timeout: 15_000,
      });

    const invalidResult = runProbe(["-p", "hi", "--sandbox", "bogus"]);
    expect(invalidResult.status).toBe(1);
    expect(invalidResult.stderr).toContain("Invalid --sandbox value");

    if (process.platform === "linux") {
      const missingBackend = runProbe(
        ["-p", "hi", "--agent", "agent-123", "--sandbox", "cross-agent"],
        { PATH: emptyPathDir },
      );
      expect(missingBackend.status).toBe(1);
      expect(missingBackend.stderr).toContain("kernel sandbox backend");
    }
  });
});

describe("real-OS headless self-re-exec confinement", () => {
  test("cross-agent re-execs once, preserves piped stdin and exit code, works with cwd in $MEMORY_DIR, ignores LETTA_FS_SANDBOX=0, and blocks sibling memory", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createSandboxFixture();
    const probePath = writeProbeScript(fx.base);
    const counterFile = join(fx.selfMemory, "exec-count.txt");
    const workspaceOut = join(fx.workspace, "cross-agent-out.txt");

    const result = spawnSync(
      process.execPath,
      [probePath, "--agent", "agent-self", "--sandbox", "cross-agent"],
      {
        cwd: fx.selfMemory,
        input: "piped-stdin-payload\nsecond-line",
        env: {
          ...fx.env,
          LETTA_FS_SANDBOX: "0",
          PROBE_COUNTER_FILE: counterFile,
          PROBE_READ_STDIN: "1",
          PROBE_EXIT_CODE: "7",
          PROBE_SELF_FILE: join(fx.selfMemory, "fact.md"),
          PROBE_VICTIM_FILE: fx.victimSecret,
          PROBE_SELF_TRANSCRIPT: fx.selfTranscriptFile,
          PROBE_VICTIM_TRANSCRIPT: fx.victimTranscriptFile,
          PROBE_WORKSPACE_WRITE: workspaceOut,
        },
        encoding: "utf8",
        timeout: 20_000,
      },
    );

    expect(result.status, result.stderr).toBe(7);
    const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(report).toMatchObject({
      sandboxEnv: availability.backend,
      readonlyConfig: null,
      stdinText: "piped-stdin-payload\nsecond-line",
      args: ["--agent", "agent-self", "--sandbox", "cross-agent"],
      selfRead: { ok: true, data: "self-fact\n" },
      victimRead: { ok: false },
      selfTranscriptRead: { ok: true },
      victimTranscriptRead: { ok: false },
      workspaceWrite: { ok: true },
    });
    expect(readFileSync(workspaceOut, "utf8")).toBe("ws-write");
    expect(
      readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean),
    ).toHaveLength(1);
    expect(existsSync(report.scratchDir as string)).toBe(false);
  });

  test("memory-write allows own memory/worktree and scratch writes while blocking workspace, settings.json, and sibling reads, and preserves caller LETTA_SCRATCHPAD", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createSandboxFixture();
    const probePath = writeProbeScript(fx.base);
    const callerScratchpad = join(fx.base, "caller-pad");
    const selfOut = join(fx.selfMemory, "written.md");
    const worktreeOut = join(fx.selfWorktrees, "wt.md");

    const result = spawnSync(
      process.execPath,
      [
        probePath,
        "-p",
        "probe",
        "--agent",
        "agent-self",
        "--sandbox",
        "memory-write",
      ],
      {
        cwd: fx.workspace,
        env: {
          ...fx.env,
          LETTA_SCRATCHPAD: callerScratchpad,
          PROBE_SELF_FILE: join(fx.selfMemory, "fact.md"),
          PROBE_VICTIM_FILE: fx.victimSecret,
          PROBE_WORKSPACE_FILE: fx.workspaceFile,
          PROBE_WORKSPACE_WRITE: join(fx.workspace, "blocked.txt"),
          PROBE_SETTINGS_FILE: fx.settingsFile,
          PROBE_SELF_WRITE: selfOut,
          PROBE_WORKTREE_WRITE: worktreeOut,
        },
        encoding: "utf8",
        timeout: 20_000,
      },
    );

    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(report).toMatchObject({
      sandboxEnv: availability.backend,
      readonlyConfig: "1",
      selfRead: { ok: true },
      victimRead: { ok: false },
      workspaceRead: { ok: true },
      workspaceWrite: { ok: false },
      settingsWrite: { ok: false },
      selfMemoryWrite: { ok: true },
      worktreeWrite: { ok: true },
      scratchWrite: { ok: true },
      scratchpadWrite: { ok: true },
    });
    expect(readFileSync(selfOut, "utf8")).toBe("self-write");
    expect(readFileSync(worktreeOut, "utf8")).toBe("wt-write");
    expect(existsSync(report.scratchDir as string)).toBe(false);
    expect(readFileSync(join(callerScratchpad, "pad.txt"), "utf8")).toBe(
      "pad-ok",
    );
  });

  test("ephemeral read-only runs without agent scope, blocks all agent memories and writes, and pre-creates fresh local backend dir without ghost memfs", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createSandboxFixture();
    const probePath = writeProbeScript(fx.base);

    const result = spawnSync(
      process.execPath,
      [
        probePath,
        "-p",
        "probe",
        "--ephemeral",
        "--backend",
        "local",
        "--sandbox",
        "read-only",
      ],
      {
        cwd: fx.workspace,
        env: {
          ...fx.env,
          LETTA_LOCAL_BACKEND_DIR: fx.freshLocalBackendDir,
          PROBE_SELF_FILE: join(fx.selfMemory, "fact.md"),
          PROBE_VICTIM_FILE: fx.victimSecret,
          PROBE_WORKSPACE_FILE: fx.workspaceFile,
          PROBE_WORKSPACE_WRITE: join(fx.workspace, "blocked.txt"),
          PROBE_SETTINGS_FILE: fx.settingsFile,
        },
        encoding: "utf8",
        timeout: 20_000,
      },
    );

    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(report).toMatchObject({
      sandboxEnv: availability.backend,
      readonlyConfig: "1",
      selfRead: { ok: false },
      victimRead: { ok: false },
      workspaceRead: { ok: true },
      workspaceWrite: { ok: false },
      settingsWrite: { ok: false },
      scratchWrite: { ok: true },
      localDirWrite: { ok: true },
      localMemfsExists: false,
    });
    expect(existsSync(join(fx.freshLocalBackendDir, "memfs"))).toBe(false);
    expect(existsSync(report.scratchDir as string)).toBe(false);
  });

  test("forwards SIGTERM through real-OS re-exec and cleans up generated scratch dir", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createSandboxFixture();
    const readyFile = join(fx.workspace, "signal-ready.json");
    const scriptPath = join(fx.base, "signal-probe.ts");
    writeFileSync(
      scriptPath,
      [
        'import { writeFileSync } from "node:fs";',
        `import { maybeReexecHeadlessSandbox } from ${JSON.stringify(REEXEC_MODULE_URL)};`,
        "await maybeReexecHeadlessSandbox(process.argv.slice(2));",
        `writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ scratchDir: process.env.LETTA_SANDBOX_SCRATCH_DIR }));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const child = spawn(
      process.execPath,
      [
        scriptPath,
        "-p",
        "wait",
        "--agent",
        "agent-self",
        "--sandbox",
        "cross-agent",
      ],
      { cwd: fx.workspace, env: fx.env, stdio: ["ignore", "pipe", "pipe"] },
    );

    const deadline = Date.now() + 10_000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    expect(existsSync(readyFile)).toBe(true);
    const { scratchDir } = JSON.parse(readFileSync(readyFile, "utf8")) as {
      scratchDir: string;
    };
    expect(existsSync(scratchDir)).toBe(true);

    child.kill("SIGTERM");
    const exitInfo = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit) => {
      child.once("close", (code, signal) => resolveExit({ code, signal }));
    });
    expect(exitInfo.signal === "SIGTERM" || exitInfo.code !== 0).toBe(true);
    expect(existsSync(scratchDir)).toBe(false);
  });
});
