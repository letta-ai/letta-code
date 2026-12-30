import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkBrowserExports } from "./check-browser-exports.js";

let root;

function write(file, text) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function git(...args) {
  execFileSync("git", args, { cwd: root });
}

function run(script, args = [], env = {}) {
  return spawnSync("node", [join(import.meta.dir, script), ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      CHECK_BASE: "HEAD",
      ALLOW_BUN_LOCK_ONLY: "",
      ...env,
    },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "check-guards-"));
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        module: "preserve",
        moduleResolution: "bundler",
        paths: { "@/*": ["./src/*"] },
        noLib: true,
        types: [],
      },
    }),
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("browser exports follow value edges through barrels and cycles but skip types", () => {
  write(
    "package.json",
    JSON.stringify({
      exports: {
        "./channels/example": {
          browser: "./dist/channels-example.js",
          types: "./dist/types/channels-example.d.ts",
        },
        "./server": { import: "./dist/server.js" },
      },
    }),
  );
  write("src/channels-example.ts", 'export * from "./shared";');
  write(
    "src/backend/index.ts",
    "export type Data = string; export const value = 1;",
  );
  const safe = `
    import type { Stats } from "node:fs";
    import type { Message } from "@letta-ai/letta-client";
    import { type Data } from "@/backend";
    export { type Data } from "@/backend";
    export * from "@/channels-example";
  `;
  write("src/shared/index.ts", safe);
  expect(checkBrowserExports(root)).toBe(2);
  for (const [source, target] of [
    ['export { type Data, value } from "@/backend";', "src/backend/index.ts"],
    ['void import("node:http");', "node:http"],
    ['require("fs/promises");', "fs/promises"],
    ['import "@letta-ai/letta-client";', "@letta-ai/letta-client"],
    [
      'import "@earendil-works/pi-ai/providers";',
      "@earendil-works/pi-ai/providers",
    ],
  ]) {
    write("src/shared/index.ts", source);
    expect(() => checkBrowserExports(root)).toThrow(
      `src/channels-example.ts -> src/shared/index.ts -> ${target}`,
    );
  }
});

function commitFixture() {
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-qm",
    "base",
  );
}

test("changed lines catch new assertions, inline types, equality and typed union narrowing", () => {
  const old = "const old = x as unknown as T;\n";
  write(
    "src/model.ts",
    "export type Result = { ok: true } | { error: string };",
  );
  write("src/check.ts", old);
  commitFixture();
  write(
    "src/check.ts",
    `${old}
    import type { Result } from "@/model";
    declare const result: Result;
    if ("error" in result) throw result.error;
    const same = JSON.stringify(a)
      !== JSON.stringify(b);
    declare const raw: unknown;
    if (raw && typeof raw === "object" && "x" in raw) log(raw);
    const note = "as unknown as";
    void import("./model");
  `,
  );
  git("add", "src/check.ts");
  write(
    "src/new file.ts",
    `
    type Item = import("./model").Result;
    const item = (value as unknown) as Item;
  `,
  );
  const result = run("check-changed-lines.js");
  expect(result.status).toBe(1);
  expect(result.stderr.trim().split("\n").sort()).toEqual([
    expect.stringContaining("src/check.ts:5: Narrow typed unions"),
    expect.stringContaining("src/check.ts:6: Compare values"),
    expect.stringContaining("src/new file.ts:2: Use a top-level"),
    expect.stringContaining("src/new file.ts:3: Avoid double assertions"),
  ]);
});

test("an unstaged manifest cannot excuse a staged lockfile change", () => {
  write("bun.lock", "original");
  write("package.json", "{}");
  commitFixture();
  write("bun.lock", "changed");
  git("add", "bun.lock");
  const script = "check-lockfile.js";
  expect(run(script).status).toBe(1);
  write("package.json", '{"dependencies": {}}');
  expect(run(script, ["--staged"]).status).toBe(1);
  expect(run(script, ["--staged"], { ALLOW_BUN_LOCK_ONLY: "1" }).status).toBe(
    0,
  );
  git("add", "package.json");
  expect(run(script, ["--staged"]).status).toBe(0);
});
