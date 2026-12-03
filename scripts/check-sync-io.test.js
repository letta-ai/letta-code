import { expect, test } from "bun:test";
import ts from "typescript";
import { compareSites, findSyncCalls } from "./check-sync-io.js";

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
