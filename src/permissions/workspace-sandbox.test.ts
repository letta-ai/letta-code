import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { checkPermission } from "@/permissions/checker";
import { getCrossAgentDeniedRoots } from "@/permissions/memory-perimeter";
import { buildSandboxProfileSpec } from "@/permissions/sandbox-profiles";
import {
  evaluateWorkspaceSandboxGuard,
  resolveWorkspaceSandbox,
} from "@/permissions/workspace-sandbox";
import { runWithRuntimeContext } from "@/runtime-context";
import type { SandboxAvailability } from "@/sandbox/availability";
import { canonicalizeRoot } from "@/sandbox/spec";

const SEATBELT: SandboxAvailability = { backend: "seatbelt", reason: "test" };

function fixture(): {
  base: string;
  isolationRoot: string;
  root: string;
  peer: string;
} {
  const base = canonicalizeRoot(
    mkdtempSync(join(tmpdir(), "workspace-sandbox-")),
  );
  const isolationRoot = canonicalizeRoot(join(base, "runs"));
  const root = canonicalizeRoot(join(isolationRoot, "run-a"));
  const peer = canonicalizeRoot(join(isolationRoot, "run-b"));
  mkdirSync(root, { recursive: true });
  mkdirSync(peer, { recursive: true });
  return { base, isolationRoot, root, peer };
}

test("resolves a workspace inside its isolation root", () => {
  const dirs = fixture();
  try {
    expect(
      resolveWorkspaceSandbox(
        { root: dirs.root, isolationRoot: dirs.isolationRoot },
        { availability: SEATBELT },
      ),
    ).toEqual({ root: dirs.root, isolationRoot: dirs.isolationRoot });
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("fails closed without a kernel backend", () => {
  const dirs = fixture();
  try {
    expect(() =>
      resolveWorkspaceSandbox(
        { root: dirs.root, isolationRoot: dirs.isolationRoot },
        { availability: { backend: null, reason: "unavailable" } },
      ),
    ).toThrow("requires a kernel sandbox backend");
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("builds a write-restricted policy that hides peer workspaces and cross-agent trees", () => {
  const dirs = fixture();
  const env: NodeJS.ProcessEnv = { HOME: dirs.base };
  try {
    const spec = buildSandboxProfileSpec({
      profile: "workspace",
      root: dirs.root,
      isolationRoot: dirs.isolationRoot,
      env,
      homeDir: dirs.base,
    });
    expect(spec.enforcement).toBe("fail-closed");
    expect(spec.filesystem.defaultWrite).toBe("deny");
    expect(spec.filesystem.baseWritableRoots).toEqual([]);
    expect(spec.filesystem.ensureWritableRoots).toEqual([]);
    expect(spec.filesystem.readonlyRoots).toEqual([]);
    expect(spec.filesystem.writableRoots).toEqual([dirs.root]);
    expect(spec.filesystem.deniedRoots).toContain(dirs.isolationRoot);
    for (const denied of getCrossAgentDeniedRoots({
      env,
      homeDir: dirs.base,
    })) {
      expect(spec.filesystem.deniedRoots).toContain(denied);
    }
    expect(spec.process).toEqual({ isolatePid: false, newSession: false });
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("allows own writes and broad reads but denies peer and cross-agent access", () => {
  const dirs = fixture();
  const sandbox = { root: dirs.root, isolationRoot: dirs.isolationRoot };
  const env: NodeJS.ProcessEnv = { HOME: dirs.base };
  try {
    expect(
      evaluateWorkspaceSandboxGuard(
        "Write",
        { file_path: join(dirs.root, "memory.md") },
        dirs.root,
        sandbox,
        { env, homeDir: dirs.base },
      ),
    ).toBeNull();
    expect(
      evaluateWorkspaceSandboxGuard(
        "Read",
        { file_path: "/etc/hosts" },
        dirs.root,
        sandbox,
        { env, homeDir: dirs.base },
      ),
    ).toBeNull();
    expect(
      evaluateWorkspaceSandboxGuard(
        "Read",
        { file_path: join(dirs.peer, "memory.md") },
        dirs.root,
        sandbox,
        { env, homeDir: dirs.base },
      )?.matchedRule,
    ).toBe("workspace sandbox");
    expect(
      evaluateWorkspaceSandboxGuard(
        "Read",
        {
          file_path: join(
            dirs.base,
            ".letta",
            "agents",
            "agent-victim",
            "memory",
            "secret.md",
          ),
        },
        dirs.root,
        sandbox,
        { env, homeDir: dirs.base },
      )?.matchedRule,
    ).toBe("workspace sandbox");
    expect(
      evaluateWorkspaceSandboxGuard(
        "Read",
        {
          file_path: join(
            dirs.base,
            ".letta",
            "transcripts",
            "agent-victim",
            "conv.jsonl",
          ),
        },
        dirs.root,
        sandbox,
        { env, homeDir: dirs.base },
      )?.matchedRule,
    ).toBe("workspace sandbox");
    expect(
      evaluateWorkspaceSandboxGuard(
        "Write",
        { file_path: join(dirs.base, "outside.md") },
        dirs.root,
        sandbox,
        { env, homeDir: dirs.base },
      )?.matchedRule,
    ).toBe("workspace sandbox");
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("expands file paths before applying the workspace guard", () => {
  const dirs = fixture();
  const sandbox = { root: dirs.root, isolationRoot: dirs.isolationRoot };
  const configDir = join(dirs.base, "custom-config");
  const previousPwd = process.env.PWD;
  const previousHome = process.env.HOME;
  const previousConfigDir = process.env.LETTA_CONFIG_DIR;
  process.env.PWD = dirs.root;
  process.env.HOME = dirs.base;
  process.env.LETTA_CONFIG_DIR = configDir;
  try {
    const cases = [
      ["$PWD/../run-b/secret", "workspace sandbox"],
      [`\${PWD}/../run-b/x`, "workspace sandbox"],
      ["~/x", "workspace sandbox"],
      ["$HOME/runs/run-b/secret", "workspace sandbox"],
      [`\${HOME}/runs/run-b/secret`, "workspace sandbox"],
      ["$LETTA_CONFIG_DIR/agents/victim/memory/secret.md", "workspace sandbox"],
      [
        `\${LETTA_CONFIG_DIR}/agents/victim/memory/secret.md`,
        "workspace sandbox",
      ],
      ["memory/x.md", null],
    ] as const;
    for (const [filePath, expectedRule] of cases) {
      expect(
        evaluateWorkspaceSandboxGuard(
          "Write",
          { file_path: filePath },
          dirs.root,
          sandbox,
        )?.matchedRule ?? null,
      ).toBe(expectedRule);
    }
  } finally {
    if (previousPwd === undefined) delete process.env.PWD;
    else process.env.PWD = previousPwd;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousConfigDir === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = previousConfigDir;
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("expands env and home variables on ApplyPatch target paths", () => {
  const dirs = fixture();
  const sandbox = { root: dirs.root, isolationRoot: dirs.isolationRoot };
  const configDir = join(dirs.base, "custom-config");
  const env: NodeJS.ProcessEnv = {
    HOME: dirs.base,
    PWD: dirs.root,
    LETTA_CONFIG_DIR: configDir,
  };
  try {
    const blockedPatches = [
      "*** Begin Patch\n*** Update File: ~/outside.md\n*** End Patch",
      "*** Begin Patch\n*** Add File: $HOME/runs/run-b/escape.md\n*** End Patch",
      `*** Begin Patch\n*** Delete File: \${HOME}/runs/run-b/escape.md\n*** End Patch`,
      "*** Begin Patch\n*** Update File: $LETTA_CONFIG_DIR/agents/victim/memory/secret.md\n*** End Patch",
      `*** Begin Patch\n*** Update File: \${LETTA_CONFIG_DIR}/agents/victim/memory/secret.md\n*** End Patch`,
      "*** Begin Patch\n*** Update File: $PWD/../run-b/escape.md\n*** End Patch",
      `*** Begin Patch\n*** Update File: \${PWD}/../run-b/escape.md\n*** End Patch`,
      "*** Begin Patch\n*** Update File: inside.md\n*** Move to: $HOME/moved-outside.md\n*** End Patch",
    ];
    for (const toolName of ["ApplyPatch", "apply_patch"]) {
      for (const input of blockedPatches) {
        expect(
          evaluateWorkspaceSandboxGuard(
            toolName,
            { input },
            dirs.root,
            sandbox,
            { env, homeDir: dirs.base },
          )?.matchedRule,
        ).toBe("workspace sandbox");
      }

      expect(
        evaluateWorkspaceSandboxGuard(
          toolName,
          {
            input:
              "*** Begin Patch\n*** Update File: memory/notes.md\n*** Move to: $PWD/memory/renamed.md\n*** End Patch",
          },
          dirs.root,
          sandbox,
          { env, homeDir: dirs.base },
        ),
      ).toBeNull();
    }
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("uses explicit options.homeDir consistently for home expansion", () => {
  const dirs = fixture();
  const sandbox = { root: dirs.root, isolationRoot: dirs.isolationRoot };
  const env: NodeJS.ProcessEnv = { HOME: dirs.root };
  try {
    for (const filePath of [
      "~/runs/run-b/secret.md",
      "$HOME/runs/run-b/secret.md",
      `\${HOME}/runs/run-b/secret.md`,
    ]) {
      expect(
        evaluateWorkspaceSandboxGuard(
          "Read",
          { file_path: filePath },
          dirs.root,
          sandbox,
          { env, homeDir: dirs.base },
        )?.matchedRule,
      ).toBe("workspace sandbox");
    }
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("follows symlinks before allowing a write", () => {
  const dirs = fixture();
  const link = join(dirs.root, "peer-link");
  symlinkSync(dirs.peer, link);
  try {
    expect(
      evaluateWorkspaceSandboxGuard(
        "Write",
        { file_path: join(link, "memory.md") },
        dirs.root,
        { root: dirs.root, isolationRoot: dirs.isolationRoot },
      )?.matchedRule,
    ).toBe("workspace sandbox");
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("LS cannot enumerate a peer workspace through the isolation root", () => {
  const dirs = fixture();
  try {
    expect(
      evaluateWorkspaceSandboxGuard(
        "LS",
        { path: dirs.isolationRoot },
        dirs.root,
        { root: dirs.root, isolationRoot: dirs.isolationRoot },
      )?.matchedRule,
    ).toBe("workspace sandbox");
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});

test("classifies workingDirectory when recursive tools omit path", () => {
  const dirs = fixture();
  const separateHome = canonicalizeRoot(
    mkdtempSync(join(tmpdir(), "workspace-sandbox-home-")),
  );
  const sandbox = { root: dirs.root, isolationRoot: dirs.isolationRoot };
  const env: NodeJS.ProcessEnv = { HOME: separateHome };
  const recursiveCalls: Array<[string, Record<string, unknown>]> = [
    ["Glob", { pattern: "*.md" }],
    ["Grep", { pattern: "secret" }],
    ["ListDir", {}],
    ["LS", { path: "   " }],
  ];
  try {
    for (const [toolName, args] of recursiveCalls) {
      for (const blockedCwd of [
        dirs.base,
        dirs.isolationRoot,
        dirs.peer,
        separateHome,
        parse(dirs.base).root,
      ]) {
        expect(
          evaluateWorkspaceSandboxGuard(toolName, args, blockedCwd, sandbox, {
            env,
            homeDir: separateHome,
          })?.matchedRule,
        ).toBe("workspace sandbox");
      }

      expect(
        evaluateWorkspaceSandboxGuard(toolName, args, dirs.root, sandbox, {
          env,
          homeDir: separateHome,
        }),
      ).toBeNull();
    }
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
    rmSync(separateHome, { recursive: true, force: true });
  }
});

test("the permission checker cannot override a workspace denial", () => {
  const dirs = fixture();
  try {
    const result = runWithRuntimeContext(
      {
        workspaceSandbox: {
          root: dirs.root,
          isolationRoot: dirs.isolationRoot,
        },
      },
      () =>
        checkPermission(
          "Write",
          { file_path: join(dirs.peer, "memory.md") },
          { allow: ["Write(**)"], deny: [], ask: [] },
          dirs.root,
        ),
    );
    expect(result).toMatchObject({
      decision: "deny",
      matchedRule: "workspace sandbox",
    });
  } finally {
    rmSync(dirs.base, { recursive: true, force: true });
  }
});
