const { execFileSync } = require("node:child_process");
const { appendFileSync, readFileSync } = require("node:fs");

const packaging =
  /^(?:package\.json$|bun\.lock$|build\.js$|python\/|\.github\/(?:workflows\/ci[^/]*\.yml$|actions\/)|scripts\/classify-ci\.cjs$)/u;
const shell =
  /^src\/.*(?:shell|bash|sandbox|auth|pty|keyring|credential|keychain|native-cli)/iu;
const selectors = {
  windows: [
    packaging,
    shell,
    /^src\/.*(?:process|spawn|file-lock|terminal|path|memory|filesystem|windows|file-system|\/fs[./-])/iu,
  ],
  macos: [packaging, shell],
  arm64: [packaging],
  workers: [
    /^scripts\/(?:codex|claude)-watch\//u,
    /^src\/(?:agent\/subagents\/|tools\/.*(?:opencode|codex|claude|cursor|antigravity|worker|remote-external|external-llm-trace|native-session))/iu,
  ],
  update_chain: [
    /^(?:src\/updater\/|build\.js$|package\.json$|scripts\/.*update-chain)/u,
  ],
  headless_live: [
    /^src\/(?:headless|cli\/subcommands\/|agent\/stream|providers?\/|.*(?:reflection|headless|provider|stream))/iu,
  ],
};

function classify(pr, files, count) {
  const full = pr?.labels.some(({ name }) => name === "ci:full");
  const broad = Boolean(pr && (full || !files.length));
  const docs_only = Boolean(
    pr &&
      files.length &&
      files.every((file) =>
        /^(?:docs\/.+\.(?:mdx?|rst|txt|png|jpe?g|gif|webp|svg)$|[^/]+\.md$)/u.test(
          file,
        ),
      ),
  );
  const release_only = Boolean(
    pr?.title.startsWith("chore: bump version to") &&
      files.length === 1 &&
      files[0] === "package.json",
  );
  const heavy = !pr || full || (!docs_only && !release_only);
  const outputs = { docs_only, release_only, heavy, broad };
  for (const [key, patterns] of Object.entries(selectors)) {
    outputs[`run_${key}`] = Boolean(
      pr &&
        heavy &&
        (broad ||
          files.some((file) => patterns.some((pattern) => pattern.test(file)))),
    );
  }
  const shards = !pr || broad || count > 120 ? 4 : count > 40 ? 2 : 1;
  outputs.total = shards;
  outputs.shards = Array.from({ length: shards }, (_, i) => i + 1);
  return outputs;
}

if (require.main === module) {
  const pr = JSON.parse(
    readFileSync(process.env.GITHUB_EVENT_PATH),
  ).pull_request;
  let files = [];
  let count = Infinity;
  if (pr) {
    try {
      const base = `origin/${process.env.GITHUB_BASE_REF}`;
      const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
      files = git(
        "diff",
        "--no-renames",
        "--name-only",
        "-z",
        `${base}...HEAD`,
        "--",
      )
        .split("\0")
        .filter(Boolean);
      if (
        classify(pr, files, count).heavy &&
        !pr.labels.some(({ name }) => name === "ci:full")
      ) {
        const mergeBase = git("merge-base", base, "HEAD").trim();
        const plan = JSON.parse(
          execFileSync(
            process.execPath,
            [
              "scripts/unit-test-impact.cjs",
              "--base",
              mergeBase,
              "--head",
              "HEAD",
            ],
            { encoding: "utf8" },
          ),
        );
        count = plan.mode === "selected" ? plan.selectedTests.length : Infinity;
      }
    } catch (error) {
      console.warn("Using broad CI coverage:", error.message);
      files = [];
    }
  }
  for (const [key, value] of Object.entries(classify(pr, files, count))) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `${key}=${JSON.stringify(value)}\n`,
    );
  }
}
module.exports = { classify };
