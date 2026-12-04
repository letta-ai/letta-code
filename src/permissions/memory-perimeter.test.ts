import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  deriveAllowedTranscriptReadonlyRoots,
  deriveSelfAgentRootsForTrees,
  deriveWritableMemoryRootsForTrees,
  expandMemoryPath,
  expandMemoryRootsWithWorktrees,
  getCrossAgentDeniedRoots,
  getCrossBackendAgentsTreeRoots,
  getLettaHomeRoot,
  getSandboxScratchBaseDir,
  getTranscriptTreeRoots,
  resolveSandboxScratchDir,
} from "@/permissions/memory-perimeter";
import { canonicalizeRoot } from "@/sandbox/spec";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "memory-perimeter-")));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true });
  }
});

describe("cross-backend denied trees and config roots", () => {
  test("getLettaHomeRoot resolves under homeDir or LETTA_CONFIG_DIR", () => {
    const home = makeTempDir();
    mkdirSync(join(home, ".letta", "agents"), { recursive: true });
    expect(getLettaHomeRoot(home)).toBe(canonicalizeRoot(join(home, ".letta")));

    const customConfig = join(home, ".custom-letta");
    expect(
      getLettaHomeRoot(home, {
        HOME: home,
        LETTA_CONFIG_DIR: customConfig,
      }),
    ).toBe(canonicalizeRoot(customConfig));
  });

  test("expandMemoryPath and expandMemoryRootsWithWorktrees expand home/config prefixes and worktree siblings", () => {
    const home = makeTempDir();
    const customConfig = join(home, ".custom-letta");
    const cwd = join(home, "work");
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      LETTA_CONFIG_DIR: customConfig,
    };

    expect(
      expandMemoryPath("~/.letta/agents/a1/memory", { env, homeDir: home }),
    ).toBe(join(home, ".letta", "agents", "a1", "memory"));
    expect(
      expandMemoryPath("$LETTA_CONFIG_DIR/agents/a1/memory", {
        env,
        homeDir: home,
      }),
    ).toBe(join(customConfig, "agents", "a1", "memory"));

    expect(
      expandMemoryRootsWithWorktrees(
        ["~/.letta/agents/a1/memory", "relative/memory"],
        { env, homeDir: home, cwd },
      ),
    ).toEqual([
      join(home, ".letta", "agents", "a1", "memory"),
      join(home, ".letta", "agents", "a1", "memory-worktrees"),
      join(cwd, "relative", "memory"),
      join(cwd, "relative", "memory-worktrees"),
    ]);

    expect(
      expandMemoryRootsWithWorktrees(["~/.letta/agents/a1/memory"], {
        env,
        homeDir: home,
        includeWorktrees: false,
      }),
    ).toEqual([join(home, ".letta", "agents", "a1", "memory")]);
  });

  test("product isolation denies active and legacy agents, memfs, and transcripts trees", () => {
    const home = makeTempDir();
    const productRoot = join(home, ".product");
    const customLocal = join(home, "custom-local");
    const customTranscripts = join(home, "custom-transcripts");
    const env: NodeJS.ProcessEnv = {
      HOME: home,
      LETTA_CONFIG_DIR: productRoot,
      LETTA_LOCAL_BACKEND_DIR: customLocal,
      LETTA_TRANSCRIPT_ROOT: customTranscripts,
    };

    const agentTrees = getCrossBackendAgentsTreeRoots({ homeDir: home, env });
    expect(new Set(agentTrees)).toEqual(
      new Set([
        canonicalizeRoot(join(productRoot, "agents")),
        canonicalizeRoot(join(productRoot, "lc-local-backend", "memfs")),
        canonicalizeRoot(join(home, ".letta", "agents")),
        canonicalizeRoot(join(home, ".letta", "lc-local-backend", "memfs")),
        canonicalizeRoot(join(customLocal, "memfs")),
      ]),
    );

    const transcriptTrees = getTranscriptTreeRoots({ homeDir: home, env });
    expect(new Set(transcriptTrees)).toEqual(
      new Set([
        canonicalizeRoot(join(productRoot, "transcripts")),
        canonicalizeRoot(join(home, ".letta", "transcripts")),
        canonicalizeRoot(customTranscripts),
      ]),
    );

    const denied = getCrossAgentDeniedRoots({ homeDir: home, env });
    expect(new Set(denied)).toEqual(
      new Set([...agentTrees, ...transcriptTrees]),
    );
  });

  test("blank LETTA_LOCAL_BACKEND_DIR does not produce a relative memfs root", () => {
    const home = makeTempDir();
    const roots = getCrossBackendAgentsTreeRoots({
      homeDir: home,
      env: { HOME: home, LETTA_LOCAL_BACKEND_DIR: "   " },
    });
    expect(roots).toEqual([
      canonicalizeRoot(join(home, ".letta", "agents")),
      canonicalizeRoot(join(home, ".letta", "lc-local-backend", "memfs")),
    ]);
  });
});

describe("self and writable root derivation", () => {
  test("deriveSelfAgentRootsForTrees collapses memory, worktrees, and .git to agent dir and blocks tree escapes", () => {
    const home = makeTempDir();
    const tree = canonicalizeRoot(join(home, ".letta", "agents"));
    const agentDir = join(tree, "agent-1");

    expect(
      deriveSelfAgentRootsForTrees(
        [
          join(agentDir, "memory"),
          join(agentDir, "memory-worktrees"),
          join(agentDir, "memory-worktrees", "reflection-123"),
          join(agentDir, "memory", ".git"),
        ],
        [tree],
      ),
    ).toEqual([canonicalizeRoot(agentDir)]);

    expect(deriveSelfAgentRootsForTrees([tree], [tree])).toEqual([]);
    expect(
      deriveSelfAgentRootsForTrees([join(home, ".letta")], [tree]),
    ).toEqual([]);
    expect(
      deriveSelfAgentRootsForTrees([join(tree, "memory")], [tree]),
    ).toEqual([canonicalizeRoot(join(tree, "memory"))]);

    const outside = canonicalizeRoot(join(home, "outside-memory"));
    expect(deriveSelfAgentRootsForTrees([outside], [tree])).toEqual([outside]);
  });

  test("deriveWritableMemoryRootsForTrees keeps exact carved scopes and blocks denied trees or ancestors", () => {
    const home = makeTempDir();
    const tree = canonicalizeRoot(join(home, ".letta", "agents"));
    const wt = join(tree, "agent-1", "memory-worktrees", "reflection-1");
    const git = join(tree, "agent-1", "memory", ".git");

    expect(
      deriveWritableMemoryRootsForTrees(
        [wt, git, tree, join(home, ".letta")],
        [tree],
      ),
    ).toEqual([canonicalizeRoot(wt), canonicalizeRoot(git)]);
  });
});

describe("transcript carving and scratchpad paths", () => {
  test("deriveAllowedTranscriptReadonlyRoots rejects traversal agent IDs and carves safe transcript paths only", () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { HOME: home };
    const agentsTree = join(home, ".letta", "agents");
    const transcriptsTree = join(home, ".letta", "transcripts");
    const selfMemory = join(agentsTree, "agent-self", "memory");
    const externalSlice = join(transcriptsTree, "shared", "slice.json");
    const victimMemoryFile = join(agentsTree, "agent-victim", "memory", "s.md");

    expect(
      deriveAllowedTranscriptReadonlyRoots({
        agentIds: ["..", ".", "   ", "agent-1", "a/b:c"],
        homeDir: home,
        env,
      }),
    ).toEqual([
      canonicalizeRoot(join(transcriptsTree, "agent-1")),
      canonicalizeRoot(join(transcriptsTree, "a_b_c")),
    ]);

    const allowedWithExternal = deriveAllowedTranscriptReadonlyRoots({
      memoryRoots: [selfMemory],
      transcriptPath: externalSlice,
      homeDir: home,
      env,
    });
    expect(allowedWithExternal).toContain(
      canonicalizeRoot(join(transcriptsTree, "agent-self")),
    );
    expect(allowedWithExternal).toContain(canonicalizeRoot(externalSlice));

    const blockedTreeEscape = deriveAllowedTranscriptReadonlyRoots({
      memoryRoots: [selfMemory],
      transcriptPath: transcriptsTree,
      homeDir: home,
      env,
    });
    expect(blockedTreeEscape).not.toContain(canonicalizeRoot(transcriptsTree));

    const blockedVictimMemory = deriveAllowedTranscriptReadonlyRoots({
      memoryRoots: [selfMemory],
      transcriptPath: victimMemoryFile,
      homeDir: home,
      env,
    });
    expect(blockedVictimMemory).not.toContain(
      canonicalizeRoot(victimMemoryFile),
    );

    const explicitNullOptOut = deriveAllowedTranscriptReadonlyRoots({
      memoryRoots: [selfMemory],
      transcriptPath: null,
      homeDir: home,
      env: { HOME: home, TRANSCRIPT_PATH: externalSlice },
    });
    expect(explicitNullOptOut).not.toContain(canonicalizeRoot(externalSlice));
  });

  test("resolveSandboxScratchDir places scratchpads under <configDir>/tmp/sandbox/<runId> outside transcripts", () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { HOME: home };
    const baseDir = getSandboxScratchBaseDir({ homeDir: home, env });
    expect(baseDir).toBe(
      canonicalizeRoot(join(home, ".letta", "tmp", "sandbox")),
    );

    const scoped = resolveSandboxScratchDir({
      runId: "subagent-42",
      homeDir: home,
      env,
    });
    expect(scoped).toBe(canonicalizeRoot(join(baseDir, "subagent-42")));
    expect(
      scoped.startsWith(canonicalizeRoot(join(home, ".letta", "transcripts"))),
    ).toBe(false);

    const traversalFallback = resolveSandboxScratchDir({
      runId: "..",
      homeDir: home,
      env,
    });
    expect(traversalFallback.startsWith(`${baseDir}/`)).toBe(true);
    expect(traversalFallback).not.toBe(
      canonicalizeRoot(join(home, ".letta", "tmp")),
    );
  });
});
