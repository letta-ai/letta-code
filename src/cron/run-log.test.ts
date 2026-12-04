import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  appendCronRunLog,
  DEFAULT_CRON_RUN_LOG_KEEP_LINES,
  DEFAULT_CRON_RUN_LOG_MAX_BYTES,
  getCronRunLogPath,
  readCronRunLogEntries,
  readCronRunLogEntriesPage,
  resolveCronRunLogPath,
} from "@/cron/run-log";

const TEST_DIR = path.join(import.meta.dir, "__run_log_test_tmp__");
const origHome = process.env.LETTA_HOME;

beforeEach(() => {
  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true });
  }
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.LETTA_HOME = TEST_DIR;
});

afterEach(() => {
  if (existsSync(TEST_DIR)) {
    rmSync(TEST_DIR, { recursive: true });
  }
  if (origHome) process.env.LETTA_HOME = origHome;
  else delete process.env.LETTA_HOME;
});

describe("cron run log", () => {
  test("exports reference retention defaults", async () => {
    expect(DEFAULT_CRON_RUN_LOG_MAX_BYTES).toBe(2_000_000);
    expect(DEFAULT_CRON_RUN_LOG_KEEP_LINES).toBe(2_000);
  });

  test("resolves crons.json to sibling runs/<jobId>.jsonl", async () => {
    const storePath = path.join(os.tmpdir(), "letta", "crons.json");
    const logPath = resolveCronRunLogPath({ storePath, jobId: "job-1" });
    expect(
      logPath.endsWith(path.join(os.tmpdir(), "letta", "runs", "job-1.jsonl")),
    ).toBe(true);
  });

  test("resolves current LETTA_HOME run log path", async () => {
    expect(getCronRunLogPath("job-1")).toBe(
      path.join(TEST_DIR, "runs", "job-1.jsonl"),
    );
  });

  test("rejects unsafe job ids", async () => {
    const storePath = path.join(os.tmpdir(), "letta", "crons.json");
    expect(() =>
      resolveCronRunLogPath({ storePath, jobId: "../job-1" }),
    ).toThrow(/invalid cron run log job id/i);
    expect(() =>
      resolveCronRunLogPath({ storePath, jobId: "nested/job-1" }),
    ).toThrow(/invalid cron run log job id/i);
    expect(() =>
      resolveCronRunLogPath({ storePath, jobId: "..\\job-1" }),
    ).toThrow(/invalid cron run log job id/i);
  });

  test("appends JSONL and prunes by line count", async () => {
    const logPath = getCronRunLogPath("job-1");
    for (let i = 0; i < 10; i++) {
      await appendCronRunLog(
        logPath,
        {
          ts: 1000 + i,
          jobId: "job-1",
          action: "finished",
          status: "ok",
        },
        { maxBytes: 1, keepLines: 3 },
      );
    }

    const lines = readFileSync(logPath, "utf-8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2] ?? "{}")).toMatchObject({ ts: 1009 });
  });

  test("reads entries and ignores invalid lines", async () => {
    const logPath = getCronRunLogPath("job-1");
    await appendCronRunLog(logPath, {
      ts: 1000,
      jobId: "job-1",
      action: "finished",
      status: "ok",
      queueItemId: "q-1",
    });
    await appendCronRunLog(logPath, {
      ts: 2000,
      jobId: "job-1",
      action: "finished",
      status: "error",
      outcome: "failed",
      reason: "queue_full",
      error: "boom",
      runId: "run-2",
    });
    await appendCronRunLog(logPath, {
      ts: 3000,
      jobId: "job-2",
      action: "finished",
      status: "skipped",
    });
    appendFileSync(logPath, "not-json\n");
    appendFileSync(logPath, '{"ts":4000,"jobId":"job-1","action":"started"}\n');

    const entries = await readCronRunLogEntries(logPath, {
      jobId: "job-1",
      limit: 10,
    });
    expect(entries.map((entry) => entry.ts)).toEqual([1000, 2000]);
    expect(entries[0]?.queueItemId).toBe("q-1");
    expect(entries[1]?.error).toBe("boom");
    expect(entries[1]?.outcome).toBe("failed");
    expect(entries[1]?.reason).toBe("queue_full");
  });

  test("reads newest page first and filters by run id", async () => {
    const logPath = getCronRunLogPath("job-1");
    await appendCronRunLog(logPath, {
      ts: 1000,
      jobId: "job-1",
      action: "finished",
      status: "ok",
      runId: "run-1",
    });
    await appendCronRunLog(logPath, {
      ts: 2000,
      jobId: "job-1",
      action: "finished",
      status: "error",
      runId: "run-2",
    });

    expect(
      await readCronRunLogEntriesPage(logPath, { limit: 1 }),
    ).toMatchObject({
      total: 2,
      hasMore: true,
      nextOffset: 1,
      entries: [{ ts: 2000 }],
    });
    expect(
      await readCronRunLogEntriesPage(logPath, { limit: 1, offset: 1 }),
    ).toMatchObject({
      total: 2,
      offset: 1,
      hasMore: false,
      nextOffset: null,
      entries: [{ ts: 1000 }],
    });
    expect(
      (await readCronRunLogEntriesPage(logPath, { runId: "run-1" })).entries,
    ).toEqual([expect.objectContaining({ runId: "run-1", ts: 1000 })]);
  });

  test("finds a requested run older than the unfiltered entry limit", async () => {
    const logPath = getCronRunLogPath("job-1");
    await appendCronRunLog(logPath, {
      ts: 1,
      jobId: "job-1",
      action: "finished",
      status: "ok",
      runId: "requested-run",
    });
    const newerEntries = Array.from({ length: 5001 }, (_, index) => ({
      ts: index + 2,
      jobId: "job-1",
      action: "finished",
      status: "ok",
      runId: `newer-run-${index}`,
    }));
    appendFileSync(
      logPath,
      `${newerEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    expect(
      await readCronRunLogEntriesPage(logPath, {
        jobId: "job-1",
        runId: "requested-run",
        limit: 1,
      }),
    ).toEqual({
      entries: [expect.objectContaining({ runId: "requested-run", ts: 1 })],
      total: 1,
      offset: 0,
      limit: 1,
      hasMore: false,
      nextOffset: null,
    });
  });
});

test("a peer append waits for pruning and survives the atomic replacement", async () => {
  const file = getCronRunLogPath("shared");
  const entry = { ts: 1, jobId: "shared", action: "finished" as const };
  await appendCronRunLog(file, { ...entry, runId: "old" });
  const original = `${file}.before-prune`;
  await fs.link(file, original);
  const sampled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const read = fs.readFile;
  const pause = spyOn(fs, "readFile").mockImplementation((async (
    ...args: Parameters<typeof read>
  ) => {
    const contents = await read(...args);
    if (args[0] === file) {
      sampled.resolve();
      await resume.promise;
    }
    return contents;
  }) as typeof read);
  const pruning = appendCronRunLog(
    file,
    { ...entry, runId: "pruner" },
    { maxBytes: 1, keepLines: 1 },
  );
  try {
    await sampled.promise;
    const peer = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { spyOn } from "bun:test";
      import * as fs from "node:fs/promises";
      import { appendCronRunLog } from "./src/cron/run-log";
      const path = process.argv[1];
      const read = fs.readdir;
      const probe = spyOn(fs, "readdir").mockImplementation((dir, ...args) => {
        if (dir === path + ".lock") {
          probe.mockRestore();
          process.stdout.write("contended");
        }
        return read(dir, ...args);
      });
      await appendCronRunLog(path, { ts: 2, jobId: "shared", action: "finished", runId: "peer" });
    `,
        file,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    try {
      const boundary = await peer.stdout.getReader().read();
      expect(new TextDecoder().decode(boundary.value)).toBe("contended");
    } finally {
      resume.resolve();
      await pruning;
      expect({
        exit: await peer.exited,
        stderr: await new Response(peer.stderr).text(),
      }).toEqual({ exit: 0, stderr: "" });
    }
    expect((await readCronRunLogEntries(file)).map((e) => e.runId)).toEqual([
      "pruner",
      "peer",
    ]);
    expect(await fs.readFile(original, "utf8")).toContain('"runId":"old"');
  } finally {
    resume.resolve();
    await pruning.catch(() => {});
    pause.mockRestore();
  }
}, 30_000);
