const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const { classify } = require("./classify-ci.cjs");

const pr = { title: "Update tests", labels: [] };
const jobs = Bun.YAML.parse(
  readFileSync(".github/workflows/ci.yml", "utf8"),
).jobs;
const selection = (result) =>
  Object.keys(result).filter((key) => key.startsWith("run_") && result[key]);

test("documentation and release fast paths", () => {
  const docs = classify(pr, ["docs/guide.md", "README.md"], 0);
  assert.equal(docs.docs_only, true);
  assert.equal(docs.heavy, false);
  for (const path of [
    "src/skills/example.md",
    ".github/template.md",
    "docs/bun.lock",
    "docs/example.ts",
    "unknown",
  ]) {
    assert.equal(classify(pr, ["README.md", path], 0).docs_only, false);
  }
  const release = classify(
    { ...pr, title: "chore: bump version to 1.2.3" },
    ["package.json"],
    0,
  );
  assert.equal(release.release_only, true);
  assert.equal(release.heavy, false);
});

test("platform and specialist selectors", () => {
  for (const [file, keys] of Object.entries({
    "src/version.ts": [],
    "src/utils/fs.ts": ["windows"],
    "src/sandbox/policy.ts": ["windows", "macos"],
    "python/build.py": ["windows", "macos", "arm64"],
    "src/tools/impl/cursor-worker.ts": ["workers"],
    "src/updater/index.ts": ["update_chain"],
    "src/agent/stream.ts": ["headless_live"],
  })) {
    const result = classify(pr, [file], 10);
    assert.equal(result.heavy, true);
    assert.deepEqual(
      selection(result),
      keys.map((key) => `run_${key}`),
    );
  }
  for (const [count, shards] of [
    [1, [1]],
    [41, [1, 2]],
    [121, [1, 2, 3, 4]],
  ]) {
    assert.deepEqual(classify(pr, ["src/version.ts"], count).shards, shards);
  }
});

test("full label, unavailable diff and main push", () => {
  for (const result of [
    classify({ ...pr, labels: [{ name: "ci:full" }] }, ["README.md"], 0),
    classify(pr, [], 0),
  ]) {
    assert.equal(selection(result).length, 6);
    assert.deepEqual(result.shards, [1, 2, 3, 4]);
    assert.equal(result.heavy, true);
  }
  const main = classify(undefined, [], 0);
  assert.deepEqual(main.shards, [1, 2, 3, 4]);
  assert.deepEqual(selection(main), []);
  assert.equal(main.heavy, true);
});

test("API and runner eligibility for forks, same-repo PRs and main", () => {
  const needs = { classify: { outputs: { heavy: "true" } } };
  for (const [event, head, api, runner] of [
    ["pull_request", "fork", false, "ubuntu-latest"],
    ["pull_request", "base", true, "depot-ubuntu-24.04"],
    ["push", "base", false, "ubuntu-latest"],
  ]) {
    const github = {
      event_name: event,
      actor: "contributor",
      repository: "base",
      event: { pull_request: { head: { repo: { full_name: head } } } },
    };
    const evaluate = (expression) =>
      Function(
        "github",
        "needs",
        `return (${expression.replace(/^\$\{\{|\}\}$/gu, "")})`,
      )(github, needs);
    assert.equal(evaluate(jobs.integration.if), api);
    assert.equal(evaluate(jobs.specialists.with.live), api);
    assert.equal(evaluate(jobs["linux-unit"].with.runner), runner);
  }
});

test("required gate includes every job and propagates failures and cancellations", () => {
  assert.deepEqual(
    jobs.required.needs.sort(),
    Object.keys(jobs)
      .filter((k) => k !== "required")
      .sort(),
  );
  for (const result of ["success", "skipped", "failure", "cancelled"]) {
    const { status } = spawnSync("bash", ["-c", jobs.required.steps[0].run], {
      env: {
        ...process.env,
        RESULTS: JSON.stringify({
          classify: { result: "success" },
          linux: { result },
        }),
      },
    });
    assert.equal(status === 0, ["success", "skipped"].includes(result));
  }
});

test("missing base ref falls back to the full PR suite", () => {
  const { mkdtempSync, writeFileSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const directory = mkdtempSync(join(tmpdir(), "ci-classify-"));
  try {
    const event = join(directory, "event.json");
    const output = join(directory, "output");
    writeFileSync(event, JSON.stringify({ pull_request: pr }));
    const child = spawnSync("node", ["scripts/classify-ci.cjs"], {
      env: {
        ...process.env,
        GITHUB_EVENT_PATH: event,
        GITHUB_OUTPUT: output,
        GITHUB_BASE_REF: "missing-base-for-classifier-test",
      },
    });
    assert.equal(child.status, 0);
    const result = Object.fromEntries(
      readFileSync(output, "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const [key, value] = line.split("=");
          return [key, JSON.parse(value)];
        }),
    );
    assert.equal(selection(result).length, 6);
    assert.equal(result.broad, true);
    assert.deepEqual(result.shards, [1, 2, 3, 4]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
