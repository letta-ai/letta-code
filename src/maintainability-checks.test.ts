import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const repoRoot = process.cwd();
let fixtureRoot: string | null = null;

function createFixtureRoot(prefix: string): void {
  fixtureRoot = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(fixtureRoot, "src"), { recursive: true });
  mkdirSync(join(fixtureRoot, "scripts"), { recursive: true });
}

function writeFixtureFile(relativePath: string, contents: string): void {
  if (!fixtureRoot) throw new Error("fixture root not initialized");
  const filePath = join(fixtureRoot, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents);
}

function sourceLines(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `const value${index} = ${index};`,
  ).join("\n");
}

async function runChecker(scriptName: string): Promise<{
  exitCode: number;
  output: string;
}> {
  if (!fixtureRoot) throw new Error("fixture root not initialized");
  const proc = Bun.spawn({
    cmd: ["node", join(repoRoot, "scripts", scriptName)],
    cwd: fixtureRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
}

function setSizeFixture(lines: number, baseline?: number): void {
  writeFixtureFile("src/example.ts", sourceLines(lines));
  writeFixtureFile(
    "scripts/source-file-size-baseline.json",
    `${JSON.stringify(
      baseline === undefined ? {} : { "src/example.ts": baseline },
      null,
      2,
    )}\n`,
  );
}

function setOwnershipFixture(adapterSource: string): void {
  writeFixtureFile("scripts/listener-eviction-baseline.json", "{}");
  writeFixtureFile("src/channels/slack/adapter.ts", adapterSource);
  writeFixtureFile(
    "src/channels/slack/plugin.ts",
    'import { createSlackAdapter } from "./adapter";\nvoid createSlackAdapter;\n',
  );
}

afterEach(() => {
  if (fixtureRoot) {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = null;
  }
});

test("source size checker accepts a new file at the limit", async () => {
  createFixtureRoot("source-size-limit-");
  setSizeFixture(1000);

  const result = await runChecker("check-source-file-size.js");

  expect(result.exitCode).toBe(0);
  expect(result.output).toContain("maximum 1000 lines");
});

test("source size checker rejects a new oversized file", async () => {
  createFixtureRoot("source-size-oversized-");
  setSizeFixture(1001);

  const result = await runChecker("check-source-file-size.js");

  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("1001 lines exceeds the 1000-line limit");
});

test("source size checker freezes and ratchets legacy baselines", async () => {
  createFixtureRoot("source-size-ratchet-");
  setSizeFixture(1002, 1002);
  expect((await runChecker("check-source-file-size.js")).exitCode).toBe(0);

  setSizeFixture(1003, 1002);
  const growth = await runChecker("check-source-file-size.js");
  expect(growth.exitCode).toBe(1);
  expect(growth.output).toContain("grew from the 1002-line baseline");

  setSizeFixture(1001, 1002);
  const shrink = await runChecker("check-source-file-size.js");
  expect(shrink.exitCode).toBe(1);
  expect(shrink.output).toContain("ratchet the baseline down");
});

test("module ownership checker ratchets idle eviction at each owner", async () => {
  createFixtureRoot("module-ownership-evictions-");
  writeFixtureFile("src/channels/example/plugin.ts", "export {};");
  writeFixtureFile(
    "scripts/listener-eviction-baseline.json",
    JSON.stringify({ "queue.ts:drain": 1 }),
  );
  const file = "src/websocket/listener/queue.ts";
  const drain = "function drain() { evictConversationRuntimeIfIdle(runtime); }";
  writeFixtureFile(file, drain);
  expect((await runChecker("check-module-ownership.js")).exitCode).toBe(0);

  writeFixtureFile(file, drain.replace("drain", "other"));
  const moved = await runChecker("check-module-ownership.js");
  expect(moved.exitCode).toBe(1);
  expect(moved.output).toContain("queue.ts:other: no new idle eviction sites");
  expect(moved.output).toContain(
    "Lower the idle eviction allowance for queue.ts:drain by 1",
  );
});

test("module ownership checker permits the adapter's real entrypoints", async () => {
  createFixtureRoot("module-ownership-entrypoints-");
  setOwnershipFixture("export function createSlackAdapter(): void {}\n");

  const result = await runChecker("check-module-ownership.js");

  expect(result.exitCode).toBe(0);
});

test("module ownership checker rejects convenience adapter imports", async () => {
  createFixtureRoot("module-ownership-import-");
  setOwnershipFixture("export function createSlackAdapter(): void {}\n");
  writeFixtureFile(
    "src/channels/service.ts",
    'import { createSlackAdapter } from "./slack/adapter";\nvoid createSlackAdapter;\n',
  );

  const result = await runChecker("check-module-ownership.js");

  expect(result.exitCode).toBe(1);
  expect(result.output).toContain(
    "import ./slack/adapter from its owning module",
  );
});

test("module ownership checker rejects forwarding adapter exports", async () => {
  createFixtureRoot("module-ownership-forwarding-");
  setOwnershipFixture(
    'export { resolveSlackAccountDisplayName } from "./account-display";\nexport function createSlackAdapter(): void {}\n',
  );
  writeFixtureFile(
    "src/channels/slack/account-display.ts",
    "export function resolveSlackAccountDisplayName(): string { return 'Slack'; }\n",
  );

  const result = await runChecker("check-module-ownership.js");

  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("forwarding exports hide module ownership");
});

test("module ownership checker guards every channel adapter", async () => {
  createFixtureRoot("module-ownership-channels-");
  setOwnershipFixture("export function createSlackAdapter(): void {}\n");
  writeFixtureFile(
    "src/channels/discord/adapter.ts",
    "export function createDiscordAdapter(): void {}\n",
  );
  writeFixtureFile(
    "src/channels/discord/adapter.test.ts",
    'import { createDiscordAdapter } from "./adapter";\nvoid createDiscordAdapter;\n',
  );
  writeFixtureFile(
    "src/channels/service.ts",
    'import { createDiscordAdapter } from "@/channels/discord/adapter";\nvoid createDiscordAdapter;\n',
  );

  const result = await runChecker("check-module-ownership.js");

  expect(result.exitCode).toBe(1);
  expect(result.output.trim().split("\n").slice(2)).toEqual([
    "  src/channels/service.ts: import @/channels/discord/adapter from its owning module instead of src/channels/discord/adapter.ts",
  ]);
});

test("parent import checker rejects ../ specifiers except package.json", async () => {
  createFixtureRoot("parent-imports-");
  writeFixtureFile(
    "src/feature/view.ts",
    [
      'import packageJson from "../../package.json";',
      'import { local } from "./local";',
      "const lazy = await import(",
      '  "../shared/lazy"',
      ");",
      'export { helper } from "../shared/helper";',
      "void packageJson; void local; void lazy;",
    ].join("\n"),
  );

  const result = await runChecker("check-parent-imports.js");

  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("src/feature/view.ts:4: ../shared/lazy");
  expect(result.output).toContain("src/feature/view.ts:6: ../shared/helper");
  expect(result.output).not.toContain("package.json");
});

test("agent guide path checker rejects missing repo paths", async () => {
  createFixtureRoot("agent-guide-paths-");
  if (!fixtureRoot) throw new Error("fixture root not initialized");
  expect(
    Bun.spawnSync(["git", "init", "--quiet"], { cwd: fixtureRoot }).exitCode,
  ).toBe(0);
  writeFixtureFile("src/tools/run.ts", "export {};\n");
  writeFixtureFile("scripts/check.js", "export {};\n");
  writeFixtureFile(
    "src/tools/AGENTS.md",
    "See `run.ts`, `src/tools/run.ts:1`, `impl/gone.ts`, and `~/.letta/mods/`.\n",
  );
  writeFixtureFile(
    "AGENTS.md",
    "Use `src/tools/run.ts`, `scripts/missing.js`, `/reload`, and `owner/repo`.\n",
  );

  const result = await runChecker("check-agent-guide-paths.js");

  expect(result.exitCode).toBe(1);
  expect(result.output.trim().split("\n").slice(2)).toEqual([
    "  AGENTS.md:1: scripts/missing.js does not exist",
  ]);
});

test("comment checker distinguishes source comments from JSX text, literals, and directives", async () => {
  createFixtureRoot("code-comments-");
  if (!fixtureRoot) throw new Error("fixture root not initialized");
  expect(
    Bun.spawnSync(["git", "init", "--quiet"], { cwd: fixtureRoot }).exitCode,
  ).toBe(0);
  writeFixtureFile(
    "src/view.tsx",
    [
      "/// <reference types='bun' />",
      "const url = 'https://example.org';",
      "const literal = `/* // still text */`;",
      "const matcher = /[/*]+/g;",
      "const view = <p>// text {/* prose */}{literal}</p>;",
      "/** prose */",
      "// @ts-expect-error: fixture",
      "const value: number = url; // trailing prose",
    ].join("\n"),
  );
  writeFixtureFile(
    "src/typed.js",
    "#!/usr/bin/env node\n// @ts-check\n/** @type {number} */\nconst value = 1;\n",
  );
  writeFixtureFile(
    "vendor/example.js",
    "/*! Copyright 2026 Example */\n// eslint-disable-next-line no-console\nexport const value = 1;\n",
  );
  writeFixtureFile(
    "src/lint.ts",
    "// eslint-disable-next-line no-console\nexport const value = 1;\n",
  );
  const result = await runChecker("check-code-comments.js");
  expect(result.exitCode).toBe(1);
  expect(result.output.trim().split("\n")).toEqual([
    "src/lint.ts:1: remove prose comment",
    ...[5, 6, 8].map((line) => `src/view.tsx:${line}: remove prose comment`),
  ]);
});
