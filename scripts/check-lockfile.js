#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { diffBase } from "./changed-files.js";

const scope = process.argv.includes("--staged") ? "--cached" : diffBase();
const files = execFileSync(
  "git",
  [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    scope,
    "--",
    "bun.lock",
    "package.json",
  ],
  { encoding: "utf8" },
).split("\0");
if (
  files.includes("bun.lock") &&
  !files.includes("package.json") &&
  process.env.ALLOW_BUN_LOCK_ONLY !== "1"
) {
  console.error(
    "bun.lock changed without package.json. Remove accidental lockfile changes or set ALLOW_BUN_LOCK_ONLY=1 for an intentional refresh.",
  );
  process.exitCode = 1;
}
