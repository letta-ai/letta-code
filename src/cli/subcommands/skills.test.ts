import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __testOverrideNpmManagedModPackageInstaller } from "@/mods/package-installer";
import {
  downloadDirectSkillFileSource,
  installSkillDirectory,
  MAX_DIRECT_SKILL_FILE_BYTES,
  parseGitHubSpecifier,
  runInstallSubcommand,
  syncCommittedRemoteSkillMemoryChange,
} from "./skills";

function captureConsole(): {
  errors: string[];
  logs: string[];
  restore: () => void;
} {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (message?: unknown) => {
    logs.push(String(message));
  };
  console.error = (message?: unknown) => {
    errors.push(String(message));
  };
  return {
    errors,
    logs,
    restore() {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

function writeLocalModPackage(params: {
  capabilities?: string[];
  packageRoot: string;
}): void {
  mkdirSync(join(params.packageRoot, "mods"), { recursive: true });
  writeFileSync(join(params.packageRoot, "mods", "index.ts"), "export {};\n");
  writeFileSync(
    join(params.packageRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "@caren/my-mod",
        version: "0.1.0",
        letta: {
          manifestVersion: 1,
          mods: ["mods/index.ts"],
          ...(params.capabilities ? { capabilities: params.capabilities } : {}),
        },
      },
      null,
      2,
    )}\n`,
  );
}

describe("skills subcommand", () => {
  afterEach(() => {
    __testOverrideNpmManagedModPackageInstaller({});
  });

  test("does not parse non-GitHub absolute URLs as GitHub shorthand", () => {
    expect(parseGitHubSpecifier("https://docs.x.com/skill.md")).toBeNull();
    expect(parseGitHubSpecifier("https://docs.x.com/not-a-skill")).toBeNull();
  });

  test("installs a skill directory into memfs skills using frontmatter name", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "letta-skills-test-"));
    try {
      const sourceDir = join(tempRoot, "source", "finance", "stocks");
      const memoryDir = join(tempRoot, "memory");
      await mkdir(join(sourceDir, "scripts"), { recursive: true });
      writeFileSync(
        join(sourceDir, "SKILL.md"),
        "---\nname: market-data\ndescription: test\n---\n\n# Market Data\n",
      );
      writeFileSync(join(sourceDir, "scripts", "client.py"), "print('ok')\n");

      const result = await installSkillDirectory({ sourceDir, memoryDir });

      expect(result.name).toBe("market-data");
      expect(await readFile(join(result.path, "SKILL.md"), "utf8")).toContain(
        "# Market Data",
      );
      expect(
        await readFile(join(result.path, "scripts", "client.py"), "utf8"),
      ).toBe("print('ok')\n");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("rejects oversized direct skill file downloads", async () => {
    await expect(
      downloadDirectSkillFileSource(
        { url: "https://docs.x.com/SKILL.md" },
        {
          fetchImpl: async () =>
            new Response("too large", {
              headers: {
                "content-length": String(MAX_DIRECT_SKILL_FILE_BYTES + 1),
              },
            }),
        },
      ),
    ).rejects.toThrow(
      `Direct skill file exceeds ${MAX_DIRECT_SKILL_FILE_BYTES} byte limit.`,
    );
  });

  test("top-level install rejects agent-scoped local mod package install", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "letta-install-test-"));
    const consoleCapture = captureConsole();
    try {
      const packageRoot = join(tempRoot, "package");
      writeLocalModPackage({ packageRoot });

      const exitCode = await runInstallSubcommand([
        "--agent",
        "agent-123",
        packageRoot,
      ]);

      expect(exitCode).toBe(1);
      expect(consoleCapture.errors.join("\n")).toContain(
        "Agent-scoped mod package install is not supported yet.",
      );
    } finally {
      consoleCapture.restore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test("top-level npm mod install rejects agent scope", async () => {
    const consoleCapture = captureConsole();
    try {
      const exitCode = await runInstallSubcommand([
        "--agent",
        "agent-123",
        "npm:@caren/my-mod",
      ]);

      expect(exitCode).toBe(1);
      expect(consoleCapture.errors.join("\n")).toContain(
        "Agent-scoped mod package install is not supported yet.",
      );
    } finally {
      consoleCapture.restore();
    }
  });

  test("syncs committed remote MemFS skill changes", async () => {
    const calls: Array<{ agentId: string; memoryDir?: string }> = [];

    const result = await syncCommittedRemoteSkillMemoryChange({
      agentId: "agent-123",
      memoryDir: "/tmp/memory",
      committed: true,
      syncFn: async (agentId, options) => {
        calls.push({ agentId, memoryDir: options.memoryDir });
        return {
          status: "pushed" as const,
          summary: "Pushed 1 pending memory commit(s).",
          memoryDir: options.memoryDir ?? "",
          localOnly: false,
        };
      },
    });

    expect(calls).toEqual([{ agentId: "agent-123", memoryDir: "/tmp/memory" }]);
    expect(result).toEqual({
      status: "pushed",
      summary: "Pushed 1 pending memory commit(s).",
    });
  });
});
