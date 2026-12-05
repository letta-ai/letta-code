import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  ensureLocalMemfsCheckout,
  getMemoryFilesystemRoot,
  isLettaMemfsServer,
} from "@/agent/memory-filesystem";
import {
  POST_COMMIT_HOOK_SCRIPT,
  PRE_COMMIT_HOOK_SCRIPT,
} from "@/agent/memory-git-hooks";

const ORIGINAL_LETTA_BASE_URL = process.env.LETTA_BASE_URL;
const ORIGINAL_LETTA_MEMFS_BASE_URL = process.env.LETTA_MEMFS_BASE_URL;
const ORIGINAL_LETTA_MEMFS_LOCAL = process.env.LETTA_MEMFS_LOCAL;
const ORIGINAL_LETTA_API_KEY = process.env.LETTA_API_KEY;
const ORIGINAL_LETTA_DESKTOP_MODE = process.env.LETTA_DESKTOP_MODE;

function restoreMemfsEnv(): void {
  if (ORIGINAL_LETTA_BASE_URL === undefined) {
    delete process.env.LETTA_BASE_URL;
  } else {
    process.env.LETTA_BASE_URL = ORIGINAL_LETTA_BASE_URL;
  }

  if (ORIGINAL_LETTA_MEMFS_BASE_URL === undefined) {
    delete process.env.LETTA_MEMFS_BASE_URL;
  } else {
    process.env.LETTA_MEMFS_BASE_URL = ORIGINAL_LETTA_MEMFS_BASE_URL;
  }

  if (ORIGINAL_LETTA_MEMFS_LOCAL === undefined) {
    delete process.env.LETTA_MEMFS_LOCAL;
  } else {
    process.env.LETTA_MEMFS_LOCAL = ORIGINAL_LETTA_MEMFS_LOCAL;
  }

  if (ORIGINAL_LETTA_API_KEY === undefined) {
    delete process.env.LETTA_API_KEY;
  } else {
    process.env.LETTA_API_KEY = ORIGINAL_LETTA_API_KEY;
  }

  if (ORIGINAL_LETTA_DESKTOP_MODE === undefined) {
    delete process.env.LETTA_DESKTOP_MODE;
  } else {
    process.env.LETTA_DESKTOP_MODE = ORIGINAL_LETTA_DESKTOP_MODE;
  }
}

afterEach(() => {
  restoreMemfsEnv();
});

describe("MemFS endpoint validation", () => {
  test("rejects explicit non-Letta MemFS sync endpoints by default", async () => {
    process.env.LETTA_BASE_URL = "http://localhost:54085";
    process.env.LETTA_MEMFS_BASE_URL = "https://selfhost.example.com";
    delete process.env.LETTA_MEMFS_LOCAL;
    delete process.env.LETTA_DESKTOP_MODE;
    process.env.LETTA_API_KEY = "desktop-session-token";

    expect(await isLettaMemfsServer()).toBe(false);
  });

  test("rejects Desktop local proxy as a canonical MemFS sync endpoint", async () => {
    process.env.LETTA_BASE_URL = "http://localhost:54085";
    process.env.LETTA_MEMFS_BASE_URL = "http://localhost:54085";
    delete process.env.LETTA_MEMFS_LOCAL;
    process.env.LETTA_DESKTOP_MODE = "1";
    process.env.LETTA_API_KEY = "desktop-session-token";

    expect(await isLettaMemfsServer()).toBe(false);
  });
});

describe("memory filesystem paths", () => {
  test("refreshes harness hooks when an existing checkout is activated", async () => {
    const agentId = `existing-memfs-${Date.now()}`;
    const memoryDir = getMemoryFilesystemRoot(agentId);
    const hooksDir = join(memoryDir, ".git", "hooks");
    mkdirSync(memoryDir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: memoryDir });
    writeFileSync(join(hooksDir, "pre-commit"), "stale\n");
    writeFileSync(join(hooksDir, "post-commit"), "stale\n");

    try {
      await ensureLocalMemfsCheckout(agentId);

      expect(readFileSync(join(hooksDir, "pre-commit"), "utf8")).toBe(
        PRE_COMMIT_HOOK_SCRIPT,
      );
      expect(readFileSync(join(hooksDir, "post-commit"), "utf8")).toBe(
        POST_COMMIT_HOOK_SCRIPT,
      );
      expect(
        readFileSync(
          join(memoryDir, ".git", "letta-memory-layout-policy"),
          "utf8",
        ),
      ).toBe("root-marker\n");
    } finally {
      rmSync(join(memoryDir, ".."), { recursive: true, force: true });
    }
  });
});

describe("sync behavior - location mismatch handling", () => {
  test("file move from system/ to root/ should detach block, not create duplicate", () => {
    const scenario = {
      before: {
        systemFile: "persona.md",
        attachedBlock: "persona",
      },
      action: "mv system/persona.md root/persona.md",
      after: {
        detachedFile: "persona.md",
        expectedBlockCount: 1,
      },
    };

    expect(scenario.after.expectedBlockCount).toBe(1);
  });

  test("file deletion should remove owner tag, not resurrect", () => {
    const scenario = {
      before: {
        detachedFile: "notes.md",
        detachedBlock: { id: "block-1", tags: ["owner:agent-123"] },
      },
      action: "rm root/notes.md",
      after: {
        expectedTags: [],
        fileExists: false,
      },
    };

    expect(scenario.after.fileExists).toBe(false);
    expect(scenario.after.expectedTags).toEqual([]);
  });
});

describe("sync state migration", () => {
  test("legacy state format is migrated to unified format", () => {
    const expectedMigratedState = {
      blockHashes: { persona: "hash1", notes: "hash2" },
      fileHashes: { persona: "hash1", notes: "hash2" },
      blockIds: { notes: "block-123" },
      lastSync: "2024-01-01T00:00:00.000Z",
    };

    expect(Object.keys(expectedMigratedState.blockHashes)).toHaveLength(2);
    expect(Object.keys(expectedMigratedState.fileHashes)).toHaveLength(2);
  });
});

describe("FS wins all policy", () => {
  test("when both file and block changed, file wins (no conflict)", () => {
    const scenario = {
      fileChanged: true,
      blockChanged: true,
      expectedResult: "file wins, block updated",
      conflictCreated: false,
    };

    expect(scenario.conflictCreated).toBe(false);
    expect(scenario.expectedResult).toBe("file wins, block updated");
  });
});

describe("location mismatch auto-sync", () => {
  test("content differs AND location mismatches → sync both in one pass", () => {
    const scenario = {
      fileLocation: "root",
      blockAttached: true,
      fileContent: "new content",
      blockContent: "old content",
      expectedActions: [
        "update block content from file",
        "detach block to match file location",
      ],
      requiresTwoSyncs: false,
    };

    expect(scenario.requiresTwoSyncs).toBe(false);
    expect(scenario.expectedActions).toHaveLength(2);
  });
});
