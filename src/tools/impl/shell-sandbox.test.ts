import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getCrossAgentDeniedRoots } from "@/permissions/memory-perimeter";
import { runWithRuntimeContext } from "@/runtime-context";
import type { RuntimeExecutionSettings } from "@/runtime-execution-settings";
import {
  detectSandboxBackend,
  resetSandboxAvailabilityCache,
  resetSandboxUnavailableWarnings,
  type SandboxAvailability,
} from "@/sandbox/availability";
import { SANDBOX_EXEC_PATH } from "@/sandbox/seatbelt";
import { canonicalizeRoot, SANDBOX_ENV_VAR } from "@/sandbox/spec";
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

afterEach(() => {
  resetSandboxUnavailableWarnings();
});

function defineValuesByPrefix(args: string[], prefix: string): string[] {
  return args
    .filter((a) => a.startsWith(prefix))
    .map((a) => {
      const eq = a.indexOf("=");
      return eq === -1 ? "" : a.slice(eq + 1);
    });
}

function createReadOnlyExecutionSettings(
  overrides: Partial<RuntimeExecutionSettings> = {},
): RuntimeExecutionSettings {
  return {
    allowed_tools: [],
    disallowed_tools: [],
    disable_memory_guard: false,
    sandbox_profile: "read-only",
    ...overrides,
  };
}

test("no-op when no per-command runtime sandbox is active", async () => {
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

    const denied = defineValuesByPrefix(result.launcher, "-DDENIED_");
    expect(denied).toContain(canonicalizeRoot(isolationRoot));
    for (const crossAgentDenied of getCrossAgentDeniedRoots({
      env,
      homeDir: base,
    })) {
      expect(denied).toContain(crossAgentDenied);
    }
    expect(defineValuesByPrefix(result.launcher, "-DWRITABLE_")).toEqual([
      canonicalizeRoot(root),
    ]);
    expect(defineValuesByPrefix(result.launcher, "-DBASEWRITABLE_")).toEqual(
      [],
    );
    expect(defineValuesByPrefix(result.launcher, "-DREADONLY_")).toEqual([]);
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

test("listener sandbox_profile=read-only enforces per-command read-only with parent/self carves", async () => {
  const home = mkdtempSync(join(tmpdir(), "shell-readonly-sandbox-"));
  const parentAgentDir = join(home, ".letta", "agents", "agent-parent");
  const parentMemDir = join(parentAgentDir, "memory");
  const recallAgentDir = join(home, ".letta", "agents", "agent-recall");
  const extraTranscript = join(home, "custom-transcript.jsonl");
  mkdirSync(parentMemDir, { recursive: true });
  mkdirSync(recallAgentDir, { recursive: true });
  const env: NodeJS.ProcessEnv = { HOME: home };
  const executionSettings = createReadOnlyExecutionSettings({
    parent_agent_id: "agent-parent",
    memory_directory: parentMemDir,
    transcript_path: extraTranscript,
  });

  try {
    const result = await runWithRuntimeContext(
      { agentId: "agent-recall", executionSettings },
      () =>
        applyShellSandbox(LAUNCHER, REPO_CWD, env, { availability: SEATBELT }),
    );
    expect(result.backend).toBe("seatbelt");
    expect(result.env[SANDBOX_ENV_VAR]).toBe("seatbelt");
    expect(result.launcher[0]).toBe(SANDBOX_EXEC_PATH);
    expect(result.launcher[2]).toContain('(deny file-write* (subpath "/"))');
    expect(result.launcher[2]).not.toContain("(deny signal)");
    expect(result.launcher[2]).not.toContain("(deny process-info*)");
    expect(defineValuesByPrefix(result.launcher, "-DWRITABLE_")).toEqual([]);
    expect(defineValuesByPrefix(result.launcher, "-DBASEWRITABLE_")).toEqual(
      [],
    );

    const denied = defineValuesByPrefix(result.launcher, "-DDENIED_");
    for (const expectedDenied of getCrossAgentDeniedRoots({
      env,
      homeDir: home,
    })) {
      expect(denied).toContain(expectedDenied);
    }

    const readonly = defineValuesByPrefix(result.launcher, "-DREADONLY_");
    expect(readonly).toContain(canonicalizeRoot(parentAgentDir));
    expect(readonly).toContain(canonicalizeRoot(recallAgentDir));
    expect(readonly).toContain(
      canonicalizeRoot(join(home, ".letta", "transcripts", "agent-parent")),
    );
    expect(readonly).toContain(
      canonicalizeRoot(join(home, ".letta", "transcripts", "agent-recall")),
    );
    expect(readonly).toContain(canonicalizeRoot(extraTranscript));

    const bwrapResult = await runWithRuntimeContext(
      { agentId: "agent-recall", executionSettings },
      () =>
        applyShellSandbox(LAUNCHER, REPO_CWD, env, {
          availability: BWRAP,
        }),
    );
    expect(bwrapResult.backend).toBe("bwrap");
    expect(bwrapResult.launcher).toContain("--unshare-user");
    expect(bwrapResult.launcher).toContain("--ro-bind");
    expect(bwrapResult.launcher).not.toContain("--unshare-pid");
    expect(bwrapResult.launcher).not.toContain("--new-session");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("listener sandbox_profile=read-only respects LETTA_FS_SANDBOX=0, best-effort, strict, and nested guard", async () => {
  const executionSettings = createReadOnlyExecutionSettings({
    parent_agent_id: "agent-parent",
  });

  const disabled = await runWithRuntimeContext({ executionSettings }, () =>
    applyShellSandbox(
      LAUNCHER,
      REPO_CWD,
      { LETTA_FS_SANDBOX: "0" },
      { availability: SEATBELT },
    ),
  );
  expect(disabled.backend).toBeNull();
  expect(disabled.launcher).toBe(LAUNCHER);

  const nested = await runWithRuntimeContext({ executionSettings }, () =>
    applyShellSandbox(
      LAUNCHER,
      REPO_CWD,
      { [SANDBOX_ENV_VAR]: "seatbelt" },
      { availability: SEATBELT },
    ),
  );
  expect(nested.backend).toBeNull();
  expect(nested.launcher).toBe(LAUNCHER);

  const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const bestEffort = await runWithRuntimeContext({ executionSettings }, () =>
      applyShellSandbox(LAUNCHER, REPO_CWD, {}, { availability: NO_BACKEND }),
    );
    expect(bestEffort.backend).toBeNull();
    expect(bestEffort.launcher).toBe(LAUNCHER);
    expect(warnSpy).toHaveBeenCalledTimes(1);
  } finally {
    warnSpy.mockRestore();
  }

  await expect(
    runWithRuntimeContext({ executionSettings }, () =>
      applyShellSandbox(
        LAUNCHER,
        REPO_CWD,
        { LETTA_FS_SANDBOX: "strict" },
        { availability: NO_BACKEND },
      ),
    ),
  ).rejects.toThrow("requires a kernel sandbox backend");
});

test("workspaceSandbox takes priority over executionSettings.sandbox_profile", async () => {
  const base = mkdtempSync(join(tmpdir(), "shell-priority-sandbox-"));
  const isolationRoot = join(base, "runs");
  const root = join(isolationRoot, "run-a");
  mkdirSync(root, { recursive: true });
  const executionSettings = createReadOnlyExecutionSettings({
    parent_agent_id: "agent-parent",
  });
  try {
    const result = await runWithRuntimeContext(
      {
        workspaceSandbox: { root, isolationRoot },
        executionSettings,
      },
      () =>
        applyShellSandbox(
          LAUNCHER,
          root,
          { HOME: base, LETTA_FS_SANDBOX: "0" },
          { availability: SEATBELT },
        ),
    );
    expect(result.backend).toBe("seatbelt");
    expect(defineValuesByPrefix(result.launcher, "-DWRITABLE_")).toEqual([
      canonicalizeRoot(root),
    ]);
    expect(defineValuesByPrefix(result.launcher, "-DDENIED_")).toContain(
      canonicalizeRoot(isolationRoot),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
