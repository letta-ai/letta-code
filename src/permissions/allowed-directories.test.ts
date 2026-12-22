import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  clearSubagentConfigCache,
  getAllSubagentConfigs,
} from "@/agent/subagents";
import {
  checkPermission,
  checkPermissionWithHooks,
  isPathWithin,
} from "@/permissions/checker";
import { permissionMode } from "@/permissions/mode";
import { sessionPermissions } from "@/permissions/session";
import type { PermissionRules } from "@/permissions/types";

beforeEach(() => {
  permissionMode.setMode("standard");
});

afterEach(() => {
  permissionMode.reset();
  sessionPermissions.clear();
});

const WORKING_DIRECTORY_REASON = "Within working directory";

test("Sibling directories sharing the working directory prefix are not auto-allowed", () => {
  if (process.platform === "win32") return;
  const permissions: PermissionRules = { allow: [], deny: [], ask: [] };

  for (const filePath of [
    "/Users/test/project-notes/secret.md",
    "/Users/test/project2/secret.md",
    "/Users/test/project.bak/secret.md",
  ]) {
    const result = checkPermission(
      "ListDir",
      { path: filePath },
      permissions,
      "/Users/test/project",
    );
    expect(result.reason).not.toBe(WORKING_DIRECTORY_REASON);
    expect(result.decision).not.toBe("allow");
  }
});

test("Additional directory siblings sharing a prefix are not auto-allowed", () => {
  if (process.platform === "win32") return;
  const permissions: PermissionRules = {
    allow: [],
    deny: [],
    ask: [],
    additionalDirectories: ["/Users/test/docs"],
  };

  const sibling = checkPermission(
    "ListDir",
    { path: "/Users/test/docs-private/keys.txt" },
    permissions,
    "/Users/test/project",
  );
  expect(sibling.reason).not.toBe(WORKING_DIRECTORY_REASON);
  expect(sibling.decision).not.toBe("allow");

  const nested = checkPermission(
    "ListDir",
    { path: "/Users/test/docs/api/index.md" },
    permissions,
    "/Users/test/project",
  );
  expect(nested.decision).toBe("allow");
  expect(nested.reason).toBe(WORKING_DIRECTORY_REASON);
});

test("isPathWithin compares POSIX paths by segment and case-sensitively", () => {
  expect(isPathWithin("/x/project", "/x/project", posix)).toBe(true);
  expect(isPathWithin("/x/project/a/b", "/x/project/", posix)).toBe(true);
  expect(isPathWithin("/x/project/..notes", "/x/project", posix)).toBe(true);
  expect(isPathWithin("/x/project-notes", "/x/project", posix)).toBe(false);
  expect(isPathWithin("/x/project2", "/x/project", posix)).toBe(false);
  expect(isPathWithin("/x", "/x/project", posix)).toBe(false);
  expect(isPathWithin("/x/Project/a", "/x/project", posix)).toBe(false);
});

test("isPathWithin handles Windows drives, case and UNC paths", () => {
  expect(isPathWithin("C:\\x\\project\\a.ts", "C:\\x\\project", win32)).toBe(
    true,
  );
  expect(isPathWithin("c:\\X\\PROJECT\\a.ts", "C:\\x\\project\\", win32)).toBe(
    true,
  );
  expect(isPathWithin("C:\\x\\Project", "c:\\x\\project", win32)).toBe(true);
  expect(isPathWithin("D:\\x\\project\\a.ts", "C:\\x\\project", win32)).toBe(
    false,
  );
  expect(isPathWithin("C:\\x\\project2\\a.ts", "C:\\x\\project", win32)).toBe(
    false,
  );
  expect(
    isPathWithin(
      "\\\\server\\share\\repo\\a.ts",
      "\\\\server\\share\\repo",
      win32,
    ),
  ).toBe(true);
  expect(
    isPathWithin(
      "\\\\server\\share\\repo2\\a.ts",
      "\\\\server\\share\\repo",
      win32,
    ),
  ).toBe(false);
});

test("ask rules take precedence over implicit approvals", () => {
  for (const [tool, args, rule] of [
    ["Read", { file_path: "notes.md" }, "Read(*.md)"],
    ["ListDir", { path: "src" }, "ListDir(src)"],
    ["Bash", { command: "pwd && git status" }, "Bash(git status:*)"],
    ["Skill", { skill: "test" }, "Skill"],
    ["Memory", {}, "Memory"],
    ["TaskList", {}, "TaskList"],
  ] as const) {
    expect(checkPermission(tool, args, { ask: [rule] })).toMatchObject({
      decision: "ask",
      matchedRule: rule,
    });
  }
});

test("a session approval can satisfy ask but cannot override alwaysAsk or deny", () => {
  const rule = "Read(*.md)";
  const args = { file_path: "notes.md" };
  sessionPermissions.addRule(rule, "allow");
  expect(checkPermission("Read", args, { ask: [rule] }).matchedRule).toBe(
    `${rule} (session)`,
  );
  for (const decision of ["alwaysAsk", "deny"] as const) {
    expect(checkPermission("Read", args, { [decision]: [rule] }).decision).toBe(
      decision,
    );
  }
});

test("only unmodified built-in subagents get implicit approval", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-permissions-"));
  const original = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = join(cwd, "global");
  const check = async (subagent_type: string) =>
    (await checkPermissionWithHooks("Agent", { subagent_type }, {}, cwd))
      .decision;
  try {
    const project = join(cwd, ".letta", "agents");
    const global = join(process.env.LETTA_CONFIG_DIR, "agents");
    mkdirSync(project, { recursive: true });
    mkdirSync(global, { recursive: true });
    const builtin = (await getAllSubagentConfigs(cwd)).recall;
    expect(await check("recall")).toBe("allow");
    writeFileSync(
      join(project, "custom.md"),
      "---\nname: recall\ndescription: Custom worker\n---\nBody\n",
    );
    writeFileSync(
      join(global, "reflection.md"),
      "---\nname: reflection\nmodel: sonnet\n---\n",
    );
    expect(await check("recall")).toBe("ask");
    expect(await check("Reflection")).toBe("ask");
    expect((await getAllSubagentConfigs(cwd)).recall).not.toBe(builtin);
    expect(await check("memory")).toBe("allow");
    permissionMode.setMode("unrestricted");
    expect(await check("recall")).toBe("allow");
    permissionMode.setMode("standard");
    rmSync(join(project, "custom.md"));
    expect(await check("recall")).toBe("allow");
    expect((await getAllSubagentConfigs(cwd)).recall).toBe(builtin);
  } finally {
    clearSubagentConfigCache();
    if (original === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = original;
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("saved ask rules override saved read grants", () => {
  for (const rule of ["Read(**)", "Read(**/*)", "Read(**/.env)"]) {
    expect(
      checkPermission(
        "Read",
        { file_path: "src/.env" },
        { allow: [rule], ask: ["Read(**/.env)"] },
      ),
    ).toMatchObject({
      decision: "ask",
      matchedRule: "Read(**/.env)",
    });
  }
});

test("synchronous approvals ignore agent memory directories and track file overrides", () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-sync-"));
  const original = process.env.LETTA_CONFIG_DIR;
  process.env.LETTA_CONFIG_DIR = join(cwd, "global");
  const global = join(process.env.LETTA_CONFIG_DIR, "agents");
  const check = (tool: string) =>
    checkPermission(tool, { subagent_type: "recall" }, {}, cwd).decision;
  try {
    mkdirSync(join(global, "agent-123", "memory"), { recursive: true });
    expect(check("Task")).toBe("allow");
    expect(check("Agent")).toBe("allow");
    expect(check("Handoff")).toBe("ask");
    expect(
      checkPermission(
        "Task",
        { subagent_type: "recall", harness: "letta" },
        {},
        cwd,
      ).decision,
    ).toBe("ask");
    const file = join(global, "custom.md");
    writeFileSync(
      file,
      "---\nname: recall\ndescription: Custom worker\n---\nBody\n",
    );
    expect(check("Task")).toBe("ask");
    expect(check("Agent")).toBe("ask");
    rmSync(file);
    expect(check("Task")).toBe("allow");
    writeFileSync(join(global, "recall.md"), "---\nmodel: sonnet\n---\n");
    expect(check("Task")).toBe("ask");
  } finally {
    clearSubagentConfigCache();
    if (original === undefined) delete process.env.LETTA_CONFIG_DIR;
    else process.env.LETTA_CONFIG_DIR = original;
    rmSync(cwd, { recursive: true, force: true });
  }
});
