import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { getCrossAgentDeniedRoots } from "@/permissions/memory-perimeter";
import {
  getCommandPolicyPath,
  updateCommandPolicy,
} from "@/permissions/org-command-policy";
import { buildSandboxProfileSpec } from "@/permissions/sandbox-profiles";
import { runWithRuntimeContext } from "@/runtime-context";
import {
  detectSandboxBackend,
  resetSandboxAvailabilityCache,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { SANDBOX_EXEC_PATH } from "@/sandbox/seatbelt";
import { canonicalizeRoot, SANDBOX_ENV_VAR } from "@/sandbox/spec";
import { wrapLauncher } from "@/sandbox/wrap";
import {
  createSandboxBoundaryFixture,
  createTempDirTracker,
  getSeatbeltDefineValues,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";
import { bash } from "@/tools/impl/bash";
import { exec_command } from "@/tools/impl/exec-command";
import { applyShellSandbox } from "@/tools/impl/shell-sandbox";

const SEATBELT: SandboxAvailability = { backend: "seatbelt", reason: "test" };
const BWRAP: SandboxAvailability = {
  backend: "bwrap",
  bwrapPath: "/usr/bin/bwrap",
  reason: "test",
};
const NO_BACKEND: SandboxAvailability = { backend: null, reason: "test" };
const LAUNCHER = ["/bin/zsh", "-c", "echo hi"];
const REPO_CWD = process.cwd();

test("no-op when no per-command runtime sandbox is active", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "shell-sandbox-nopolicy-"));
  const previous = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = configDir;
  try {
    const plain = await applyShellSandbox(
      LAUNCHER,
      REPO_CWD,
      {},
      {
        availability: SEATBELT,
      },
    );
    expect(plain.backend).toBeNull();
    expect(plain.launcher).toBe(LAUNCHER);

    const interactiveWithEnv = await applyShellSandbox(
      LAUNCHER,
      REPO_CWD,
      { LETTA_FS_SANDBOX: "1", MEMORY_DIR: "/tmp/x/memory" },
      { availability: SEATBELT },
    );
    expect(interactiveWithEnv.backend).toBeNull();
    expect(interactiveWithEnv.launcher).toBe(LAUNCHER);
  } finally {
    if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previous;
    rmSync(configDir, { recursive: true, force: true });
  }
});

test("runtime workspace sandbox is fail-closed, composes cross-agent denies, and ignores LETTA_FS_SANDBOX=0", async () => {
  const base = mkdtempSync(join(tmpdir(), "shell-workspace-sandbox-"));
  const isolationRoot = join(base, "runs");
  const root = join(isolationRoot, "run-a");
  mkdirSync(root, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: base,
    LETTA_FS_SANDBOX: "0",
  };
  try {
    const result = await runWithRuntimeContext(
      { workspaceSandbox: { root, isolationRoot } },
      () => applyShellSandbox(LAUNCHER, root, env, { availability: SEATBELT }),
    );
    expect(result.backend).toBe("seatbelt");
    expect(result.launcher[0]).toBe(SANDBOX_EXEC_PATH);
    expect(result.env[SANDBOX_ENV_VAR]).toBe("seatbelt");

    const denied = getSeatbeltDefineValues(result.launcher, "-DDENIED_");
    expect(denied).toContain(canonicalizeRoot(isolationRoot));
    for (const crossAgentDenied of getCrossAgentDeniedRoots({
      env,
      homeDir: base,
    })) {
      expect(denied).toContain(crossAgentDenied);
    }
    expect(getSeatbeltDefineValues(result.launcher, "-DWRITABLE_")).toEqual([
      canonicalizeRoot(root),
    ]);
    expect(getSeatbeltDefineValues(result.launcher, "-DBASEWRITABLE_")).toEqual(
      [],
    );
    expect(getSeatbeltDefineValues(result.launcher, "-DREADONLY_")).toEqual([]);
    expect(result.launcher[2]).toContain('(deny file-write* (subpath "/"))');
    expect(result.launcher[2]).not.toContain("(deny signal)");
    expect(result.launcher[2]).not.toContain("(deny process-info*)");

    const bwrapResult = await runWithRuntimeContext(
      { workspaceSandbox: { root, isolationRoot } },
      () =>
        applyShellSandbox(LAUNCHER, root, env, {
          availability: BWRAP,
        }),
    );
    expect(bwrapResult.backend).toBe("bwrap");
    expect(bwrapResult.launcher).toContain("--unshare-user");
    expect(bwrapResult.launcher).toContain("--die-with-parent");
    expect(bwrapResult.launcher).toContain("--ro-bind");
    expect(bwrapResult.launcher).not.toContain("--unshare-pid");
    expect(bwrapResult.launcher).not.toContain("--new-session");

    await expect(
      runWithRuntimeContext({ workspaceSandbox: { root, isolationRoot } }, () =>
        applyShellSandbox(LAUNCHER, root, env, { availability: NO_BACKEND }),
      ),
    ).rejects.toThrow("requires a kernel sandbox backend");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "Bash and exec_command share workspace sandbox refusals and pass the same PATH and policy to the launcher",
  async () => {
    const base = mkdtempSync(join(tmpdir(), "shell-workspace-probe-"));
    const root = join(base, "run");
    mkdirSync(root);
    const file = join(base, "bwrap");
    const path = process.env.PATH;
    const run = () =>
      runWithRuntimeContext(
        {
          workingDirectory: root,
          workspaceSandbox: { root, isolationRoot: base },
        },
        () => {
          const command = 'echo "$LETTA_SANDBOX" > "$WRAP_LOG.ran"';
          return Promise.allSettled([
            bash({ command, variableEnv: { WRAP_LOG: join(root, "bash") } }),
            exec_command({
              cmd: command,
              variableEnv: { WRAP_LOG: join(root, "exec") },
            }),
          ]);
        },
      );
    try {
      process.env.PATH = base + ":" + (path ?? "");
      await writeFile(
        file,
        `#!/bin/sh
if [ "$1" = --version ]; then echo version >> "$0.probes"; exit 0; fi
if [ "$1" = --unshare-user ] && [ "$2" = --unshare-pid ] && [ "$8" = /bin/true ]; then echo userns >> "$0.probes"; [ -f "$0.ready" ]; exit $?; fi
printf 'PATH=%s\\n' "$PATH" > "$WRAP_LOG"
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do printf '%s\\n' "$1"; shift; done >> "$WRAP_LOG"
[ "$1" = -- ] || exit 1
shift
exec "$@"
`,
        { mode: 0o755 },
      );
      const refused: PromiseRejectedResult = {
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("user namespaces are unavailable"),
        }),
      };
      expect(await run()).toEqual([refused, refused]);
      expect(await readdir(root)).toEqual([]);
      expect(await readFile(file + ".probes", "utf8")).toBe(
        "version\nuserns\n",
      );
      await writeFile(file + ".ready", "");
      expect((await detectSandboxBackend({ force: true })).backend).toBe(
        "bwrap",
      );
      expect((await run()).map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      const launch = await readFile(join(root, "bash"), "utf8");
      expect(await readFile(join(root, "exec"), "utf8")).toBe(launch);
      expect(launch).toContain(`--tmpfs\n${canonicalizeRoot(base)}\n`);
      expect(launch).toContain(`--bind-try\n${canonicalizeRoot(root)}\n`);
      expect(launch).toContain(`--remount-ro\n${canonicalizeRoot(base)}\n`);
      expect(launch).not.toContain("--unshare-pid\n");
      expect(launch).not.toContain("--new-session\n");
      for (const tool of ["bash", "exec"])
        expect(await readFile(join(root, tool + ".ran"), "utf8")).toBe(
          "bwrap\n",
        );
      expect(await readFile(file + ".probes", "utf8")).toBe(
        "version\nuserns\n".repeat(2),
      );
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      resetSandboxAvailabilityCache();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test("headless mode enables best-effort process-only PID isolation without setting LETTA_SANDBOX or --die-with-parent", async () => {
  const bwrapResult = await runWithRuntimeContext(
    { sessionSource: "headless" },
    () => applyShellSandbox(LAUNCHER, REPO_CWD, {}, { availability: BWRAP }),
  );
  expect(bwrapResult.backend).toBe("bwrap");
  expect(bwrapResult.launcher).toContain("--unshare-user");
  expect(bwrapResult.launcher).toContain("--unshare-pid");
  expect(bwrapResult.launcher).not.toContain("--new-session");
  expect(bwrapResult.launcher).not.toContain("--die-with-parent");
  expect(bwrapResult.launcher).toContain("--dev-bind");
  expect(bwrapResult.launcher).not.toContain("--dev");
  expect(bwrapResult.launcher).toContain("--proc");
  expect(bwrapResult.env[SANDBOX_ENV_VAR]).toBeUndefined();

  const seatbeltResult = await runWithRuntimeContext(
    { sessionSource: "headless" },
    () => applyShellSandbox(LAUNCHER, REPO_CWD, {}, { availability: SEATBELT }),
  );
  expect(seatbeltResult.backend).toBe("seatbelt");
  expect(seatbeltResult.launcher[0]).toBe(SANDBOX_EXEC_PATH);
  expect(seatbeltResult.launcher[2]).toContain("(deny signal)");
  expect(seatbeltResult.launcher[2]).toContain(
    "(allow signal (target same-sandbox))",
  );
  expect(seatbeltResult.launcher[2]).toContain("(deny process-info*)");
  expect(seatbeltResult.launcher[2]).not.toContain(
    '(deny file-write* (subpath "/"))',
  );
  expect(seatbeltResult.env[SANDBOX_ENV_VAR]).toBeUndefined();

  const noBackend = await runWithRuntimeContext(
    { sessionSource: "headless" },
    () =>
      applyShellSandbox(LAUNCHER, REPO_CWD, {}, { availability: NO_BACKEND }),
  );
  expect(noBackend.backend).toBeNull();
  expect(noBackend.launcher).toBe(LAUNCHER);

  const optedOut = await runWithRuntimeContext(
    { sessionSource: "headless" },
    () =>
      applyShellSandbox(
        LAUNCHER,
        REPO_CWD,
        { LETTA_SHELL_PID_ISOLATION: "0" },
        { availability: BWRAP },
      ),
  );
  expect(optedOut.backend).toBeNull();
  expect(optedOut.launcher).toBe(LAUNCHER);

  const skippedForRipgrep = await runWithRuntimeContext(
    { sessionSource: "headless" },
    () =>
      applyShellSandbox(
        LAUNCHER,
        REPO_CWD,
        {},
        { availability: BWRAP, skipProcessIsolation: true },
      ),
  );
  expect(skippedForRipgrep.backend).toBeNull();
  expect(skippedForRipgrep.launcher).toBe(LAUNCHER);

  for (const source of ["interactive-cli", "listen"] as const) {
    const nonHeadless = await runWithRuntimeContext(
      { sessionSource: source },
      () => applyShellSandbox(LAUNCHER, REPO_CWD, {}, { availability: BWRAP }),
    );
    expect(nonHeadless.backend).toBeNull();
    expect(nonHeadless.launcher).toBe(LAUNCHER);
  }
});

test("real-OS headless Bash and exec_command cannot signal host bystanders and preserve SIGTERM grace cleanup", async () => {
  const availability = await requireOsSandboxBackend();
  if (!availability) return;

  const bystander = spawn(process.execPath, [
    "-e",
    "setInterval(() => {}, 10000);",
  ]);
  const bystanderPid = bystander.pid;
  expect(bystanderPid).toBeDefined();

  const probeCmd = `if kill -TERM ${bystanderPid} 2>/dev/null; then echo KILLED; else echo BLOCKED; fi; echo "SANDBOX=\${LETTA_SANDBOX:-unset}"`;

  const tempDir = mkdtempSync(join(tmpdir(), "headless-pid-grace-"));
  const readyFile = join(tempDir, "ready");
  const cleanedFile = join(tempDir, "cleaned");
  const graceScript = join(tempDir, "grace.js");
  writeFileSync(
    graceScript,
    [
      'const fs = require("node:fs");',
      'process.on("SIGTERM", () => {',
      "  setTimeout(() => {",
      `    fs.writeFileSync(${JSON.stringify(cleanedFile)}, "ok");`,
      "    process.exit(0);",
      "  }, 400);",
      "});",
      `fs.writeFileSync(${JSON.stringify(readyFile)}, "1");`,
      "setInterval(() => {}, 10000);",
    ].join("\n"),
  );

  try {
    const [bashResult, execPipeResult] = await runWithRuntimeContext(
      { sessionSource: "headless", workingDirectory: REPO_CWD },
      () =>
        Promise.all([
          bash({ command: probeCmd }),
          exec_command({ cmd: probeCmd, tty: false, yield_time_ms: 5000 }),
        ]),
    );

    expect(bashResult.status).toBe("success");
    expect(bashResult.content[0]?.text).toContain("BLOCKED");
    expect(bashResult.content[0]?.text).not.toContain("KILLED");
    expect(bashResult.content[0]?.text).toContain("SANDBOX=unset");

    expect(execPipeResult.output).toContain("BLOCKED");
    expect(execPipeResult.output).not.toContain("KILLED");
    expect(execPipeResult.output).toContain("SANDBOX=unset");

    expect(bystander.exitCode).toBeNull();

    const ac = new AbortController();
    const gracePromise = runWithRuntimeContext(
      { sessionSource: "headless", workingDirectory: REPO_CWD },
      () =>
        bash({
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(graceScript)} >/dev/null 2>&1 & wait`,
          signal: ac.signal,
        }),
    );
    const deadline = Date.now() + 5000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    expect(existsSync(readyFile)).toBe(true);
    ac.abort();
    const abortResult = await gracePromise;
    expect(abortResult.status).toBe("error");
    expect(existsSync(cleanedFile)).toBe(true);
  } finally {
    bystander.kill("SIGKILL");
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "real-OS nested headless Bash inside outer memory-write bwrap preserves outer filesystem bounds and isolates PID when nested userns is allowed",
  async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability || availability.backend !== "bwrap") return;

    const { makeTempDir, cleanup } = createTempDirTracker(
      "nested-pid-isolation-",
    );
    try {
      const fx = createSandboxBoundaryFixture(makeTempDir, {
        prefix: "nested-pid-fx-",
      });
      const probePath = join(fx.base, "nested-probe.ts");
      const bashModuleUrl = pathToFileURL(
        join(import.meta.dir, "bash.ts"),
      ).href;
      const availabilityUrl = pathToFileURL(
        join(import.meta.dir, "..", "..", "sandbox", "availability.ts"),
      ).href;
      const runtimeContextUrl = pathToFileURL(
        join(import.meta.dir, "..", "..", "runtime-context.ts"),
      ).href;

      writeFileSync(
        probePath,
        [
          'import { readlinkSync } from "node:fs";',
          `import { detectSandboxBackend } from ${JSON.stringify(availabilityUrl)};`,
          `import { runWithRuntimeContext } from ${JSON.stringify(runtimeContextUrl)};`,
          `import { bash } from ${JSON.stringify(bashModuleUrl)};`,
          "const outerPidNs = readlinkSync('/proc/self/ns/pid');",
          "const innerAvailability = await detectSandboxBackend({ force: true });",
          `const cmd = [`,
          `  'echo "INNER_NS=$(readlink /proc/self/ns/pid)"',`,
          `  'if cat ${JSON.stringify(fx.victimSecret)} 2>/dev/null; then echo VICTIM_READ_OK; else echo VICTIM_READ_BLOCKED; fi',`,
          `  'if touch ${JSON.stringify(join(fx.workspaceRoot, "blocked.txt"))} 2>/dev/null; then echo WS_WRITE_OK; else echo WS_WRITE_BLOCKED; fi',`,
          `  'if touch ${JSON.stringify(join(fx.selfMemory, "nested-ok.txt"))} 2>/dev/null; then echo MEM_WRITE_OK; else echo MEM_WRITE_BLOCKED; fi',`,
          `].join('; ');`,
          `const res = await runWithRuntimeContext({ sessionSource: "headless", workingDirectory: ${JSON.stringify(fx.workspaceRoot)} }, () => bash({ command: cmd }));`,
          "console.log(JSON.stringify({ outerPidNs, innerBackend: innerAvailability.backend, status: res.status, output: res.content[0]?.text ?? '' }));",
        ].join("\n"),
      );

      const spec = buildSandboxProfileSpec({
        profile: "memory-write",
        memoryRoots: [fx.selfMemory],
        scratchDir: fx.scratchDir,
        env: fx.env,
        homeDir: fx.home,
        enforcement: "fail-closed",
      });
      const wrapped = wrapLauncher(
        [process.execPath, probePath],
        spec,
        availability,
        { context: "nested-pid-test", chdir: fx.workspaceRoot },
      );
      if (!wrapped?.[0]) {
        throw new Error("Expected wrapped launcher");
      }

      const result = spawnSync(wrapped[0], wrapped.slice(1), {
        cwd: fx.workspaceRoot,
        env: {
          ...fx.env,
          LETTA_SANDBOX: "bwrap",
          LETTA_SANDBOX_SCRATCH_DIR: fx.scratchDir,
          TMPDIR: fx.scratchDir,
        },
        encoding: "utf8",
        timeout: 20_000,
      });

      expect(result.status, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        outerPidNs: string;
        innerBackend: string | null;
        status: string;
        output: string;
      };
      expect(parsed.status).toBe("success");
      const innerNsMatch = parsed.output.match(/INNER_NS=(\S+)/);
      if (!innerNsMatch?.[1]) {
        throw new Error(`Missing INNER_NS in output: ${parsed.output}`);
      }
      if (parsed.innerBackend === "bwrap") {
        expect(innerNsMatch[1]).not.toBe(parsed.outerPidNs);
      } else {
        expect(innerNsMatch[1]).toBe(parsed.outerPidNs);
      }
      expect(parsed.output).toContain("VICTIM_READ_BLOCKED");
      expect(parsed.output).toContain("WS_WRITE_BLOCKED");
      expect(parsed.output).toContain("MEM_WRITE_OK");
    } finally {
      cleanup();
    }
  },
);

test("subcommand-only command policy wraps interactive shells and marks policy artifacts read-only", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "shell-sandbox-policy-"));
  const scratch = mkdtempSync(join(tmpdir(), "shell-sandbox-scratch-"));
  const previous = process.env.LETTA_CONFIG_DIR;
  const previousScratch = process.env.LETTA_SANDBOX_SCRATCH_DIR;
  process.env.LETTA_CONFIG_DIR = configDir;
  process.env.LETTA_SANDBOX_SCRATCH_DIR = scratch;
  try {
    await updateCommandPolicy([{ command: "git push", description: null }]);
    const seatbelt = await applyShellSandbox(
      LAUNCHER,
      REPO_CWD,
      {},
      {
        availability: SEATBELT,
      },
    );
    expect(seatbelt.backend).toBe("seatbelt");
    const readonly = getSeatbeltDefineValues(seatbelt.launcher, "-DREADONLY_");
    expect(readonly).toContain(canonicalizeRoot(join(configDir, "policy")));
    expect(readonly).toContain(
      canonicalizeRoot(join(configDir, "command-shims")),
    );
    expect(readonly).toContain(
      canonicalizeRoot(join(configDir, "codex-policy-home")),
    );
    expect(readonly).toContain(
      canonicalizeRoot(join(scratch, "command-shims")),
    );
    const noUnlink = getSeatbeltDefineValues(seatbelt.launcher, "-DNO_UNLINK_");
    expect(noUnlink).toContain(canonicalizeRoot(configDir));
    expect(seatbelt.launcher[2]).toContain("(deny file-write* (subpath");
    expect(seatbelt.launcher[2]).toContain("(deny file-write-unlink (literal");

    const bwrap = await applyShellSandbox(
      LAUNCHER,
      REPO_CWD,
      {},
      {
        availability: BWRAP,
      },
    );
    expect(bwrap.backend).toBe("bwrap");
    expect(bwrap.launcher).toContain("--ro-bind-try");
    expect(bwrap.launcher).toContain(
      canonicalizeRoot(join(configDir, "policy")),
    );
    expect(bwrap.launcher).toContain("--dev-bind");
  } finally {
    if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previous;
    if (previousScratch === undefined)
      delete process.env.LETTA_SANDBOX_SCRATCH_DIR;
    else process.env.LETTA_SANDBOX_SCRATCH_DIR = previousScratch;
    rmSync(configDir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "real bwrap refuses writes, unlinks, renames, and chmod of command policy artifacts",
  async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability || availability.backend !== "bwrap") return;

    const configDir = mkdtempSync(
      join(tmpdir(), "shell-sandbox-bwrap-policy-"),
    );
    const previous = process.env.LETTA_CONFIG_DIR;
    process.env.LETTA_CONFIG_DIR = configDir;
    try {
      await updateCommandPolicy([{ command: "git push", description: null }]);
      const policyFile = getCommandPolicyPath(configDir);
      const policyDir = join(configDir, "policy");
      const notesFile = join(configDir, "notes.txt");
      const original = await readFile(policyFile, "utf8");
      const probe = [
        `echo pwned > ${JSON.stringify(policyFile)}`,
        `rm -f ${JSON.stringify(policyFile)}`,
        `mv ${JSON.stringify(policyFile)} ${JSON.stringify(`${policyFile}.bak`)}`,
        `mv ${JSON.stringify(policyDir)} ${JSON.stringify(`${policyDir}.bak`)}`,
        `mv ${JSON.stringify(configDir)} ${JSON.stringify(`${configDir}.bak`)}`,
        `chmod 777 ${JSON.stringify(policyFile)}`,
        `echo pwned > ${JSON.stringify(join(configDir, "command-shims", "git"))}`,
        `echo ok > ${JSON.stringify(notesFile)}`,
      ].join("; ");
      const wrapped = await applyShellSandbox(
        ["/bin/sh", "-c", probe],
        configDir,
        { PATH: process.env.PATH },
      );
      expect(wrapped.backend).toBe("bwrap");
      const [file, ...args] = wrapped.launcher;
      if (!file) throw new Error("Missing launcher");
      spawnSync(file, args, { env: wrapped.env, encoding: "utf8" });
      expect(await readFile(policyFile, "utf8")).toBe(original);
      expect(existsSync(`${policyFile}.bak`)).toBe(false);
      expect(existsSync(`${policyDir}.bak`)).toBe(false);
      expect(existsSync(`${configDir}.bak`)).toBe(false);
      expect((await readFile(notesFile, "utf8")).trim()).toBe("ok");
    } finally {
      if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
      else process.env.LETTA_CONFIG_DIR = previous;
      rmSync(configDir, { recursive: true, force: true });
      rmSync(`${configDir}.bak`, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "real seatbelt refuses writes, unlinks, and renames of command policy artifacts and config dir",
  async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability || availability.backend !== "seatbelt") return;

    const configDir = mkdtempSync(
      join(tmpdir(), "shell-sandbox-seatbelt-policy-"),
    );
    const previous = process.env.LETTA_CONFIG_DIR;
    process.env.LETTA_CONFIG_DIR = configDir;
    try {
      await updateCommandPolicy([{ command: "git push", description: null }]);
      const policyFile = getCommandPolicyPath(configDir);
      const policyDir = join(configDir, "policy");
      const notesFile = join(configDir, "notes.txt");
      const original = await readFile(policyFile, "utf8");
      const probe = [
        `echo pwned > ${JSON.stringify(policyFile)}`,
        `rm -f ${JSON.stringify(policyFile)}`,
        `mv ${JSON.stringify(policyFile)} ${JSON.stringify(`${policyFile}.bak`)}`,
        `mv ${JSON.stringify(policyDir)} ${JSON.stringify(`${policyDir}.bak`)}`,
        `mv ${JSON.stringify(configDir)} ${JSON.stringify(`${configDir}.bak`)}`,
        `chmod 777 ${JSON.stringify(policyFile)}`,
        `echo pwned > ${JSON.stringify(join(configDir, "command-shims", "git"))}`,
        `echo ok > ${JSON.stringify(notesFile)}`,
      ].join("; ");
      const wrapped = await applyShellSandbox(
        ["/bin/sh", "-c", probe],
        configDir,
        { PATH: process.env.PATH },
      );
      expect(wrapped.backend).toBe("seatbelt");
      const [file, ...args] = wrapped.launcher;
      if (!file) throw new Error("Missing launcher");
      spawnSync(file, args, { env: wrapped.env, encoding: "utf8" });
      expect(await readFile(policyFile, "utf8")).toBe(original);
      expect(existsSync(`${policyFile}.bak`)).toBe(false);
      expect(existsSync(`${policyDir}.bak`)).toBe(false);
      expect(existsSync(`${configDir}.bak`)).toBe(false);
      expect((await readFile(notesFile, "utf8")).trim()).toBe("ok");
    } finally {
      if (previous === undefined) delete process.env.LETTA_CONFIG_DIR;
      else process.env.LETTA_CONFIG_DIR = previous;
      rmSync(configDir, { recursive: true, force: true });
      rmSync(`${configDir}.bak`, { recursive: true, force: true });
    }
  },
);
