#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const { readFileSync, readdirSync } = require("node:fs");
const path = require("node:path");
const { shardTestFiles } = require("./test-sharding.cjs");
const {
  buildFamilyImpactIndex,
  getGitChangedFiles,
  planUnitTests,
  readPullRequestShas,
} = require("./unit-test-impact.cjs");

const dirs = [
  "src/agent",
  "src/auth",
  "src/backend",
  "src/cli",
  "src/cron",
  "src/experiments",
  "src/helpers",
  "src/hooks",
  "src/lsp",
  "src/mods",
  "src/permissions",
  "src/providers",
  "src/queue",
  "src/reminders",
  "src/sandbox",
  "src/skills",
  "src/telemetry",
  "src/test-utils",
  "src/tools",
  "src/tui",
  "src/types",
  "src/updater",
  "src/utils",
  "src/usage",
  "src/web",
  "src/websocket",
];

const isolationManifest = JSON.parse(
  readFileSync(path.join(__dirname, "isolated-unit-tests.json"), "utf8"),
);
const isolatedTests = isolationManifest.tests;
const isolatedPaths = new Set(isolatedTests.map((entry) => entry.path));

function findTestFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findTestFiles(full));
    } else if (
      entry.name.endsWith(".test.ts") ||
      entry.name.endsWith(".test.tsx")
    ) {
      results.push(full.replace(/\\/g, "/"));
    }
  }
  return results;
}

function findRootTestFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")),
    )
    .map((entry) => path.join(dir, entry.name).replace(/\\/g, "/"));
}

const allTestFiles = [
  ...dirs.flatMap((dir) => findTestFiles(dir)),
  ...findTestFiles("src/channels"),
  ...findRootTestFiles("src"),
  ...findTestFiles("scripts/codex-watch"),
  ...findTestFiles("scripts/claude-watch"),
  "scripts/unit-test-impact.test.cjs",
  "scripts/test-sharding.test.cjs",
].sort();
const discoveredPaths = new Set(allTestFiles);

for (const entry of isolatedTests) {
  if (!discoveredPaths.has(entry.path)) {
    throw new Error(
      `Isolated unit test is missing from the unit-test roots: ${entry.path}`,
    );
  }
  if (!Number.isInteger(entry.timeoutMs) || entry.timeoutMs <= 0) {
    throw new Error(`Invalid timeout for isolated unit test: ${entry.path}`);
  }
}

function runTests(files, timeoutMs, env = {}) {
  execFileSync("bun", ["test", ...files, "--timeout", String(timeoutMs)], {
    stdio: "inherit",
    env: { ...process.env, LETTA_CODE_TELEM: "0", ...env },
  });
}

function chunkByCommandLength(files, maxChars = 20000) {
  const chunks = [];
  let chunk = [];
  let chars = 0;

  for (const file of files) {
    const nextChars = file.length + 3;
    if (chunk.length > 0 && chars + nextChars > maxChars) {
      chunks.push(chunk);
      chunk = [];
      chars = 0;
    }
    chunk.push(file);
    chars += nextChars;
  }
  if (chunk.length > 0) {
    chunks.push(chunk);
  }
  return chunks;
}

function readSelectionShas() {
  const baseIndex = process.argv.indexOf("--base");
  const headIndex = process.argv.indexOf("--head");
  if (baseIndex !== -1 || headIndex !== -1) {
    if (baseIndex === -1 || headIndex === -1) {
      throw new Error("Both --base and --head are required");
    }
    const baseSha = process.argv[baseIndex + 1];
    const headSha = process.argv[headIndex + 1];
    if (!baseSha || !headSha) {
      throw new Error("Both --base and --head are required");
    }
    return { baseSha, headSha };
  }

  if (process.env.CI_FULL_UNIT === "true" || process.env.GITHUB_EVENT_NAME !== "pull_request") {
    return null;
  }
  if (!process.env.GITHUB_EVENT_PATH) {
    throw new Error("GITHUB_EVENT_PATH is required for pull request selection");
  }
  return readPullRequestShas(process.env.GITHUB_EVENT_PATH);
}

function selectTestFiles() {
  let shas;
  try {
    shas = readSelectionShas();
  } catch (error) {
    console.warn(
      `unit-test impact: running all tests because selection setup failed: ${error.message}`,
    );
    return allTestFiles;
  }

  if (!shas) {
    console.log(
      `unit-test impact: running all ${allTestFiles.length} tests outside a pull request`,
    );
    return allTestFiles;
  }

  try {
    const plan = planUnitTests({
      changedFiles: getGitChangedFiles(shas.baseSha, shas.headSha),
      allTestFiles,
      impactIndex: buildFamilyImpactIndex(),
    });
    console.log(
      `unit-test impact: ${plan.selectedTests.length}/${allTestFiles.length} tests (${plan.reason})`,
    );
    for (const selection of plan.selectedFamilies) {
      const shownReasons = selection.reasons.slice(0, 3);
      const hiddenReasonCount = selection.reasons.length - shownReasons.length;
      const suffix =
        hiddenReasonCount > 0 ? `; +${hiddenReasonCount} more` : "";
      console.log(`  ${selection.family}: ${shownReasons.join("; ")}${suffix}`);
    }
    if (plan.omittedTests.length > 0) {
      console.log(`  omitted: ${plan.omittedTests.length} unrelated tests`);
    }
    return plan.selectedTests;
  } catch (error) {
    console.warn(
      `unit-test impact: running all tests because planning failed: ${error.message}`,
    );
    return allTestFiles;
  }
}

const platformTestPatterns = [
  /^src\/(?:sandbox|hooks|updater)\//u,
  /[/-](?:windows|macos|darwin|linux|arm64|pty|process|spawn|launcher|package)[./-]/iu,
  /[/-](?:git|worktree|file-lock|shell|bash|exec-command)[./-]/iu,
  /\/(?:paths?|settings-manager-path|filesystem-tools|file-autocomplete|workspace-trust|agent-files|apply-patch)\b/u,
  /^src\/utils\/(?:bounded-child|checkout-readiness|disk-reserve|durable-lock|image-resize|machine-metadata|repository-checkout|secrets-store)/u,
  /^src\/permissions\/(?:allowed-directories|memory-|org-|permissions-matcher)/u,
  /^src\/(?:agent|cli|tools|permissions)\/.*\bsandbox\b/u,
  /^src\/(?:agent|cli)\/memory-(?:sync|post-turn-sync|operation|repository|filesystem\.test)/u,
  /^src\/cli\/(?:subcommands\/(?:listen-shutdown|listen-single-instance|mcp-serve-browser)|use-input-key-sequences)/u,
  /^src\/tools\/(?:secret-substitution|variables-substitution|impl\/(?:monitor\.|ripgrep-manager))/u,
  /^src\/websocket\/listener\/(?:file-commands|write-file-command|manual-instance-lock|state\/state-files|turn-cleanup-(?:memory-update|shared-memory))/u,
  /^src\/(?:auth\/desktop-credentials|lsp\/manager|mcp-client|mcp-oauth-storage|settings-manager-auth-cache|subcommand-exit)\.test\./u,
];

let exitCode = 0;
const shardIndex = process.argv.indexOf("--shard");
const shard = shardIndex === -1 ? undefined : (process.argv[shardIndex + 1] ?? "");
shardTestFiles([], shard);
let candidates = selectTestFiles();
if (process.env.CI_PLATFORM_UNIT === "true") {
  candidates = candidates.filter((file) =>
    platformTestPatterns.some((pattern) => pattern.test(file)),
  );
  console.log(`unit-test platform selection: ${candidates.length} files`);
}
const selectedTestFiles = shardTestFiles(candidates, shard);
if (shard) {
  console.log(`unit-test shard ${shard}: ${selectedTestFiles.length} files`);
}
const selectedTestPaths = new Set(selectedTestFiles);

for (const entry of isolatedTests.filter((entry) =>
  selectedTestPaths.has(entry.path),
)) {
  try {
    runTests([entry.path], entry.timeoutMs, entry.env);
  } catch (error) {
    exitCode = error.status ?? 1;
  }
}

const sharedProcessTests = selectedTestFiles.filter(
  (file) => !isolatedPaths.has(file),
);

for (const batch of chunkByCommandLength(sharedProcessTests)) {
  try {
    runTests(batch, 15000);
  } catch (error) {
    exitCode = error.status ?? 1;
  }
}

process.exit(exitCode);
