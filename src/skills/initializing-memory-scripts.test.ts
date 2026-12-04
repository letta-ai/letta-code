import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { renderSession } from "@/cli/subcommands/trajectories/review";
import { appendJournalEntry } from "@/tools/workflow/journal";
import { prepareHistory } from "./builtin/letta/initializing-memory/scripts/prepare-history.mjs";

const repoRoot = process.cwd();
const scriptsDir = join(
  repoRoot,
  "src",
  "skills",
  "builtin",
  "letta",
  "initializing-memory",
  "scripts",
);
const lettaCmd: [string, string] = [
  process.execPath,
  join(repoRoot, "src", "index.ts"),
];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "letta-init-history-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runScript(name: string, args: string[]) {
  const result = spawnSync("node", [join(scriptsDir, name), ...args], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function session(
  sessionId: string,
  file: string,
  project: string | undefined,
  startedAt: string,
  userMessages: number,
) {
  return {
    source: "codex",
    id: `native-${sessionId}`,
    sessionId,
    file,
    sourcePath: "/native",
    project,
    startedAt,
    records: 3,
    userMessages,
    assistantMessages: 1,
    toolCalls: 0,
    reasoningRecords: 0,
    bytes: 100,
    diagnostics: 0,
  };
}

function writeTrajectory(exportDir: string, file: string, text: string) {
  const path = join(exportDir, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify([
      { role: "meta", source: "codex", cwd: "/r" },
      { role: "user", content: text, timestamp: "2026-01-01T00:00:00Z" },
      { role: "assistant", content: "ok", timestamp: "2026-01-01T00:00:01Z" },
    ]),
  );
}

function makeExport(project: string): string {
  const exportDir = makeTempDir();
  writeTrajectory(exportDir, "codex/a.json", "always use uv");
  writeTrajectory(exportDir, "codex/b.json", "never push to main");
  writeTrajectory(exportDir, "codex/c.json", "unused");
  writeFileSync(
    join(exportDir, "manifest.json"),
    JSON.stringify({
      version: 1,
      generatedAt: "2026-01-02T00:00:00Z",
      outDir: exportDir,
      sources: { codex: { discovered: 5, exported: 4 } },
      errors: [{ source: "codex", sourcePath: "/bad", error: "no turns" }],
      sessions: [
        session("aaaa", "codex/a.json", project, "2026-01-01T09:00:00Z", 2),
        session("bbbb", "codex/b.json", project, "2026-01-03T09:00:00Z", 1),
        session("cccc", "codex/c.json", project, "2026-01-04T09:00:00Z", 0),
        session("dddd", "codex/missing.json", undefined, "2026-01-05", 1),
      ],
    }),
  );
  return exportDir;
}

function prepareWithCli(exportDir: string) {
  const outDir = makeTempDir();
  const result = runScript("prepare-history.mjs", [
    "--export",
    exportDir,
    "--out",
    outDir,
    "--letta",
    lettaCmd[0],
    "--letta-arg",
    lettaCmd[1],
  ]);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  return outDir;
}

function prepare(exportDir: string, maxSessions = 20): string {
  const outDir = makeTempDir();
  prepareHistory({
    exportDir,
    outDir,
    maxBytes: 200000,
    maxSessions,
    renderFile(dir: string, file: string, path: string) {
      try {
        const records = JSON.parse(readFileSync(join(dir, file), "utf8"));
        const text = `${renderSession(records, { tools: true })}\n`;
        writeFileSync(path, text);
        return { bytes: Buffer.byteLength(text) };
      } catch (error) {
        return { error: String(error) };
      }
    },
  });
  return outDir;
}

type Cohort = {
  id: string;
  repo: string | null;
  sessions: Array<{ sessionId: string; path: string; project: string }>;
};

function readCohorts(outDir: string): Cohort[] {
  return JSON.parse(readFileSync(join(outDir, "cohorts.json"), "utf8"))
    .historyCohorts;
}

describe("prepare-history.mjs", () => {
  test("renders sessions, builds cohorts, and records exclusions", () => {
    const project = makeTempDir();
    const outDir = prepare(makeExport(project));

    const cohorts = readCohorts(outDir);
    expect(cohorts).toHaveLength(1);
    expect(cohorts[0]?.repo).toBe(project);
    expect(cohorts[0]?.sessions.map((s) => s.sessionId)).toEqual([
      "aaaa",
      "bbbb",
    ]);
    const rendered = readFileSync(cohorts[0]?.sessions[0]?.path ?? "", "utf8");
    expect(rendered).toContain(">>> USER");
    expect(rendered).toContain("always use uv");

    const ledger = JSON.parse(
      readFileSync(join(outDir, "ledger.json"), "utf8"),
    );
    expect(ledger.manifestSessions).toBe(4);
    expect(ledger.assigned).toBe(2);
    expect(ledger.exportErrors).toHaveLength(1);
    expect(
      ledger.excluded.map((e: { sessionId: string; reason: string }) => [
        e.sessionId,
        e.reason.split(":")[0],
      ]),
    ).toEqual([
      ["cccc", "no user messages"],
      ["dddd", "render failed"],
    ]);
  });

  test("preserves the end of a long transcript rendered by the CLI", () => {
    const project = makeTempDir();
    const exportDir = makeExport(project);
    writeTrajectory(
      exportDir,
      "codex/a.json",
      `START-${"x".repeat(32_000)}-END`,
    );

    const outDir = prepareWithCli(exportDir);
    const first = readCohorts(outDir)
      .flatMap((c) => c.sessions)
      .find((s) => s.sessionId === "aaaa");
    const rendered = readFileSync(first?.path ?? "", "utf8");
    expect(rendered.length).toBeGreaterThan(32_000);
    expect(rendered).toContain("-END");
  });

  test("passes executable and script paths containing spaces as single arguments", () => {
    const scriptDir = join(makeTempDir(), "runtime with spaces");
    mkdirSync(scriptDir);
    const executable = join(
      scriptDir,
      process.platform === "win32" ? "bun.exe" : "bun",
    );
    if (process.platform === "win32") linkSync(process.execPath, executable);
    else symlinkSync(process.execPath, executable);
    const entry = join(scriptDir, "entry point.ts");
    writeFileSync(
      entry,
      `await import(${JSON.stringify(pathToFileURL(join(repoRoot, "src", "index.ts")).href)});`,
    );
    const outDir = makeTempDir();
    const result = runScript("prepare-history.mjs", [
      "--export",
      makeExport(makeTempDir()),
      "--out",
      outDir,
      "--letta",
      executable,
      "--letta-arg",
      entry,
      "--max-sessions",
      "1",
    ]);
    expect(result.status).toBe(0);
    expect(readCohorts(outDir)).toHaveLength(2);
    expect(readCohorts(outDir).flatMap((c) => c.sessions)).toHaveLength(2);
  });

  test("splits cohorts at the session cap with unique ids", () => {
    const project = makeTempDir();
    const outDir = prepare(makeExport(project), 1);

    const cohorts = readCohorts(outDir);
    expect(cohorts.map((c) => c.sessions.length)).toEqual([1, 1]);
    expect(new Set(cohorts.map((c) => c.id)).size).toBe(2);
  });

  test("fails with guidance when the export has no manifest", () => {
    const result = runScript("prepare-history.mjs", [
      "--export",
      makeTempDir(),
      "--out",
      makeTempDir(),
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("letta trajectories export");
  });
});

describe("history-coverage.mjs", () => {
  function writeJournal(entries: unknown[]): string {
    const path = join(makeTempDir(), "journal.jsonl");
    writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n"));
    return path;
  }

  test("counts SDK schema objects from the real Workflow journal writer, not raw JSON text", () => {
    const outDir = prepare(makeExport(makeTempDir()));
    const journal = join(makeTempDir(), "journal.jsonl");
    appendJournalEntry(journal, {
      callIndex: 0,
      label: "history:project-1",
      prompt: "Read cohort sessions",
      outcome: {
        failed: false,
        value: {
          sessionsRead: ["aaaa"],
          findings: [
            {
              claim: "Use bun:test",
              evidence: "Project test",
              sessionIds: ["aaaa"],
            },
          ],
        },
      },
    });
    appendJournalEntry(journal, {
      callIndex: 1,
      label: "history:project-2",
      prompt: "Read second session",
      outcome: {
        failed: true,
        value: null,
        error: "structured_output_error: missing sessionsRead",
      },
    });
    appendJournalEntry(journal, {
      callIndex: 2,
      label: "history:raw-text",
      prompt: "Unvalidated JSON text must not count",
      outcome: { failed: false, value: '{"sessionsRead":["bbbb"]}' },
    });
    const result = runScript("history-coverage.mjs", [
      "--prepared",
      outDir,
      "--journal",
      journal,
    ]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      analyzed: 1,
      unread: [{ sessionIds: ["bbbb"] }],
      allAssignedRead: false,
    });
  });

  test("reports unread sessions and writes retry cohorts", () => {
    const outDir = prepare(makeExport(makeTempDir()));
    const journal = writeJournal([
      {
        callIndex: 0,
        label: "history:x",
        outcome: { failed: false, value: { sessionsRead: ["aaaa"] } },
      },
      {
        callIndex: 1,
        label: "history:y",
        outcome: { failed: true, value: { sessionsRead: ["bbbb"] } },
      },
    ]);
    const retryOut = join(makeTempDir(), "retry.json");

    const result = runScript("history-coverage.mjs", [
      "--prepared",
      outDir,
      "--journal",
      journal,
      "--retry-out",
      retryOut,
    ]);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.analyzed).toBe(1);
    expect(report.excluded).toBe(2);
    expect(report.exportErrors).toBe(1);
    expect(report.allAssignedRead).toBe(false);
    expect(report.unread[0].sessionIds).toEqual(["bbbb"]);

    const retry = JSON.parse(readFileSync(retryOut, "utf8")).historyCohorts;
    expect(retry).toHaveLength(1);
    expect(
      retry[0].sessions.map((s: { sessionId: string }) => s.sessionId),
    ).toEqual(["bbbb"]);
  });

  test("combines follow-up journals and flags sessions dropped by hand", () => {
    const outDir = prepare(makeExport(makeTempDir()));
    const first = writeJournal([
      { outcome: { failed: false, value: { sessionsRead: ["aaaa"] } } },
    ]);
    const second = writeJournal([
      { outcome: { failed: false, value: { sessionsRead: ["bbbb"] } } },
    ]);

    const complete = JSON.parse(
      runScript("history-coverage.mjs", [
        "--prepared",
        outDir,
        "--journal",
        first,
        "--journal",
        second,
      ]).stdout,
    );
    expect(complete.analyzed).toBe(2);
    expect(complete.allAssignedRead).toBe(true);

    const cohortsPath = join(outDir, "cohorts.json");
    const cohorts = readCohorts(outDir);
    const firstCohort = cohorts[0];
    if (!firstCohort) throw new Error("expected a cohort");
    firstCohort.sessions = firstCohort.sessions.slice(0, 1);
    writeFileSync(cohortsPath, JSON.stringify({ historyCohorts: cohorts }));

    const dropped = JSON.parse(
      runScript("history-coverage.mjs", [
        "--prepared",
        outDir,
        "--journal",
        first,
      ]).stdout,
    );
    expect(dropped.droppedFromCohorts).toBe(1);
    expect(dropped.allAssignedRead).toBe(false);
  });
});
