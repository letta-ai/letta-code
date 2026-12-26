import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getMemoryFilesystemRoot } from "@/agent/memory-filesystem";
import { summarizeMemoryRead } from "@/cli/helpers/memory-read-summary";
import { settingsManager } from "@/settings-manager";
import { MEMORY_STALENESS_REMINDER } from "@/tools/impl/memory";
import { LIMITS } from "@/tools/impl/truncation";
import {
  clearCapturedToolExecutionContexts,
  executeTool,
  prepareToolExecutionContextForSpecificTools,
} from "@/tools/manager";

const V2_AGENT = "agent-memory-tool-v2";
const LOCAL_AGENT = "agent-memory-tool-local";
const V1_AGENT = "agent-memory-tool-v1";
const MEMFS_OFF_AGENT = "agent-memory-tool-off";

function memoryDir(agentId: string): string {
  return getMemoryFilesystemRoot(agentId);
}

function write(root: string, path: string, content: string): void {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}

function commit(root: string, message: string, isoDate: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  };
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
      { cwd: root, env, stdio: "ignore" },
    );
  git("add", "-A");
  git("commit", "-q", "-m", message);
}

async function callMemory(path: string, agentId = V2_AGENT) {
  const { contextId } = await prepareToolExecutionContextForSpecificTools(
    ["Memory"],
    { runtimeContext: { agentId } },
  );
  const result = await executeTool(
    "Memory",
    { path },
    { toolContextId: contextId },
  );
  return { status: result.status, text: String(result.toolReturn) };
}

describe("Memory tool", () => {
  beforeAll(async () => {
    await settingsManager.initialize();
    for (const agentId of [LOCAL_AGENT, V2_AGENT, V1_AGENT]) {
      settingsManager.setMemfsEnabled(agentId, true);
    }
    settingsManager.setMemfsEnabled(MEMFS_OFF_AGENT, false);

    const v2 = memoryDir(V2_AGENT);
    mkdirSync(v2, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: v2 });
    write(v2, "MEMORY.md", "# Memory\n");
    write(v2, "persona.md", "---\ndescription: Root core file.\n---\nI am.\n");
    write(
      v2,
      "reference/MEMORY.md",
      "# Reference\n\nDesign decisions by [area](reference/a.md).\n\n- a\n",
    );
    write(
      v2,
      "reference/old.md",
      "---\ndescription: Committed first.\n---\nold\n",
    );
    write(memoryDir(LOCAL_AGENT), "MEMORY.md", "# Memory\n");
    write(
      v2,
      "history/log.md",
      "---\ndescription: Log\n---\nfirst\nsecond\n\nlast\n",
    );
    commit(v2, "old", "2026-04-26T00:00:00Z");
    write(
      v2,
      "reference/area/MEMORY.md",
      "# Area\n\nArea summary paragraph.\n",
    );
    write(v2, "reference/area/leaf.md", "leaf\n");
    write(
      v2,
      "reference/new.md",
      "---\ndescription: Committed last.\n---\nnew\n",
    );
    write(
      v2,
      "history/log.md",
      "---\ndescription: Log\n---\nfirst\nsecond\n\nadded\n\nmore\nlast\n",
    );
    write(v2, "history/draft.md", "original\n");
    write(v2, "history/wide.md", "x".repeat(LIMITS.READ_MAX_CHARS_PER_LINE));
    write(v2, "history/long.md", "line\n".repeat(2100));
    commit(v2, "new", "2026-06-01T00:00:00Z");
    for (let i = 0; i < 11; i++) write(v2, `bulk/f${i}.md`, `${i}\n`);
    write(
      v2,
      "bulk/long.md",
      `${Array.from({ length: 2_100 }, (_, i) => `line ${i}`).join("\n")}\n`,
    );
    write(v2, "skills/demo/SKILL.md", "---\nname: demo\n---\n");

    write(memoryDir(V1_AGENT), "system/persona.md", "legacy\n");
    write(memoryDir(MEMFS_OFF_AGENT), "MEMORY.md", "# Memory\n");
  });

  beforeEach(() => {
    setSystemTime(new Date("2026-06-01T20:01:00-04:00"));
  });

  afterEach(() => {
    setSystemTime();
    clearCapturedToolExecutionContexts();
  });

  afterAll(() => {
    for (const agentId of [LOCAL_AGENT, V2_AGENT, V1_AGENT, MEMFS_OFF_AGENT]) {
      rmSync(join(memoryDir(agentId), ".."), { recursive: true, force: true });
    }
  });

  test("keeps paths relative to the memory directory", async () => {
    const { status, text } = await callMemory("reference/new.md");
    expect(status).toBe("success");
    expect(text).toContain(
      '<memory_content path="reference/new.md" last_edited="2026-06-01 (1d ago)"',
    );
    expect(text).toContain(
      "older summaries often lag newer entries or recent activity",
    );
    expect(text).toContain(
      "check newer entries and verify against the live source.",
    );
    expect(text).toContain("new");
    expect(text).toEndWith(`</memory_content>${MEMORY_STALENESS_REMINDER}`);
  });

  test("directory reads add the stale reminder only with an index", async () => {
    const indexed = await callMemory("reference");
    expect(indexed.text).toContain(
      '<file last_edited="2026-04-26 (37d ago)" description="Committed first.">reference/old.md</file>',
    );
    expect(indexed.text).toContain(
      '<directory last_edited="2026-06-01 (1d ago)" description="Area summary paragraph.">reference/area</directory>',
    );
    expect(indexed.status).toBe("success");
    expect(indexed.text).toEndWith(
      `</memory_content>${MEMORY_STALENESS_REMINDER}`,
    );
    expect(summarizeMemoryRead(indexed.text)).toEqual({
      kind: "directory",
      hasIndex: true,
      files: 2,
      dirs: 1,
    });

    const bare = await callMemory("bulk");
    expect(bare.status).toBe("success");
    expect(bare.text).toEndWith("</memory_content>");
    expect(bare.text).not.toContain(MEMORY_STALENESS_REMINDER);
    expect(summarizeMemoryRead(bare.text)).toMatchObject({
      kind: "directory",
      hasIndex: false,
    });
  });

  test("dates Markdown only when the content date changes and keeps source line counts", async () => {
    const { text } = await callMemory("history/log.md");
    expect(text).toContain(
      "\n---\ndescription: Log\n---\n[2026-04-26, 37d ago] first\nsecond\n\n[2026-06-01, 1d ago] added\n\nmore\n[2026-04-26, 37d ago] last\n</memory_content>",
    );
    const long = await callMemory("history/long.md");
    expect(long.text).toContain("[2026-06-01, 1d ago] line\nline");
    expect(long.text).toContain("showing lines 1-2000 of 2100 total lines");
  });

  test("counts today's blame marker toward the line limit", async () => {
    setSystemTime(new Date("2026-06-01T23:59:59Z"));
    const { text } = await callMemory("history/wide.md");
    const prefix = "[2026-06-01, today] ";
    expect(text).toContain('last_edited="2026-06-01 (today)"');
    expect(text).toContain(
      `${prefix}${"x".repeat(LIMITS.READ_MAX_CHARS_PER_LINE - prefix.length)}... [line truncated]`,
    );
  });

  test("clamps future modification dates on uncommitted lines to today", async () => {
    const root = memoryDir(V2_AGENT);
    write(root, "history/draft.md", "original\nnew line\n");
    const date = new Date("2026-07-01T12:00:00Z");
    utimesSync(join(root, "history/draft.md"), date, date);
    const { text } = await callMemory("history/draft.md");
    expect(text).toContain(
      'last_edited="2026-07-01 (today)">\n[2026-06-01, 1d ago] original\n[2026-07-01, today] new line',
    );
  });

  test("uses filesystem dates without blame for untracked and non-Git notes", async () => {
    for (const agent of [V2_AGENT, LOCAL_AGENT]) {
      const root = memoryDir(agent);
      write(root, "local/note.md", "plain\n");
      const date = new Date("2025-03-01T23:00:00-04:00");
      utimesSync(join(root, "local/note.md"), date, date);
      mkdirSync(join(root, "local/empty"), { recursive: true });
      const file = await callMemory("local/note.md", agent);
      expect(file.text).toContain(
        'last_edited="2025-03-02 (457d ago)">\nplain\n</memory_content>',
      );
      const listing = await callMemory("local", agent);
      expect(listing.text).toContain(
        '<file last_edited="2025-03-02 (457d ago)">local/note.md</file>',
      );
      expect(listing.text).toContain("<directory>local/empty</directory>");
    }
  });

  test.skipIf(process.platform === "win32")(
    "nested index and description reads stay inside the memory checkout",
    async () => {
      const root = memoryDir(V2_AGENT);
      const external = join(memoryDir(V1_AGENT), "private.md");
      writeFileSync(
        external,
        "---\ndescription: private text\n---\nprivate text",
      );
      mkdirSync(join(root, "linked", "child"), { recursive: true });
      symlinkSync(external, join(root, "linked", "child", "MEMORY.md"));
      const listing = await callMemory("linked");
      expect(listing.status).toBe("success");
      expect(listing.text).not.toContain("private text");
      const child = await callMemory("linked/child");
      expect(child.status).toBe("error");
      expect(child.text).not.toContain("private text");
    },
  );

  test("rejects root, skills, escapes, and suggests root-relative paths", async () => {
    write(
      memoryDir(V2_AGENT),
      "bulk/huge.md",
      "x".repeat(10 * 1024 * 1024 + 1),
    );
    const cases: Array<[string, string]> = [
      ["bulk/huge.md", "is too large: 10485761 bytes"],
      ["", "memory root is already in your context"],
      ["persona.md", "root core memory and is already in your context"],
      ["skills/demo", 'Use Skill("demo")'],
      ["../other", "Invalid memory path"],
      ["/etc", "relative to the memory directory"],
      ["reference/new", "Did you mean reference/new.md?"],
      ["leaf.md", "Did you mean reference/area/leaf.md?"],
    ];
    for (const [path, message] of cases) {
      const { status, text } = await callMemory(path);
      expect(status).toBe("error");
      expect(text).toContain(message);
    }
  });
});
