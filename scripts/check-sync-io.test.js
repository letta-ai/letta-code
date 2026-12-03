import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { auditRuntime, compareSites, findSyncCalls } from "./check-sync-io.js";

function inspect(source) {
  const options = { noResolve: true, noLib: true, types: [] };
  const host = ts.createCompilerHost(options);
  const file = ts.createSourceFile(
    "fixture.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  host.getSourceFile = () => file;
  const checker = ts
    .createProgram([file.fileName], options, host)
    .getTypeChecker();
  return findSyncCalls(file, checker);
}

test("resolves builtin bindings, destructuring and aliases at the call site", () => {
  const calls = inspect(`
    import { writeFileSync, fsyncSync as flush } from "node:fs";
    import * as cp from "child_process";
    import * as files from "node:fs";
    import fs from "fs";
    const disk = require("node:fs");
    const { readFileSync: read } = disk;
    const { spawnSync: spawn } = require("node:child_process");
    writeFileSync("x", ""); flush(1); cp.execFileSync("x"); fs.statSync("x");
    disk["openSync"]("x"); read("x"); spawn("x"); Atomics.wait(a, 0, 0);
    files.renameSync("a", "b"); require("fs").unlinkSync("a");
    function shadow(fs, flush, Atomics) { fs.statSync("x"); flush(1); Atomics.wait(a); }
    const canonical = fs.realpathSync.native.bind(fs);
    canonical("x"); globalThis.Atomics.wait(a, 0, 0); Bun.spawnSync(["x"]);
    function mockRequire(require) { require("fs").readFileSync("x"); }
    fs.promises.readFile("x"); Atomics.waitAsync(a, 0, 0);
  `);
  expect(calls.map((call) => call.site.split("(")[0])).toEqual([
    "<module> fs.writeFileSync",
    "<module> fs.fsyncSync",
    "<module> child_process.execFileSync",
    "<module> fs.statSync",
    "<module> fs.openSync",
    "<module> fs.readFileSync",
    "<module> child_process.spawnSync",
    "<module> Atomics.wait",
    "<module> fs.renameSync",
    "<module> fs.unlinkSync",
    "<module> fs.realpathSync.native",
    "<module> Atomics.wait",
    "<module> Bun.spawnSync",
  ]);
});

test("allowances survive line moves and cannot mask a replacement, removal or extra call", () => {
  const base =
    'import { fsyncSync } from "fs"; function save(fd) { fsyncSync(fd); }';
  const expected = { file: inspect(base).map((call) => call.site) };
  expect(compareSites(expected, { file: inspect(`\n${base}`) })).toEqual([]);
  expect(
    compareSites(expected, { file: inspect(base.replace("save", "other")) }),
  ).toHaveLength(2);
  expect(
    compareSites(expected, { file: inspect(`${base} fsyncSync(2);`) }),
  ).toHaveLength(1);
  expect(compareSites(expected, {})).toHaveLength(1);
});

test("records sync callback bindings and counts a nested direct invocation once", () => {
  const calls = inspect(`
    import { readFileSync as read } from "node:fs";
    import * as files from "fs";
    paths.map(read); register(event, files.statSync.bind(files));
    consume(read(path)); paths.map(files.promises.readFile);
    function shadow(read) { paths.map(read); }
  `);
  expect(calls.map(({ site }) => site)).toEqual([
    "<module> fs.readFileSync as paths.map argument 1",
    "<module> fs.statSync as register argument 2",
    "<module> fs.readFileSync(path)",
  ]);
});

test("tracks blocking Bun and zlib bindings, including conditional decoder selection", () => {
  const calls = inspect(`
    import { sleepSync as pause } from "bun";
    import * as zip from "node:zlib";
    import { deflateSync as compress } from "zlib";
    const { brotliCompressSync: brotli } = require("node:zlib");
    Bun.sleepSync(10); pause(10); require("bun").sleepSync(10);
    const { sleepSync } = globalThis.Bun;
    sleepSync(10);
    zip.gzipSync(data); compress(data); brotli(data);
    const decode = gzip ? zip.gunzipSync : raw ? zip.inflateSync : zip.brotliDecompressSync;
    decode(data);
    (await import("node:zlib")).unzipSync(data);
    Bun.sleep(10); zip.gzip(data, callback);
    function local(Bun, zip) { Bun.sleepSync(10); zip.gzipSync(data); }
  `);
  expect(calls.map(({ site }) => site)).toEqual([
    ...Array(4).fill("<module> Bun.sleepSync(10)"),
    "<module> zlib.gzipSync(data)",
    "<module> zlib.deflateSync(data)",
    "<module> zlib.brotliCompressSync(data)",
    "<module> zlib.brotliDecompressSync|zlib.gunzipSync|zlib.inflateSync(data)",
    "<module> zlib.unzipSync(data)",
  ]);
});

test("recognizes cross-spawn and Execa sync helpers without flagging unrelated sync methods", () => {
  const calls = inspect(`
    import spawn from "cross-spawn";
    import * as exec from "execa";
    import { execaSync as run, $ } from "execa";
    const { sync: start } = require("cross-spawn");
    spawn.sync(cmd); start(cmd); require("cross-spawn").spawn.sync(cmd);
    run(cmd); exec.execaCommandSync(cmd); require("execa").sync(cmd);
    const command = $.sync;
    command\`echo hi\`;
    spawn(cmd); exec.execa(cmd); $.sync;
    const file = await fs.open(path); await file.sync();
    function local(spawn, run) { spawn.sync(cmd); run(cmd); }
  `);
  expect(calls.map(({ site }) => site)).toEqual([
    "<module> cross-spawn.sync(cmd)",
    "<module> cross-spawn.sync(cmd)",
    "<module> cross-spawn.spawn.sync(cmd)",
    "<module> execa.execaSync(cmd)",
    "<module> execa.execaCommandSync(cmd)",
    "<module> execa.sync(cmd)",
    "<module> execa.$.sync(`echo hi`)",
  ]);
});

test("walks first-party runtime imports, re-exports and literal loaders from the entry", async () => {
  const root = await mkdtemp(join(tmpdir(), "sync-io-graph-"));
  const sources = {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "preserve",
        moduleResolution: "bundler",
        paths: { "@/*": ["./src/*"], "shared/*": ["./shared/*"] },
      },
    }),
    "src/entry.ts": `
      /// <reference path="./runtime.d.ts" />
      import { read, gzipSync as zip, processes } from "@/adapters";
      import * as api from "@/adapters";
      import type { T } from "./only-types";
      export { type T } from "./only-types";
      import { createRequire as loader } from "node:module";
      const load = loader(import.meta.url);
      load("./common.cjs");
      function stub(require) { require("./unrelated"); }
      void import("shared/late");
      read(file); api.read(other);
      const facade = api;
      const { read: again } = facade;
      again(third); zip(data); processes.spawnSync(cmd);
      Bun.sleepSync(10); require("node:fs").fdatasyncSync(fd);
    `,
    "src/runtime.d.ts": `
      declare const Bun: { sleepSync(ms: number): void };
      declare function require(name: string): any;
    `,
    "src/adapters/index.ts": `
      export * from "./disk.js";
      export * from "node:zlib";
      export * from "node:fs";
      export * as processes from "node:child_process";
    `,
    "src/adapters/disk.ts": 'export { readFileSync as read } from "node:fs";',
    "src/common.cjs": 'require("./worker");',
    "src/worker.js": 'require("cross-spawn").sync(cmd);',
    "shared/late.ts": `
      import { gzipSync } from "zlib";
      import { existsSync } from "node:fs";
      gzipSync(data); paths.filter(existsSync); existsSync("control");
    `,
    "src/only-types.ts": "export type T = string; Bun.sleepSync(1);",
    "src/unrelated.ts": "Bun.sleepSync(2);",
  };
  try {
    for (const [name, contents] of Object.entries(sources)) {
      const path = join(root, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, contents);
    }
    const { files, actual } = auditRuntime(root, ["src/entry.ts"]);
    expect(
      [...files]
        .map((file) => relative(root, file).replaceAll("\\", "/"))
        .sort(),
    ).toEqual([
      "shared/late.ts",
      "src/adapters/disk.ts",
      "src/adapters/index.ts",
      "src/common.cjs",
      "src/entry.ts",
      "src/worker.js",
    ]);
    expect(
      compareSites(
        {
          "shared/late.ts": [
            "<module> zlib.gzipSync(data)",
            "<module> fs.existsSync as paths.filter argument 1",
            '<module> fs.existsSync("control")',
          ],
          "src/entry.ts": [
            "<module> fs.readFileSync(file)",
            "<module> fs.readFileSync(other)",
            "<module> fs.readFileSync(third)",
            "<module> zlib.gzipSync(data)",
            "<module> child_process.spawnSync(cmd)",
            "<module> Bun.sleepSync(10)",
            "<module> fs.fdatasyncSync(fd)",
          ],
          "src/worker.js": ["<module> cross-spawn.sync(cmd)"],
        },
        actual,
      ),
    ).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
