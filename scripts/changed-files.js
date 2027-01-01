import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

function git(...args) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

export function diffBase() {
  if (process.env.CHECK_BASE) return process.env.CHECK_BASE;
  const result = spawnSync("git", ["merge-base", "origin/main", "HEAD"], {
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : "HEAD";
}

export function changedFiles() {
  const base = diffBase();
  const tracked = git(
    "diff",
    "--name-only",
    "-z",
    base,
    "--",
    "src",
    "scripts",
  );
  const untracked = new Set(
    git(
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      "src",
      "scripts",
    ).split("\0"),
  );
  const files = [...new Set([...tracked.split("\0"), ...untracked])].filter(
    (file) => file && existsSync(file),
  );
  return { base, files, untracked };
}

export function addedRanges(base, file) {
  const diff = git(
    "--literal-pathspecs",
    "diff",
    "--no-ext-diff",
    "--no-color",
    "-U0",
    base,
    "--",
    file,
  );
  return [...diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, start, count = "1"]) => [
      Number(start),
      Number(start) + Number(count) - 1,
    ])
    .filter(([start, end]) => end >= start);
}
