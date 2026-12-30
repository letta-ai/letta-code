import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { buildSandboxProfileSpec } from "@/permissions/sandbox-profiles";
import {
  detectSandboxBackend,
  isFsSandboxEnabled,
  isShellPidIsolationEnabled,
  resetSandboxUnavailableWarnings,
  resolveDefaultSandboxEnforcement,
  type SandboxAvailability,
  sandboxChecks,
} from "@/sandbox/availability";
import { buildBwrapArgs } from "@/sandbox/bwrap";
import { buildSeatbeltArgs, buildSeatbeltProfile } from "@/sandbox/seatbelt";
import {
  buildSandboxSpec,
  canonicalizeRoot,
  getOrderedSandboxPathRules,
  normalizeSandboxPath,
  type SandboxSpec,
} from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";
import {
  createSandboxBoundaryFixture,
  createTempDirTracker,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";

const { makeTempDir, cleanup: cleanupTempDirs } =
  createTempDirTracker("sandbox-test-");

afterEach(() => {
  resetSandboxUnavailableWarnings();
  cleanupTempDirs();
});

describe("spec and path canonicalization", () => {
  test("normalizeSandboxPath collapses traversal segments, separators, and trailing slashes", () => {
    expect(normalizeSandboxPath("/tmp/a//b/../c/")).toBe("/tmp/a/c");
    expect(normalizeSandboxPath("///")).toBe("/");
    expect(normalizeSandboxPath("relative/dir/")).toBe("/relative/dir");
    expect(normalizeSandboxPath("C:\\Users\\demo\\sub\\")).toBe(
      "C:/Users/demo/sub",
    );
  });

  test("canonicalizeRoot resolves symlinked dirs and nonexistent leaves under symlinks", () => {
    const base = makeTempDir();
    const target = join(base, "real");
    mkdirSync(target);
    const link = join(base, "link");
    symlinkSync(target, link);

    expect(canonicalizeRoot(link)).toBe(canonicalizeRoot(target));
    expect(canonicalizeRoot(join(link, "leaf "))).toBe(
      `${canonicalizeRoot(target)}/leaf `,
    );
    expect(canonicalizeRoot(" leaf")).toBe(`${canonicalizeRoot(".")}/ leaf`);
    expect(canonicalizeRoot(join(link, "missing", "leaf.md"))).toBe(
      canonicalizeRoot(join(target, "missing", "leaf.md")),
    );
  });

  test("getOrderedSandboxPathRules orders shallowest-to-deepest and lets deny win exact ties", () => {
    const base = makeTempDir();
    const outer = join(base, "agents");
    const self = join(outer, "self");
    const nested = join(self, "local", "memfs");
    const innerSelf = join(nested, "self");

    const spec = buildSandboxSpec({
      filesystem: {
        defaultWrite: "deny",
        deniedRoots: [outer, nested, self],
        readonlyRoots: [self, outer],
        writableRoots: [self, innerSelf, outer],
      },
    });

    const rules = getOrderedSandboxPathRules(spec.filesystem);
    const outerKinds = rules
      .filter((rule) => rule.root === canonicalizeRoot(outer))
      .map((rule) => rule.kind);
    expect(outerKinds).toEqual(["readonly", "writable", "deny"]);

    const selfKinds = rules
      .filter((rule) => rule.root === canonicalizeRoot(self))
      .map((rule) => rule.kind);
    expect(selfKinds).toEqual(["readonly", "writable", "deny"]);

    const firstSelfIdx = rules.findIndex(
      (rule) => rule.root === canonicalizeRoot(self),
    );
    const nestedDenyIdx = rules.findIndex(
      (rule) => rule.kind === "deny" && rule.root === canonicalizeRoot(nested),
    );
    const innerSelfIdx = rules.findIndex(
      (rule) =>
        rule.kind === "writable" && rule.root === canonicalizeRoot(innerSelf),
    );
    expect(firstSelfIdx).toBeLessThan(nestedDenyIdx);
    expect(nestedDenyIdx).toBeLessThan(innerSelfIdx);

    const nestedSpec = buildSandboxProfileSpec({
      profile: "memory-write",
      memoryRoots: [join(self, "memory"), join(nested, "self", "memory")],
      agentsTreeRoots: [outer, nested],
      transcriptTreeRoots: [],
    });
    const nestedRules = getOrderedSandboxPathRules(nestedSpec.filesystem);
    const outerWriteIdx = nestedRules.findIndex(
      (rule) =>
        rule.kind === "writable" &&
        rule.root === canonicalizeRoot(join(self, "memory")),
    );
    const nestedMaskIdx = nestedRules.findIndex(
      (rule) => rule.kind === "deny" && rule.root === canonicalizeRoot(nested),
    );
    const innerWriteIdx = nestedRules.findIndex(
      (rule) =>
        rule.kind === "writable" &&
        rule.root === canonicalizeRoot(join(nested, "self", "memory")),
    );
    expect(outerWriteIdx).toBeGreaterThan(-1);
    expect(nestedMaskIdx).toBeGreaterThan(outerWriteIdx);
    expect(innerWriteIdx).toBeGreaterThan(nestedMaskIdx);
  });
});

describe("availability probes and LETTA_FS_SANDBOX helpers", () => {
  test("LETTA_FS_SANDBOX parses enabled, disabled, and strict modes", () => {
    expect(isFsSandboxEnabled({})).toBe(true);
    expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "strict" })).toBe(true);
    expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "0" })).toBe(false);
    expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "false" })).toBe(false);
    expect(isFsSandboxEnabled({ LETTA_FS_SANDBOX: "FALSE" })).toBe(false);

    expect(resolveDefaultSandboxEnforcement({})).toBe("best-effort");
    expect(resolveDefaultSandboxEnforcement({ LETTA_FS_SANDBOX: "1" })).toBe(
      "best-effort",
    );
    expect(
      resolveDefaultSandboxEnforcement({ LETTA_FS_SANDBOX: "strict" }),
    ).toBe("fail-closed");
    expect(
      resolveDefaultSandboxEnforcement({ LETTA_FS_SANDBOX: "STRICT" }),
    ).toBe("fail-closed");

    expect(isShellPidIsolationEnabled({})).toBe(true);
    expect(isShellPidIsolationEnabled({ LETTA_SHELL_PID_ISOLATION: "1" })).toBe(
      true,
    );
    expect(isShellPidIsolationEnabled({ LETTA_SHELL_PID_ISOLATION: "0" })).toBe(
      false,
    );
    expect(
      isShellPidIsolationEnabled({ LETTA_SHELL_PID_ISOLATION: "false" }),
    ).toBe(false);
    expect(
      isShellPidIsolationEnabled({ LETTA_SHELL_PID_ISOLATION: "FALSE" }),
    ).toBe(false);
  });

  test("win32 returns backend null cleanly", () => {
    const step = sandboxChecks("win32").next();
    expect(step.done).toBe(true);
    expect(step.value).toMatchObject({ backend: null });
  });
});

describe("bwrap compiler", () => {
  test("gates --unshare-pid and --new-session strictly on process isolation flags", () => {
    const whole = buildSandboxSpec({
      filesystem: { defaultWrite: "deny" },
      process: { isolatePid: true, newSession: true },
    });
    const wholeArgs = buildBwrapArgs(whole);
    expect(wholeArgs).toContain("--unshare-user");
    expect(wholeArgs).toContain("--unshare-pid");
    expect(wholeArgs).toContain("--new-session");
    expect(wholeArgs).toContain("--die-with-parent");

    const perCmdWithNewSessionRequested = buildSandboxSpec({
      filesystem: { defaultWrite: "deny" },
      process: { isolatePid: false, newSession: true },
    });
    const perCmdArgs = buildBwrapArgs(perCmdWithNewSessionRequested);
    expect(perCmdArgs).toContain("--unshare-user");
    expect(perCmdArgs).not.toContain("--unshare-pid");
    expect(perCmdArgs).not.toContain("--new-session");
    expect(perCmdArgs).toContain("--die-with-parent");

    const pidWithoutSession = buildSandboxProfileSpec({
      profile: "process-only",
    });
    const pidOnlyArgs = buildBwrapArgs(pidWithoutSession);
    expect(pidOnlyArgs).toContain("--unshare-pid");
    expect(pidOnlyArgs).not.toContain("--new-session");
    expect(pidOnlyArgs).not.toContain("--die-with-parent");
    expect(pidOnlyArgs).toContain("--dev-bind");
    expect(pidOnlyArgs).not.toContain("--dev");
    expect(pidOnlyArgs).toContain("--proc");

    const allowWithDeny = buildSandboxSpec({
      filesystem: {
        defaultWrite: "allow",
        deniedRoots: [canonicalizeRoot("/home/u/.letta/agents")],
      },
      process: { isolatePid: true, newSession: false },
    });
    const allowWithDenyArgs = buildBwrapArgs(allowWithDeny, {
      pathExists: () => false,
    });
    expect(allowWithDenyArgs).toContain("--die-with-parent");
    expect(allowWithDenyArgs).toContain("--bind");
    expect(allowWithDenyArgs).toContain("--dev");
  });

  test("pins writable ancestors before masking missing files without rebinding read-only trees", () => {
    const spec = buildSandboxSpec();
    spec.filesystem.writableRoots = ["/work"];
    spec.filesystem.readonlyRoots = ["/work/policy"];
    spec.blockedPaths = [
      "/work/sub/secret",
      "/work/sub/other",
      "/work/policy/new",
      "/outside/new",
    ];
    spec.fileBlocker = "/blocker";
    const args = buildBwrapArgs(spec, { pathExists: () => false });
    expect(args).not.toContain("/outside/new");
    expect(args).not.toContain("/work/policy/new");
    const mounts = args.join("\n");
    expect(mounts).toContain("--bind-try\n/work/sub\n/work/sub");
    for (const file of ["secret", "other"]) {
      expect(mounts).toContain(`--ro-bind\n/blocker\n/work/sub/${file}`);
    }
    expect(args.indexOf("/work/sub")).toBeGreaterThan(args.indexOf("/work"));
    expect(args.lastIndexOf("/work/sub")).toBeLessThan(
      args.indexOf("/work/sub/secret"),
    );
  });

  test("skips missing deniedRoots and remounts existing masked roots read-only after carves", () => {
    const scratch = canonicalizeRoot("/scratch/run-1");
    const agents = canonicalizeRoot("/home/u/.letta/agents");
    const missing = canonicalizeRoot("/home/u/.letta/memfs-missing");
    const self = canonicalizeRoot("/home/u/.letta/agents/self");
    const selfMemory = canonicalizeRoot("/home/u/.letta/agents/self/memory");

    const spec = buildSandboxSpec({
      filesystem: {
        defaultWrite: "deny",
        baseWritableRoots: [scratch],
        deniedRoots: [agents, missing],
        readonlyRoots: [self],
        writableRoots: [selfMemory],
      },
      process: { isolatePid: true, newSession: true },
    });

    const args = buildBwrapArgs(spec, {
      pathExists: (path) => path === agents,
      chdir: selfMemory,
    });

    expect(args).toContain("--tmpfs");
    expect(args).not.toContain(missing);

    const tmpfsIdx = args.indexOf("--tmpfs");
    const roBindIdx = args.indexOf("--ro-bind-try");
    const rwBindIdx = args.lastIndexOf("--bind-try");
    const remountIdx = args.indexOf("--remount-ro");

    expect(tmpfsIdx).toBeGreaterThan(-1);
    expect(roBindIdx).toBeGreaterThan(tmpfsIdx);
    expect(rwBindIdx).toBeGreaterThan(roBindIdx);
    expect(remountIdx).toBeGreaterThan(rwBindIdx);
    expect(args[remountIdx + 1]).toBe(agents);
    expect(args.slice(-2)).toEqual(["--chdir", selfMemory]);
  });
});

describe("seatbelt compiler", () => {
  test("protects only exact ancestors of concrete paths and fixed glob prefixes", () => {
    const { profile } = buildSeatbeltProfile({
      ...buildSandboxSpec(),
      blockedPaths: ["/Work/a.b/Secret", "/Work/a.b/other"],
      blockedPathGlobs: ["/Work/logs/**/*.pem", "*.key"],
    });
    const ancestors = [
      ...profile.matchAll(/deny file-write-unlink \(regex #"([^"]+)"/g),
    ].map(([, source]) => new RegExp(source ?? ""));
    expect(ancestors).toHaveLength(3);
    for (const path of ["/WORK", "/work/A.B", "/work/Logs"])
      expect(
        ancestors.some((re) => re.test(path)),
        path,
      ).toBe(true);
    for (const path of [
      "/",
      "/work/axb",
      "/work/a.b/notes",
      "/work/logs-old",
      "/other/work",
    ])
      expect(
        ancestors.some((re) => re.test(path)),
        path,
      ).toBe(false);
  });

  test("emits ordered rules, literal-only file-read-metadata for denied/ancestor dirs, and gates process rules on isolatePid", () => {
    const scratch = canonicalizeRoot("/scratch/run-1");
    const agents = canonicalizeRoot("/home/u/.letta/agents");
    const self = canonicalizeRoot("/home/u/.letta/agents/self");
    const selfMemory = canonicalizeRoot("/home/u/.letta/agents/self/memory");

    const spec = buildSandboxSpec({
      filesystem: {
        defaultWrite: "deny",
        baseWritableRoots: [scratch],
        deniedRoots: [agents],
        readonlyRoots: [self],
        writableRoots: [selfMemory],
      },
      process: { isolatePid: true, newSession: true },
    });

    const { profile, defines } = buildSeatbeltProfile(spec);
    const lines = profile.trim().split("\n");

    expect(lines[0]).toBe("(version 1)");
    expect(lines[1]).toBe("(allow default)");
    expect(lines).toContain('(deny file-write* (subpath "/"))');
    expect(lines).toContain('(allow file-write* (subpath "/dev"))');
    expect(lines).toContain(
      '(allow file-write* (subpath (param "BASEWRITABLE_0")))',
    );
    expect(lines).not.toContain("(allow file-read-metadata)");

    const denyIdx = lines.indexOf(
      '(deny file-read* file-write* (subpath (param "DENIED_0")))',
    );
    const roIdx = lines.indexOf(
      '(allow file-read* (subpath (param "READONLY_0")))',
    );
    const rwIdx = lines.indexOf(
      '(allow file-read* file-write* (subpath (param "WRITABLE_0")))',
    );
    const metaIdx = lines.indexOf(
      '(allow file-read-metadata (literal (param "META_0")))',
    );
    const signalDenyIdx = lines.indexOf("(deny signal)");

    expect(denyIdx).toBeGreaterThan(-1);
    expect(roIdx).toBeGreaterThan(denyIdx);
    expect(rwIdx).toBeGreaterThan(roIdx);
    expect(metaIdx).toBeGreaterThan(rwIdx);
    expect(signalDenyIdx).toBeGreaterThan(metaIdx);
    expect(lines).toContain("(allow signal (target same-sandbox))");
    expect(lines).toContain("(deny process-info*)");
    expect(lines).toContain("(allow process-info* (target same-sandbox))");
    expect(defines).toEqual([
      { name: "BASEWRITABLE_0", value: scratch },
      { name: "DENIED_0", value: agents },
      { name: "READONLY_0", value: self },
      { name: "WRITABLE_0", value: selfMemory },
      { name: "META_0", value: agents },
      { name: "META_1", value: self },
    ]);

    const perCmdSpec = buildSandboxSpec({
      filesystem: {
        defaultWrite: "allow",
        deniedRoots: [agents],
      },
      process: { isolatePid: false, newSession: false },
    });
    const perCmdProfile = buildSeatbeltProfile(perCmdSpec).profile;
    expect(perCmdProfile).not.toContain('(deny file-write* (subpath "/"))');
    expect(perCmdProfile).not.toContain("(deny signal)");
    expect(perCmdProfile).not.toContain("(deny process-info*)");
    expect(perCmdProfile).not.toContain("(allow file-read-metadata)");
    expect(perCmdProfile).toContain(
      '(allow file-read-metadata (literal (param "META_0")))',
    );
  });

  test("passes paths with SBPL metacharacters only through -D defines", () => {
    const trickyPath = '/tmp/weird "quoted" (paren) ; dir';
    const spec = buildSandboxSpec({
      filesystem: {
        defaultWrite: "deny",
        writableRoots: [trickyPath],
      },
    });

    const args = buildSeatbeltArgs(spec);
    expect(args[0]).toBe("-p");
    expect(args[1]).not.toContain(trickyPath);
    expect(args).toContain(`-DWRITABLE_0=${canonicalizeRoot(trickyPath)}`);
  });
});

describe("wrapLauncher", () => {
  test("enforces fail-closed vs best-effort and pre-creates ensureWritableRoots before bwrap", () => {
    const base = makeTempDir();
    const agentsTree = join(base, ".letta", "agents");
    const worktrees = join(agentsTree, "self", "memory-worktrees");
    const existingFile = join(base, "git-file");
    writeFileSync(existingFile, "gitdir: /tmp/git\n");

    const failClosedSpec = buildSandboxSpec({
      enforcement: "fail-closed",
      filesystem: {
        defaultWrite: "deny",
        deniedRoots: [agentsTree],
        writableRoots: [worktrees],
        ensureWritableRoots: [worktrees, existingFile],
      },
    });
    const unavailable: SandboxAvailability = {
      backend: null,
      reason: "no backend",
    };

    expect(() =>
      wrapLauncher(["/bin/true"], failClosedSpec, unavailable, {
        context: "test sandbox",
      }),
    ).toThrow("test sandbox requires a kernel sandbox backend (no backend).");
    expect(existsSync(worktrees)).toBe(false);

    const bestEffortSpec = buildSandboxSpec({
      enforcement: "best-effort",
      filesystem: { defaultWrite: "deny" },
    });
    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        wrapLauncher(["/bin/true"], bestEffortSpec, unavailable, {
          context: "subagent",
        }),
      ).toBeNull();
      expect(
        wrapLauncher(["/bin/true"], bestEffortSpec, unavailable, {
          context: "subagent",
        }),
      ).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }

    const wrapped = wrapLauncher(["/bin/true"], failClosedSpec, {
      backend: "bwrap",
      bwrapPath: "/custom/bwrap",
      reason: "ok",
    });
    expect(existsSync(worktrees)).toBe(true);
    expect(wrapped?.[0]).toBe("/custom/bwrap");
    expect(wrapped).toContain("--tmpfs");
    expect(wrapped).toContain("--remount-ro");
    expect(wrapped?.slice(-2)).toEqual(["--", "/bin/true"]);
  });

  test("rejects empty launcher under fail-closed and returns null under best-effort", () => {
    const avail: SandboxAvailability = { backend: "seatbelt", reason: "ok" };
    expect(() =>
      wrapLauncher([], buildSandboxSpec({ enforcement: "fail-closed" }), avail),
    ).toThrow("requires a non-empty launcher");
    expect(
      wrapLauncher([], buildSandboxSpec({ enforcement: "best-effort" }), avail),
    ).toBeNull();
  });
});

function createBoundaryFixture() {
  return createSandboxBoundaryFixture(makeTempDir);
}

function runInSandbox(
  spec: SandboxSpec,
  availability: SandboxAvailability,
  script: string,
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const wrapped = wrapLauncher(["/bin/sh", "-c", script], spec, availability);
  if (!wrapped) {
    throw new Error("Expected sandbox wrapper to return command argv");
  }
  const [command, ...args] = wrapped;
  return spawnSync(command as string, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: 15_000,
  });
}

describe("real-OS sandbox boundary enforcement", () => {
  test("fails hard if LETTA_REQUIRE_OS_SANDBOX_TESTS=1 and backend is unavailable", async () => {
    const availability = await detectSandboxBackend();
    if (process.env.LETTA_REQUIRE_OS_SANDBOX_TESTS === "1") {
      expect(availability.backend).not.toBeNull();
    } else {
      expect(["bwrap", "seatbelt", null]).toContain(availability.backend);
    }
  });

  test.skipIf(process.platform !== "linux")(
    "bwrap only creates missing mount points inside writable workspace roots",
    async () => {
      const availability = await requireOsSandboxBackend();
      if (!availability) return;
      const base = makeTempDir();
      const work = join(base, "work");
      const policy = join(work, "policy");
      mkdirSync(policy, { recursive: true });
      const spec = buildSandboxSpec({
        filesystem: {
          defaultWrite: "deny",
          writableRoots: [work],
          readonlyRoots: [policy],
        },
      });
      spec.fileBlocker = join(base, "blocker");
      writeFileSync(spec.fileBlocker, "", { mode: 0 });
      spec.blockedPaths = [
        join(base, "outside"),
        join(work, "new/secret"),
        join(policy, "missing"),
      ];
      const result = runInSandbox(
        spec,
        availability,
        [
          "echo blocked > ../outside && exit 1",
          "echo blocked > policy/missing && exit 2",
          "echo blocked > new/secret && exit 3",
          "mv new renamed && exit 4",
          "echo ok > new/notes",
        ].join("; "),
        { cwd: work },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(base, "outside"))).toBe(false);
      expect(existsSync(join(policy, "missing"))).toBe(false);
      expect(readFileSync(join(work, "new/notes"), "utf8")).toBe("ok\n");
    },
  );

  test("memory-write isolates sibling agents, transcripts, workspace, and ~/.letta while allowing worktree and scratch writes", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createBoundaryFixture();
    const spec = buildSandboxProfileSpec({
      profile: "memory-write",
      memoryRoots: [fx.selfWorktree, fx.selfMemoryGit],
      scratchDir: fx.scratchDir,
      agentIds: ["agent-self"],
      env: fx.env,
      homeDir: fx.home,
    });

    const victimRead = runInSandbox(
      spec,
      availability,
      `cat "${fx.victimSecret}"`,
      { env: fx.env },
    );
    expect(victimRead.status).not.toBe(0);
    expect(victimRead.stdout).not.toContain("victim-secret");

    const victimList = runInSandbox(
      spec,
      availability,
      `ls "${fx.victimMemory}"`,
      { env: fx.env },
    );
    expect(victimList.status).not.toBe(0);

    const victimStat = runInSandbox(
      spec,
      availability,
      `test -e "${fx.victimSecret}"`,
      { env: fx.env },
    );
    expect(victimStat.status).not.toBe(0);

    const symlinkRead = runInSandbox(
      spec,
      availability,
      `cat "${fx.workspaceSymlinkEscape}"`,
      { env: fx.env },
    );
    expect(symlinkRead.status).not.toBe(0);

    const workspaceRead = runInSandbox(
      spec,
      availability,
      `cat "${fx.workspaceFile}"`,
      { env: fx.env },
    );
    expect(workspaceRead.status).toBe(0);
    expect(workspaceRead.stdout.trim()).toBe("workspace-data");

    const workspaceWrite = runInSandbox(
      spec,
      availability,
      `echo bad > "${join(fx.workspaceRoot, "blocked.txt")}"`,
      { env: fx.env },
    );
    expect(workspaceWrite.status).not.toBe(0);

    const settingsWrite = runInSandbox(
      spec,
      availability,
      `echo bad > "${fx.settingsFile}"`,
      { env: fx.env },
    );
    expect(settingsWrite.status).not.toBe(0);

    const ownTranscriptRead = runInSandbox(
      spec,
      availability,
      `cat "${fx.selfTranscriptSlice}"`,
      { env: fx.env },
    );
    expect(ownTranscriptRead.status).toBe(0);
    expect(ownTranscriptRead.stdout).toContain('"slice":1');

    const victimTranscriptRead = runInSandbox(
      spec,
      availability,
      `cat "${fx.victimTranscript}"`,
      { env: fx.env },
    );
    expect(victimTranscriptRead.status).not.toBe(0);

    const carvedWrites = runInSandbox(
      spec,
      availability,
      `echo ok > "${join(fx.selfWorktree, "note.md")}" && echo git > "${join(fx.selfMemoryGit, "marker")}" && echo tmp > "${join(fx.scratchDir, "scratch.txt")}"`,
      { env: fx.env },
    );
    expect(carvedWrites.status).toBe(0);
    expect(readFileSync(join(fx.selfWorktree, "note.md"), "utf8").trim()).toBe(
      "ok",
    );
    expect(readFileSync(join(fx.selfMemoryGit, "marker"), "utf8").trim()).toBe(
      "git",
    );
    expect(
      readFileSync(join(fx.scratchDir, "scratch.txt"), "utf8").trim(),
    ).toBe("tmp");

    const nonCarvedMemoryWrite = runInSandbox(
      spec,
      availability,
      `echo nope > "${join(fx.selfMemory, "blocked.md")}"`,
      { env: fx.env },
    );
    expect(nonCarvedMemoryWrite.status).not.toBe(0);
    expect(existsSync(fx.missingMemfs)).toBe(false);
  });

  test("read-only allows reading own memory and workspace while blocking all writes and sibling reads", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createBoundaryFixture();
    const spec = buildSandboxProfileSpec({
      profile: "read-only",
      memoryRoots: [fx.selfMemory],
      scratchDir: fx.scratchDir,
      agentIds: ["agent-self"],
      env: fx.env,
      homeDir: fx.home,
    });

    const allowedReads = runInSandbox(
      spec,
      availability,
      `cat "${join(fx.selfMemory, "fact.md")}" && cat "${fx.workspaceFile}"`,
      { env: fx.env },
    );
    expect(allowedReads.status).toBe(0);
    expect(allowedReads.stdout).toContain("self-fact");
    expect(allowedReads.stdout).toContain("workspace-data");

    for (const target of [
      join(fx.selfMemory, "nope.md"),
      join(fx.workspaceRoot, "nope.txt"),
      fx.settingsFile,
    ]) {
      const write = runInSandbox(spec, availability, `echo x > "${target}"`, {
        env: fx.env,
      });
      expect(write.status).not.toBe(0);
    }

    expect(
      runInSandbox(spec, availability, `cat "${fx.victimSecret}"`, {
        env: fx.env,
      }).status,
    ).not.toBe(0);
    expect(
      runInSandbox(spec, availability, `cat "${fx.victimTranscript}"`, {
        env: fx.env,
      }).status,
    ).not.toBe(0);
  });

  test("cross-agent works when cwd is inside $MEMORY_DIR while denying sibling memory and transcripts", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createBoundaryFixture();
    const spec = buildSandboxProfileSpec({
      profile: "cross-agent",
      selfRoots: [fx.selfMemory],
      agentIds: ["agent-self"],
      env: fx.env,
      homeDir: fx.home,
    });

    const cwdRun = runInSandbox(
      spec,
      availability,
      `pwd && echo hi > ok.md && echo ws > "${join(fx.workspaceRoot, "ws.txt")}"`,
      { cwd: fx.selfMemory, env: fx.env },
    );
    expect(cwdRun.status).toBe(0);
    expect(readFileSync(join(fx.selfMemory, "ok.md"), "utf8").trim()).toBe(
      "hi",
    );
    expect(readFileSync(join(fx.workspaceRoot, "ws.txt"), "utf8").trim()).toBe(
      "ws",
    );

    expect(
      runInSandbox(spec, availability, `cat "${fx.victimSecret}"`, {
        cwd: fx.selfMemory,
        env: fx.env,
      }).status,
    ).not.toBe(0);
    expect(
      runInSandbox(spec, availability, `cat "${fx.victimTranscript}"`, {
        cwd: fx.selfMemory,
        env: fx.env,
      }).status,
    ).not.toBe(0);
  });

  test("workspace blocks sibling workspaces and cross-agent trees and preserves process-group SIGINT", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createBoundaryFixture();
    const spec = buildSandboxProfileSpec({
      profile: "workspace",
      root: fx.workspaceRoot,
      isolationRoot: fx.isolationRoot,
      env: fx.env,
      homeDir: fx.home,
    });

    const writeInside = runInSandbox(
      spec,
      availability,
      `echo ok > "${join(fx.workspaceRoot, "created.txt")}"`,
      { cwd: fx.workspaceRoot, env: fx.env },
    );
    expect(writeInside.status).toBe(0);
    expect(
      readFileSync(join(fx.workspaceRoot, "created.txt"), "utf8").trim(),
    ).toBe("ok");

    for (const blockedCmd of [
      `echo no > "${join(fx.home, "escape.txt")}"`,
      `cat "${fx.siblingWorkspaceSecret}"`,
      `cat "${fx.victimSecret}"`,
      `cat "${fx.victimTranscript}"`,
      `cat "${fx.workspaceSymlinkEscape}"`,
    ]) {
      expect(
        runInSandbox(spec, availability, blockedCmd, {
          cwd: fx.workspaceRoot,
          env: fx.env,
        }).status,
      ).not.toBe(0);
    }

    const wrapped = wrapLauncher(
      [
        process.execPath,
        "-e",
        'process.on("SIGINT", () => process.exit(130)); console.log("ready"); setInterval(() => {}, 10000);',
      ],
      spec,
      availability,
    );
    expect(wrapped).not.toBeNull();
    const [cmd, ...args] = wrapped as string[];
    const child = spawn(cmd as string, args, {
      cwd: fx.workspaceRoot,
      env: fx.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () => rejectReady(new Error("Timed out waiting for child output")),
        5000,
      );
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("ready")) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectReady(err);
      });
    });

    expect(child.pid).toBeDefined();
    process.kill(-(child.pid as number), "SIGINT");

    const exitResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        try {
          process.kill(-(child.pid as number), "SIGKILL");
        } catch {}
        rejectExit(new Error("Child ignored process-group SIGINT"));
      }, 5000);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
    });

    expect(exitResult.code !== 0 || exitResult.signal !== null).toBe(true);
  });

  test("pre-created ensureWritableRoots persist writes while direct writes to denied tree fail and PID namespace isolates host PPID", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createBoundaryFixture();
    rmSync(fx.selfWorktreesRoot, { recursive: true, force: true });
    expect(existsSync(fx.selfWorktreesRoot)).toBe(false);

    const spec = buildSandboxProfileSpec({
      profile: "memory-write",
      memoryRoots: [fx.selfMemory, fx.selfWorktreesRoot],
      scratchDir: fx.scratchDir,
      agentIds: ["agent-self"],
      env: fx.env,
      homeDir: fx.home,
    });

    const writePersisted = runInSandbox(
      spec,
      availability,
      `echo persisted > "${join(fx.selfWorktreesRoot, "persisted.txt")}"`,
      { env: fx.env },
    );
    expect(writePersisted.status).toBe(0);
    expect(
      readFileSync(join(fx.selfWorktreesRoot, "persisted.txt"), "utf8").trim(),
    ).toBe("persisted");

    const deniedDirWrite = runInSandbox(
      spec,
      availability,
      `mkdir -p "${join(fx.agentsTree, "fake")}"`,
      { env: fx.env },
    );
    expect(deniedDirWrite.status).not.toBe(0);

    if (availability.backend === "bwrap") {
      const procCheck = runInSandbox(
        spec,
        availability,
        `cat /proc/${process.pid}/environ 2>/dev/null || kill -0 ${process.pid} 2>/dev/null`,
        { env: fx.env },
      );
      expect(procCheck.status).not.toBe(0);
    }
  });

  test("fresh localBackendStorageDir and explicit LETTA_TRANSCRIPT_ROOT are pre-created writable without ghost memfs", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const fx = createBoundaryFixture();
    const freshLocal = join(fx.home, "fresh-local-backend");
    const freshTranscripts = join(fx.home, "fresh-transcripts");
    const env: NodeJS.ProcessEnv = {
      ...fx.env,
      LETTA_LOCAL_BACKEND_DIR: freshLocal,
      LETTA_TRANSCRIPT_ROOT: freshTranscripts,
    };

    const readOnlyLocalSpec = buildSandboxProfileSpec({
      profile: "read-only",
      scratchDir: fx.scratchDir,
      backendMode: "local",
      localBackendStorageDir: freshLocal,
      env,
      homeDir: fx.home,
    });
    const localWrite = runInSandbox(
      readOnlyLocalSpec,
      availability,
      `echo ok > "${join(freshLocal, "state.json")}"`,
      { env },
    );
    expect(localWrite.status).toBe(0);
    expect(readFileSync(join(freshLocal, "state.json"), "utf8").trim()).toBe(
      "ok",
    );
    expect(existsSync(join(freshLocal, "memfs"))).toBe(false);

    const compatMemorySpec = buildSandboxProfileSpec({
      profile: "memory-write",
      memoryRoots: [fx.selfMemory],
      scratchDir: fx.scratchDir,
      allowExplicitTranscriptRootWrite: true,
      env,
      homeDir: fx.home,
    });
    const transcriptWrite = runInSandbox(
      compatMemorySpec,
      availability,
      `echo tx > "${join(freshTranscripts, "run.jsonl")}"`,
      { env },
    );
    expect(transcriptWrite.status).toBe(0);
    expect(
      readFileSync(join(freshTranscripts, "run.jsonl"), "utf8").trim(),
    ).toBe("tx");
  });
});
