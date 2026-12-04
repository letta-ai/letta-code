import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitMcpOriginatorDelivery,
  attachOriginatorIntentLog,
  configureMcpOriginatorAuthorityPersistenceForTests,
  configureOriginatorRetryClockForTests,
  markMcpOriginatorTerminal,
  mcpOriginatorAuthorityPermitsUse,
  type OriginatorIntent,
  type OriginatorIntentLog,
  resetMcpOriginatorAuthority,
} from "./mcp-originator-authority";
import {
  clearMcpOriginatorTokens,
  getMcpOriginatorToken,
  mcpOriginatorTokenCount,
  recordMcpOriginatorDelivery,
} from "./mcp-originator-tokens";

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "originator-peer-"));
  path = join(dir, "authority.json");
  configureMcpOriginatorAuthorityPersistenceForTests(path);
  resetMcpOriginatorAuthority();
  await recordMcpOriginatorDelivery({
    super_run_id: "run",
    mcp_originator_generation: 2,
    mcp_originator_token: "opaque",
  });
});
afterEach(async () => {
  clearMcpOriginatorTokens();
  configureMcpOriginatorAuthorityPersistenceForTests(null);
  resetMcpOriginatorAuthority();
  await rm(dir, { recursive: true, force: true });
});

async function retireInPeer() {
  const peer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {configureMcpOriginatorAuthorityPersistenceForTests, markMcpOriginatorTerminal} from "./src/agent/mcp-originator-authority";
    configureMcpOriginatorAuthorityPersistenceForTests(process.argv[1]);
    if (!(await markMcpOriginatorTerminal("run", 2))) process.exit(1);
  `,
      path,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  expect(await peer.exited).toBe(0);
}

test("a peer's retirement fences the next token use and admission", async () => {
  expect(await getMcpOriginatorToken("run")).toBe("opaque");
  await retireInPeer();
  expect(await getMcpOriginatorToken("run")).toBeUndefined();
  expect(mcpOriginatorTokenCount()).toBe(0);
  expect(await admitMcpOriginatorDelivery("run", 3)).toEqual({
    admitted: false,
    permanent: true,
  });
});

test("a use arriving after a peer retirement takes its own filesystem observation", async () => {
  expect(await getMcpOriginatorToken("run")).toBe("opaque");
  const sampled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = fs.stat;
  let observations = 0;
  const probe = spyOn(fs, "stat").mockImplementation((async (
    ...args: Parameters<typeof original>
  ) => {
    const result = await original(...args);
    if (args[0] === path && ++observations === 1) {
      sampled.resolve();
      await resume.promise;
    }
    return result;
  }) as typeof original);
  try {
    const early = getMcpOriginatorToken("run");
    await sampled.promise;
    await retireInPeer();
    const late = getMcpOriginatorToken("run");
    resume.resolve();
    await early;
    expect(await late).toBeUndefined();
    expect(observations).toBe(2);
    expect(mcpOriginatorTokenCount()).toBe(0);
  } finally {
    resume.resolve();
    probe.mockRestore();
  }
}, 30_000);

test("the legacy writer lock permits reads; an unreadable snapshot denies just one use", async () => {
  const peer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import {acquireDurableFileLock} from "./src/websocket/listener/durable-file-lock";
    const release = acquireDurableFileLock(process.argv[1]);
    process.stdout.write("locked");
    await Bun.stdin.text();
    release();
  `,
      path,
    ],
    { stdin: "pipe", stdout: "pipe" },
  );
  try {
    const { value } = await peer.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("locked");
    const saved = await readFile(path);
    const waitingAdmission = admitMcpOriginatorDelivery("run", 3);
    expect(await getMcpOriginatorToken("run")).toBe("opaque");
    await writeFile(path, "{");
    expect(await mcpOriginatorAuthorityPermitsUse("run", 2)).toBe("unknown");
    expect(await getMcpOriginatorToken("run")).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(1);
    await writeFile(`${path}.tmp`, saved);
    await rename(`${path}.tmp`, path);
    expect(await waitingAdmission).toEqual({
      admitted: false,
      permanent: false,
    });
    expect(await getMcpOriginatorToken("run")).toBe("opaque");
  } finally {
    peer.stdin.end();
    expect(await peer.exited).toBe(0);
  }
});

test("concurrent admissions publish once and unchanged reads share one stat", async () => {
  const publish = spyOn(fs, "rename");
  const stat = spyOn(fs, "stat");
  const read = spyOn(fs, "readFile");
  try {
    const verdicts = await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        admitMcpOriginatorDelivery("batch", n),
      ),
    );
    expect(verdicts.every((v) => v.admitted)).toBe(true);
    expect(publish.mock.calls.filter(([, to]) => to === path)).toHaveLength(1);
    read.mockClear();
    await Promise.all(
      Array.from({ length: 20 }, () => getMcpOriginatorToken("run")),
    );
    expect(stat.mock.calls.filter(([file]) => file === path)).toHaveLength(1);
    expect(read.mock.calls.filter(([file]) => file === path)).toHaveLength(1);
    expect(await mcpOriginatorAuthorityPermitsUse("batch", 18)).toBe("no");
    expect(read.mock.calls.filter(([file]) => file === path)).toHaveLength(1);
  } finally {
    publish.mockRestore();
    read.mockRestore();
    stat.mockRestore();
  }
});

test("a committed intent fences local use through a publication failure and replays on attach", async () => {
  const rows = new Map<string, OriginatorIntent>();
  const log: OriginatorIntentLog = {
    pending: () => rows,
    put: (id, row) => {
      rows.set(id, row);
    },
    remove: (id, row) => {
      if (rows.get(id) === row) rows.delete(id);
    },
    durable: async () => {},
  };
  await attachOriginatorIntentLog(log);
  const original = await readFile(path);
  await writeFile(path, "{");
  expect(await markMcpOriginatorTerminal("run", 3)).toBe(false);
  expect(rows.get("run")).toMatchObject({ floor: 3, retiringTo: "terminal" });
  expect(await mcpOriginatorAuthorityPermitsUse("run", 3)).toBe("no");
  expect(await admitMcpOriginatorDelivery("run", 4)).toEqual({
    admitted: false,
    permanent: true,
  });
  await writeFile(path, original);
  resetMcpOriginatorAuthority();
  await attachOriginatorIntentLog(log);
  expect(rows.size).toBe(0);
  expect(JSON.parse(await readFile(path, "utf8")).records.run).toMatchObject({
    floor: 3,
    state: "terminal",
  });
});

test("the writer retries unpublished retirements on an idle listener", async () => {
  const scheduled = Promise.withResolvers<() => Promise<void>>();
  configureOriginatorRetryClockForTests((retry, delay) => {
    expect(delay).toBe(1000);
    scheduled.resolve(retry);
    return () => {};
  });
  const original = await readFile(path);
  await writeFile(path, "{");
  expect(await markMcpOriginatorTerminal("run", 2)).toBe(false);
  await writeFile(path, original);
  await (await scheduled.promise)();
  expect(JSON.parse(await readFile(path, "utf8")).records.run.state).toBe(
    "terminal",
  );
});

test("an older listener's pending retirement is enforced on read and completed on write", async () => {
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      records: {
        run: {
          state: "live",
          floor: 2,
          retiringTo: "headerless",
          updatedAtMs: Date.now(),
        },
      },
    }),
  );
  expect(await mcpOriginatorAuthorityPermitsUse("run", 2)).toBe("no");
  expect(await admitMcpOriginatorDelivery("run", 3)).toEqual({
    admitted: false,
    permanent: true,
  });
  expect(JSON.parse(await readFile(path, "utf8")).records.run.state).toBe(
    "headerless",
  );
});

test.skipIf(process.platform === "win32")(
  "first publication retains retirement intent until the new namespace is durable",
  async () => {
    const parent = join(dir, "fresh", "state");
    const authority = join(parent, "server", "authority.json");
    configureMcpOriginatorAuthorityPersistenceForTests(authority);
    const rows = new Map<string, OriginatorIntent>();
    await attachOriginatorIntentLog({
      pending: () => rows,
      put: (id, intent) => {
        rows.set(id, intent);
      },
      remove: (id) => {
        rows.delete(id);
      },
      durable: async () => {},
    });
    const synced = new Set<string>();
    const original = fs.open;
    let fail = true;
    const open = spyOn(fs, "open").mockImplementation(async (...args) => {
      const file = await original(...args);
      if (
        args[1] === "r" &&
        typeof args[0] === "string" &&
        args[0].startsWith(dir)
      ) {
        const directory = args[0];
        const sync = file.sync.bind(file);
        file.sync = async () => {
          if (directory === parent && fail)
            throw Object.assign(new Error("directory sync failed"), {
              code: "EIO",
            });
          await sync();
          synced.add(directory);
        };
      }
      return file;
    });
    try {
      expect(await markMcpOriginatorTerminal("fresh")).toBe(false);
      expect(rows.has("fresh")).toBe(true);
      fail = false;
      expect(await markMcpOriginatorTerminal("fresh")).toBe(true);
      for (const directory of [
        dir,
        join(dir, "fresh"),
        parent,
        join(parent, "server"),
      ])
        expect(synced.has(directory)).toBe(true);
      expect(rows.size).toBe(0);
      expect(
        JSON.parse(await readFile(authority, "utf8")).records.fresh.state,
      ).toBe("terminal");
    } finally {
      open.mockRestore();
    }
  },
);
