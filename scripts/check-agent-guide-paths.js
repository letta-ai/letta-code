#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const trackedFiles = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
  { encoding: "utf8" },
)
  .split("\0")
  .filter(Boolean);
const topLevelEntries = new Set(trackedFiles.map((file) => file.split("/")[0]));
const guides = trackedFiles.filter((file) => /(?:^|\/)AGENTS\.md$/u.test(file));

function repoPathCandidate(token, guideDir) {
  if (!token.includes("/") || token.startsWith("/")) return null;
  if (/[*<>{}$~]|:\/\//u.test(token)) return null;
  const candidate = token.replace(/[:#].*$/u, "").replace(/\/$/u, "");
  const firstSegment = candidate.split("/")[0];
  if (topLevelEntries.has(firstSegment)) return candidate;
  if (guideDir !== "." && existsSync(path.join(guideDir, firstSegment)))
    return candidate;
  return null;
}

const failures = [];

for (const guide of guides) {
  if (!existsSync(guide)) continue;
  const guideDir = path.dirname(guide);
  const lines = readFileSync(guide, "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(/`([^`\s]+)`/gu)) {
      const candidate = repoPathCandidate(match[1], guideDir);
      if (!candidate) continue;
      if (existsSync(candidate) || existsSync(path.join(guideDir, candidate)))
        continue;
      failures.push(`${guide}:${index + 1}: ${match[1]} does not exist`);
    }
  }
}

if (failures.length > 0) {
  console.error("Agent guide path check failed:\n");
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

console.log(`Checked ${guides.length} files for agent guide paths`);
