import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  createMemoryConfinementLauncher,
  createSandboxLauncher,
} from "@/memory-confinement";
import {
  createMemoryConfinementLauncherWithAvailability,
  createSandboxLauncherWithAvailability,
} from "@/permissions/memory-confinement-launcher";
import { getLettaHomeRoot } from "@/permissions/memory-perimeter";
import { resetSandboxUnavailableWarnings } from "@/sandbox/availability";
import {
  canonicalizeRoot,
  SANDBOX_ENV_VAR,
  SANDBOX_READONLY_CONFIG_ENV,
  SANDBOX_READONLY_MEMORY_ENV,
  SANDBOX_SCRATCH_DIR_ENV,
} from "@/sandbox/spec";
import {
  createTempDirTracker,
  getSeatbeltDefineValues,
  getSeatbeltProfile,
  requireOsSandboxBackend,
} from "@/test-utils/sandbox-fixture";

const { makeTempDir, cleanup: cleanupTempDirs } = createTempDirTracker(
  "memory-confinement-",
);

afterEach(() => {
  resetSandboxUnavailableWarnings();
  cleanupTempDirs();
});

describe("createMemoryConfinementLauncherWithAvailability", () => {
  test("wraps a launcher with fail-closed Seatbelt policy, per-run scratch dir, and read-only ~/.letta", () => {
    const home = makeTempDir();
    const memoryDir = join(home, ".letta", "agents", "agent-self", "memory");
    const result = createMemoryConfinementLauncherWithAvailability(
      {
        launcher: [process.execPath, "letta.js", "app-server"],
        env: { HOME: home, MEMORY_DIR: memoryDir, PATH: "/usr/bin" },
      },
      { backend: "seatbelt", reason: "test" },
    );

    expect(result.backend).toBe("seatbelt");
    expect(result.launcher[0]).toBe("/usr/bin/sandbox-exec");
    expect(result.launcher).toContain(process.execPath);

    const writable = getSeatbeltDefineValues(result.launcher, "WRITABLE_");
    expect(writable).toContain(canonicalizeRoot(memoryDir));
    expect(writable).toContain(
      canonicalizeRoot(join(dirname(memoryDir), "memory-worktrees")),
    );

    const baseWritable = getSeatbeltDefineValues(
      result.launcher,
      "BASEWRITABLE_",
    );
    expect(result.scratchDir).toBeDefined();
    const scratchDir = result.scratchDir as string;
    expect(existsSync(scratchDir)).toBe(true);
    expect(baseWritable).toEqual([scratchDir]);
    expect(baseWritable).not.toContain(getLettaHomeRoot(home, { HOME: home }));
    expect(writable).not.toContain(getLettaHomeRoot(home, { HOME: home }));

    expect(result.env).toMatchObject({
      PATH: "/usr/bin",
      [SANDBOX_ENV_VAR]: "seatbelt",
      [SANDBOX_SCRATCH_DIR_ENV]: scratchDir,
      [SANDBOX_READONLY_CONFIG_ENV]: "1",
      TMPDIR: scratchDir,
      TMP: scratchDir,
      TEMP: scratchDir,
      LETTA_SCRATCHPAD: scratchDir,
    });

    expect(result.cleanup).toBeDefined();
    result.cleanup?.();
    expect(existsSync(scratchDir)).toBe(false);
    result.cleanup?.();
  });

  test("keeps explicit LETTA_LOCAL_BACKEND_DIR and LETTA_TRANSCRIPT_ROOT writable while masking memfs and keeping ~/.letta read-only", () => {
    const home = makeTempDir();
    const localBackendDir = join(home, "state", "local-backend");
    const transcriptRoot = join(home, "state", "transcripts");
    const memoryDir = join(localBackendDir, "memfs", "agent-self", "memory");
    const result = createMemoryConfinementLauncherWithAvailability(
      {
        launcher: ["node", "letta.js"],
        env: {
          HOME: home,
          MEMORY_DIR: memoryDir,
          LETTA_LOCAL_BACKEND_DIR: localBackendDir,
          LETTA_TRANSCRIPT_ROOT: transcriptRoot,
        },
      },
      { backend: "seatbelt", reason: "test" },
    );

    const baseWritable = getSeatbeltDefineValues(
      result.launcher,
      "BASEWRITABLE_",
    );
    const denied = getSeatbeltDefineValues(result.launcher, "DENIED_");
    const writable = getSeatbeltDefineValues(result.launcher, "WRITABLE_");
    const readonly = getSeatbeltDefineValues(result.launcher, "READONLY_");

    expect(baseWritable).toContain(result.scratchDir as string);
    expect(baseWritable).toContain(canonicalizeRoot(localBackendDir));
    expect(baseWritable).toContain(canonicalizeRoot(transcriptRoot));
    expect(baseWritable).not.toContain(getLettaHomeRoot(home, { HOME: home }));

    expect(denied).toContain(canonicalizeRoot(join(localBackendDir, "memfs")));
    expect(denied).not.toContain(canonicalizeRoot(transcriptRoot));
    expect(denied).toContain(
      canonicalizeRoot(join(home, ".letta", "transcripts")),
    );
    expect(readonly).toContain(
      canonicalizeRoot(join(localBackendDir, "memfs", "agent-self")),
    );
    expect(writable).toContain(canonicalizeRoot(memoryDir));
    expect(writable).toContain(
      canonicalizeRoot(
        join(localBackendDir, "memfs", "agent-self", "memory-worktrees"),
      ),
    );
    result.cleanup?.();
  });

  test("fails closed without a memory root", () => {
    const home = makeTempDir();
    expect(() =>
      createMemoryConfinementLauncherWithAvailability(
        { launcher: ["node", "letta.js"], env: { HOME: home } },
        { backend: "seatbelt", reason: "test" },
      ),
    ).toThrow("requires MEMORY_DIR or LETTA_MEMORY_DIR");
  });

  test("fails closed without a kernel sandbox backend and allocates no scratch dir", () => {
    const home = makeTempDir();
    const memoryDir = join(home, "state", "memory");
    expect(() =>
      createMemoryConfinementLauncherWithAvailability(
        {
          launcher: ["node", "letta.js"],
          env: { HOME: home, MEMORY_DIR: memoryDir },
        },
        { backend: null, reason: "unsupported host" },
      ),
    ).toThrow("Memory confinement is unavailable: unsupported host");
    expect(existsSync(join(home, ".letta", "tmp", "sandbox"))).toBe(false);
  });

  test("LETTA_FS_SANDBOX=0 does not disable createMemoryConfinementLauncherWithAvailability", () => {
    const home = makeTempDir();
    const memoryDir = join(home, ".letta", "agents", "agent-self", "memory");
    const prev = process.env.LETTA_FS_SANDBOX;
    process.env.LETTA_FS_SANDBOX = "0";
    try {
      const result = createMemoryConfinementLauncherWithAvailability(
        {
          launcher: ["node", "letta.js"],
          env: {
            HOME: home,
            MEMORY_DIR: memoryDir,
            LETTA_FS_SANDBOX: "0",
          },
        },
        { backend: "seatbelt", reason: "test" },
      );
      expect(result.backend).toBe("seatbelt");
      expect(result.launcher[0]).toBe("/usr/bin/sandbox-exec");
      expect(result.env[SANDBOX_ENV_VAR]).toBe("seatbelt");
      result.cleanup?.();
    } finally {
      if (prev === undefined) delete process.env.LETTA_FS_SANDBOX;
      else process.env.LETTA_FS_SANDBOX = prev;
    }
  });
});

describe("createSandboxLauncherWithAvailability", () => {
  test("memory-write profile honors parentMemoryRoots, readonlyRoots, harnessWritableRoots, caller scratchDir, and masks explicit LETTA_TRANSCRIPT_ROOT", () => {
    const home = makeTempDir();
    const parentMemory = join(
      home,
      ".letta",
      "agents",
      "agent-parent",
      "memory",
    );
    const extraReadonly = join(home, "shared-ro");
    const extraWritable = join(home, "harness-out");
    const customScratch = join(home, "caller-scratch");
    const transcriptRoot = join(home, "custom-transcripts");

    const result = createSandboxLauncherWithAvailability(
      {
        launcher: ["node", "letta.js"],
        env: {
          HOME: home,
          LETTA_TRANSCRIPT_ROOT: transcriptRoot,
          LETTA_FS_SANDBOX: "0",
        },
        profile: "memory-write",
        parentMemoryRoots: [parentMemory],
        readonlyRoots: [extraReadonly],
        harnessWritableRoots: [extraWritable],
        scratchDir: customScratch,
      },
      { backend: "seatbelt", reason: "test" },
    );

    expect(result.backend).toBe("seatbelt");
    expect(result.scratchDir).toBe(canonicalizeRoot(customScratch));
    expect(result.cleanup).toBeUndefined();
    expect(existsSync(customScratch)).toBe(true);
    expect(result.env[SANDBOX_SCRATCH_DIR_ENV]).toBe(
      canonicalizeRoot(customScratch),
    );
    expect(result.env[SANDBOX_READONLY_CONFIG_ENV]).toBe("1");

    const baseWritable = getSeatbeltDefineValues(
      result.launcher,
      "BASEWRITABLE_",
    );
    const denied = getSeatbeltDefineValues(result.launcher, "DENIED_");
    const readonly = getSeatbeltDefineValues(result.launcher, "READONLY_");
    const writable = getSeatbeltDefineValues(result.launcher, "WRITABLE_");

    expect(baseWritable).toContain(canonicalizeRoot(customScratch));
    expect(baseWritable).toContain(canonicalizeRoot(extraWritable));
    expect(baseWritable).not.toContain(canonicalizeRoot(transcriptRoot));
    expect(denied).toContain(canonicalizeRoot(transcriptRoot));
    expect(readonly).toContain(
      canonicalizeRoot(join(transcriptRoot, "agent-parent")),
    );
    expect(readonly).toContain(canonicalizeRoot(extraReadonly));
    expect(writable).toContain(canonicalizeRoot(parentMemory));
    expect(writable).toContain(
      canonicalizeRoot(join(dirname(parentMemory), "memory-worktrees")),
    );
  });

  test("read-only profile permits ephemeral launches without MEMORY_DIR, grants zero writable memory roots, and cleans up allocated scratchDir", () => {
    const home = makeTempDir();
    const parentMemory = join(
      home,
      ".letta",
      "agents",
      "agent-parent",
      "memory",
    );

    const ephemeral = createSandboxLauncherWithAvailability(
      {
        launcher: ["node", "letta.js"],
        env: { HOME: home },
        profile: "read-only",
      },
      { backend: "seatbelt", reason: "test" },
    );
    expect(ephemeral.backend).toBe("seatbelt");
    expect(ephemeral.scratchDir).toBeDefined();
    expect(existsSync(ephemeral.scratchDir as string)).toBe(true);
    expect(getSeatbeltDefineValues(ephemeral.launcher, "WRITABLE_")).toEqual(
      [],
    );
    expect(ephemeral.env[SANDBOX_READONLY_CONFIG_ENV]).toBe("1");
    expect(ephemeral.env[SANDBOX_READONLY_MEMORY_ENV]).toBe("1");
    ephemeral.cleanup?.();
    expect(existsSync(ephemeral.scratchDir as string)).toBe(false);

    const withParent = createSandboxLauncherWithAvailability(
      {
        launcher: ["node", "letta.js"],
        env: { HOME: home },
        profile: "read-only",
        parentMemoryRoots: [parentMemory],
      },
      { backend: "seatbelt", reason: "test" },
    );
    expect(getSeatbeltDefineValues(withParent.launcher, "WRITABLE_")).toEqual(
      [],
    );
    const readonly = getSeatbeltDefineValues(withParent.launcher, "READONLY_");
    expect(readonly).toContain(
      canonicalizeRoot(join(home, ".letta", "agents", "agent-parent")),
    );
    expect(readonly).toContain(
      canonicalizeRoot(join(home, ".letta", "transcripts", "agent-parent")),
    );
    withParent.cleanup?.();
  });

  test("cross-agent profile allows default writes, carves self and parent agent dirs, denies siblings, and skips auto scratchDir allocation", () => {
    const home = makeTempDir();
    const selfMemory = join(home, ".letta", "agents", "agent-self", "memory");
    const parentMemory = join(
      home,
      ".letta",
      "agents",
      "agent-parent",
      "memory",
    );
    const result = createSandboxLauncherWithAvailability(
      {
        launcher: ["node", "letta.js"],
        env: {
          HOME: home,
          MEMORY_DIR: selfMemory,
          TMPDIR: "/existing/tmp",
          LETTA_FS_SANDBOX: "0",
        },
        profile: "cross-agent",
        parentMemoryRoots: [parentMemory],
      },
      { backend: "seatbelt", reason: "test" },
    );

    expect(result.backend).toBe("seatbelt");
    expect(result.scratchDir).toBeUndefined();
    expect(result.cleanup).toBeUndefined();
    expect(result.env[SANDBOX_ENV_VAR]).toBe("seatbelt");
    expect(result.env[SANDBOX_READONLY_CONFIG_ENV]).toBeUndefined();
    expect(result.env[SANDBOX_SCRATCH_DIR_ENV]).toBeUndefined();
    expect(result.env.TMPDIR).toBe("/existing/tmp");

    const profile = getSeatbeltProfile(result.launcher);
    expect(profile).not.toContain('(deny file-write* (subpath "/"))');

    const writable = getSeatbeltDefineValues(result.launcher, "WRITABLE_");
    const denied = getSeatbeltDefineValues(result.launcher, "DENIED_");
    expect(writable).toContain(
      canonicalizeRoot(join(home, ".letta", "agents", "agent-self")),
    );
    expect(writable).toContain(
      canonicalizeRoot(join(home, ".letta", "agents", "agent-parent")),
    );
    expect(denied).toContain(canonicalizeRoot(join(home, ".letta", "agents")));
    expect(denied).toContain(
      canonicalizeRoot(join(home, ".letta", "transcripts")),
    );
  });

  test("best-effort warns once and returns unwrapped launcher without scratchDir when backend is unavailable; fail-closed throws", () => {
    const home = makeTempDir();
    const launcher = ["node", "letta.js"];
    const env: NodeJS.ProcessEnv = { HOME: home, CUSTOM: "1" };

    expect(() =>
      createSandboxLauncherWithAvailability(
        { launcher, env, profile: "read-only" },
        { backend: null, reason: "unsupported host" },
      ),
    ).toThrow('Sandbox profile "read-only" is unavailable: unsupported host');

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = createSandboxLauncherWithAvailability(
        {
          launcher,
          env,
          profile: "read-only",
          enforcement: "best-effort",
        },
        { backend: null, reason: "unsupported host" },
      );
      const second = createSandboxLauncherWithAvailability(
        {
          launcher,
          env,
          profile: "read-only",
          enforcement: "best-effort",
        },
        { backend: null, reason: "unsupported host" },
      );

      expect(first).toEqual({
        launcher,
        env: { HOME: home, CUSTOM: "1" },
        backend: null,
      });
      expect(first.launcher).toBe(launcher);
      expect(first.env).not.toBe(env);
      expect(first.scratchDir).toBeUndefined();
      expect(first.cleanup).toBeUndefined();
      expect(second.backend).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(existsSync(join(home, ".letta", "tmp", "sandbox"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  test("memory-write fails closed when no memory roots are provided", () => {
    const home = makeTempDir();
    expect(() =>
      createSandboxLauncherWithAvailability(
        {
          launcher: ["node", "letta.js"],
          env: { HOME: home },
          profile: "memory-write",
        },
        { backend: "seatbelt", reason: "test" },
      ),
    ).toThrow("requires MEMORY_DIR, LETTA_MEMORY_DIR, or parentMemoryRoots");
  });
});

describe("real-OS programmatic launcher confinement", () => {
  function runWrapped(
    wrapped: { launcher: string[]; env: NodeJS.ProcessEnv },
    cwd: string,
  ) {
    const [cmd, ...args] = wrapped.launcher;
    return spawnSync(cmd as string, args, {
      cwd,
      env: wrapped.env,
      encoding: "utf8",
    });
  }

  test("createMemoryConfinementLauncher enforces kernel boundaries while preserving explicit LETTA_TRANSCRIPT_ROOT and LETTA_LOCAL_BACKEND_DIR", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const home = makeTempDir("confinement-os-");
    const workspace = join(home, "workspace");
    const localBackendDir = join(home, "local-backend");
    const customTranscripts = join(home, "custom-transcripts");
    const selfMemory = join(localBackendDir, "memfs", "agent-self", "memory");
    const otherLocalMemory = join(
      localBackendDir,
      "memfs",
      "agent-other",
      "memory",
    );
    const otherCloudMemory = join(
      home,
      ".letta",
      "agents",
      "agent-other",
      "memory",
    );

    mkdirSync(workspace, { recursive: true });
    mkdirSync(selfMemory, { recursive: true });
    mkdirSync(otherLocalMemory, { recursive: true });
    mkdirSync(otherCloudMemory, { recursive: true });
    mkdirSync(join(home, ".letta"), { recursive: true });
    writeFileSync(join(home, ".letta", "settings.json"), '{"ok":true}\n');
    writeFileSync(join(otherLocalMemory, "secret.md"), "local-secret\n");
    writeFileSync(join(otherCloudMemory, "secret.md"), "cloud-secret\n");

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      MEMORY_DIR: selfMemory,
      LETTA_LOCAL_BACKEND_DIR: localBackendDir,
      LETTA_TRANSCRIPT_ROOT: customTranscripts,
      LETTA_FS_SANDBOX: "0",
    };

    const allowed = createMemoryConfinementLauncher({
      launcher: [
        "/bin/sh",
        "-c",
        `echo mem > "${join(selfMemory, "note.md")}" && ` +
          `echo lb > "${join(localBackendDir, "state.json")}" && ` +
          `echo tx > "${join(customTranscripts, "run.jsonl")}" && ` +
          `echo tmp > "$TMPDIR/scratch.txt"`,
      ],
      env: baseEnv,
    });
    try {
      expect(allowed.backend).toBe(availability.backend);
      expect(runWrapped(allowed, workspace).status).toBe(0);
      expect(readFileSync(join(selfMemory, "note.md"), "utf8").trim()).toBe(
        "mem",
      );
      expect(
        readFileSync(join(localBackendDir, "state.json"), "utf8").trim(),
      ).toBe("lb");
      expect(
        readFileSync(join(customTranscripts, "run.jsonl"), "utf8").trim(),
      ).toBe("tx");
      expect(
        readFileSync(
          join(allowed.scratchDir as string, "scratch.txt"),
          "utf8",
        ).trim(),
      ).toBe("tmp");
    } finally {
      allowed.cleanup?.();
    }
    expect(existsSync(allowed.scratchDir as string)).toBe(false);

    const denyChecks = [
      `echo pwn > "${join(home, ".letta", "settings.json")}"`,
      `echo pwn > "${join(workspace, "blocked.txt")}"`,
      `cat "${join(otherLocalMemory, "secret.md")}"`,
      `cat "${join(otherCloudMemory, "secret.md")}"`,
    ];
    for (const script of denyChecks) {
      const wrapped = createMemoryConfinementLauncher({
        launcher: ["/bin/sh", "-c", script],
        env: baseEnv,
      });
      try {
        expect(runWrapped(wrapped, workspace).status).not.toBe(0);
      } finally {
        wrapped.cleanup?.();
      }
    }
  });

  test("createSandboxLauncher enforces read-only, cross-agent, and memory-write kernel boundaries", async () => {
    const availability = await requireOsSandboxBackend();
    if (!availability) return;

    const home = makeTempDir("sandbox-launcher-os-");
    const workspace = join(home, "workspace");
    const selfMemory = join(home, ".letta", "agents", "agent-self", "memory");
    const otherMemory = join(home, ".letta", "agents", "agent-other", "memory");
    const customTranscripts = join(home, "custom-transcripts");
    const selfTranscriptDir = join(customTranscripts, "agent-self");
    const otherTranscriptDir = join(customTranscripts, "agent-other");

    mkdirSync(workspace, { recursive: true });
    mkdirSync(selfMemory, { recursive: true });
    mkdirSync(otherMemory, { recursive: true });
    mkdirSync(selfTranscriptDir, { recursive: true });
    mkdirSync(otherTranscriptDir, { recursive: true });
    writeFileSync(join(selfMemory, "fact.md"), "own-fact\n");
    writeFileSync(join(otherMemory, "secret.md"), "sibling-secret\n");
    writeFileSync(join(selfTranscriptDir, "log.jsonl"), "own-log\n");
    writeFileSync(join(otherTranscriptDir, "log.jsonl"), "other-log\n");
    writeFileSync(join(home, ".letta", "settings.json"), '{"ok":true}\n');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      LETTA_TRANSCRIPT_ROOT: customTranscripts,
      LETTA_FS_SANDBOX: "0",
    };

    const roRead = createSandboxLauncher({
      profile: "read-only",
      parentMemoryRoots: [selfMemory],
      launcher: [
        "/bin/sh",
        "-c",
        `cat "${join(selfMemory, "fact.md")}" && cat "${join(selfTranscriptDir, "log.jsonl")}" && echo ok > "$TMPDIR/ro.txt"`,
      ],
      env,
    });
    try {
      const res = runWrapped(roRead, workspace);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("own-fact");
      expect(res.stdout).toContain("own-log");
    } finally {
      roRead.cleanup?.();
    }

    for (const script of [
      `echo no > "${join(selfMemory, "denied.md")}"`,
      `echo no > "${join(workspace, "denied.txt")}"`,
      `echo no > "${join(home, ".letta", "settings.json")}"`,
      `cat "${join(otherMemory, "secret.md")}"`,
      `cat "${join(otherTranscriptDir, "log.jsonl")}"`,
    ]) {
      const roDeny = createSandboxLauncher({
        profile: "read-only",
        parentMemoryRoots: [selfMemory],
        launcher: ["/bin/sh", "-c", script],
        env,
      });
      try {
        expect(runWrapped(roDeny, workspace).status).not.toBe(0);
      } finally {
        roDeny.cleanup?.();
      }
    }

    const crossWrite = createSandboxLauncher({
      profile: "cross-agent",
      parentMemoryRoots: [selfMemory],
      launcher: [
        "/bin/sh",
        "-c",
        `echo ws > "${join(workspace, "ok.txt")}" && echo mem > "${join(selfMemory, "ok.md")}"`,
      ],
      env,
    });
    expect(crossWrite.scratchDir).toBeUndefined();
    expect(crossWrite.cleanup).toBeUndefined();
    expect(runWrapped(crossWrite, workspace).status).toBe(0);
    expect(readFileSync(join(workspace, "ok.txt"), "utf8").trim()).toBe("ws");

    const crossDeny = createSandboxLauncher({
      profile: "cross-agent",
      parentMemoryRoots: [selfMemory],
      launcher: ["/bin/sh", "-c", `cat "${join(otherMemory, "secret.md")}"`],
      env,
    });
    expect(runWrapped(crossDeny, workspace).status).not.toBe(0);

    const mwTranscriptDeny = createSandboxLauncher({
      profile: "memory-write",
      parentMemoryRoots: [selfMemory],
      launcher: [
        "/bin/sh",
        "-c",
        `echo no > "${join(customTranscripts, "blocked.jsonl")}"`,
      ],
      env,
    });
    try {
      expect(runWrapped(mwTranscriptDeny, workspace).status).not.toBe(0);
    } finally {
      mwTranscriptDeny.cleanup?.();
    }
  });
});
