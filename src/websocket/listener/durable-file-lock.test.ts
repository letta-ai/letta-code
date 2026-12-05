import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireDurableFileLock,
  type DurableLockOwner,
  durableLockOwnerIsAlive,
  getProcessStart,
} from "./durable-file-lock";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "letta-durable-lock-"));
  const path = join(root, "state.json");
  const lock = `${path}.lock`;
  const ownerName = (owner: DurableLockOwner) =>
    `${owner.pid}-${owner.token}.json`;
  const populate = (directory: string, owner: DurableLockOwner) => {
    mkdirSync(directory, { mode: 0o700 });
    const ownerPath = join(directory, ownerName(owner));
    writeFileSync(ownerPath, JSON.stringify(owner), { mode: 0o600 });
    return ownerPath;
  };
  const install = (owner: DurableLockOwner) => populate(lock, owner);
  const replaceEmpty = (replacement: string) => {
    try {
      renameSync(replacement, lock);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
      rmdirSync(lock);
      renameSync(replacement, lock);
    }
  };
  return { root, path, lock, ownerName, populate, install, replaceEmpty };
}

const deadOwner: DurableLockOwner = {
  token: "dead",
  pid: 2_147_483_647,
  processStart: "dead",
};

const liveOwner: DurableLockOwner = {
  token: "live",
  pid: process.pid,
  processStart: getProcessStart(process.pid),
};

test("a dead legacy file lock is reclaimed without replacing a live file", () => {
  const f = fixture();
  try {
    writeFileSync(f.lock, JSON.stringify(deadOwner), { mode: 0o600 });
    const release = acquireDurableFileLock(f.path, { waitMs: 500 });
    expect(readdirSync(f.lock)).toHaveLength(1);
    release();
    expect(existsSync(f.lock)).toBe(false);

    writeFileSync(f.lock, JSON.stringify(liveOwner), { mode: 0o600 });
    expect(() => acquireDurableFileLock(f.path, { waitMs: 10 })).toThrow(
      "Timed out acquiring",
    );
    expect(readFileSync(f.lock, "utf8")).toBe(JSON.stringify(liveOwner));
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("stale M0 cleanup cannot remove atomically installed live M1", () => {
  const f = fixture();
  try {
    f.install(deadOwner);
    const replacement = `${f.lock}.replacement`;
    f.populate(replacement, liveOwner);
    let interleaved = false;
    expect(() =>
      acquireDurableFileLock(f.path, {
        waitMs: 10,
        afterOwnerUnlink: (target) => {
          if (target !== f.lock || interleaved) return;
          interleaved = true;
          f.replaceEmpty(replacement);
        },
      }),
    ).toThrow("Timed out acquiring");
    expect(readdirSync(f.lock)).toEqual([f.ownerName(liveOwner)]);
    expect(readFileSync(join(f.lock, f.ownerName(liveOwner)), "utf8")).toBe(
      JSON.stringify(liveOwner),
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test.each([
  "afterCanonicalOwnerLink",
  "afterCanonicalDirectorySync",
  "afterInstallingOwnerUnlink",
] as const)("post-publication %s failure cleans only its owner", (hook) => {
  const f = fixture();
  try {
    expect(() =>
      acquireDurableFileLock(f.path, {
        waitMs: 50,
        [hook]: () => {
          throw new Error(`injected ${hook}`);
        },
      }),
    ).toThrow(`injected ${hook}`);
    expect(existsSync(f.lock)).toBe(false);
    expect(
      readdirSync(f.root).filter((name) => name.includes(".candidate-")),
    ).toEqual([]);

    const replacementRelease = acquireDurableFileLock(f.path, { waitMs: 50 });
    replacementRelease();
    expect(existsSync(f.lock)).toBe(false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a release cannot rmdir an atomically installed replacement", () => {
  const f = fixture();
  try {
    const replacement = `${f.lock}.replacement`;
    f.populate(replacement, liveOwner);
    let interleaved = false;
    const release = acquireDurableFileLock(f.path, {
      waitMs: 50,
      afterOwnerUnlink: (target) => {
        if (target !== f.lock || interleaved) return;
        interleaved = true;
        f.replaceEmpty(replacement);
      },
    });
    release();
    expect(readdirSync(f.lock)).toEqual([f.ownerName(liveOwner)]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("repeated installation races consume one total timeout budget", () => {
  const f = fixture();
  try {
    let now = 0;
    let installs = 0;
    expect(() =>
      acquireDurableFileLock(f.path, {
        waitMs: 15,
        now: () => now,
        sleep: (milliseconds) => {
          now += milliseconds;
        },
        afterInstallMkdir: (target) => {
          installs += 1;
          rmdirSync(target);
        },
      }),
    ).toThrow("Timed out acquiring");
    expect(installs).toBe(3);
    expect(now).toBe(15);
    expect(
      readdirSync(f.root).filter((name) => name.includes(".lock.candidate-")),
    ).toEqual([]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("installation does not claim a replacement created after its mkdir", () => {
  const f = fixture();
  try {
    let interleaved = false;
    expect(() =>
      acquireDurableFileLock(f.path, {
        waitMs: 10,
        afterInstallMkdir: (target) => {
          if (interleaved) return;
          interleaved = true;
          rmdirSync(target);
          f.install(liveOwner);
        },
      }),
    ).toThrow("Timed out acquiring");
    expect(readdirSync(f.lock)).toEqual([f.ownerName(liveOwner)]);
    expect(readFileSync(join(f.lock, f.ownerName(liveOwner)), "utf8")).toBe(
      JSON.stringify(liveOwner),
    );
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a paused live owner is never evicted and contender candidates are cleaned", () => {
  const f = fixture();
  try {
    f.install(liveOwner);
    expect(() => acquireDurableFileLock(f.path, { waitMs: 10 })).toThrow(
      "Timed out acquiring",
    );
    expect(readdirSync(f.lock)).toEqual([f.ownerName(liveOwner)]);
    expect(
      readdirSync(f.root).filter((name) => name.includes(".lock.candidate-")),
    ).toEqual([]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("corrupt and multiple-owner directories fail closed", () => {
  for (const contents of ["corrupt", "multiple"] as const) {
    const f = fixture();
    try {
      mkdirSync(f.lock);
      writeFileSync(join(f.lock, "unknown.json"), "not-json");
      if (contents === "multiple") {
        writeFileSync(join(f.lock, "another.json"), JSON.stringify(deadOwner));
      }
      expect(() => acquireDurableFileLock(f.path, { waitMs: 10 })).toThrow();
      expect(existsSync(f.lock)).toBe(true);
      expect(readdirSync(f.lock)).toHaveLength(contents === "multiple" ? 2 : 1);
      expect(
        readdirSync(f.root).filter((name) => name.includes(".lock.candidate-")),
      ).toEqual([]);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test.each([
  { recorded: "previous", actual: "current", recovers: true },
  { recorded: "current", actual: "current", recovers: false },
  { recorded: "previous", actual: null, recovers: false },
  { recorded: null, actual: "current", recovers: false },
])(
  "PID reuse recovery: recorded=$recorded actual=$actual recovers=$recovers",
  ({ recorded, actual, recovers }) => {
    const f = fixture();
    try {
      const incumbent: DurableLockOwner = {
        token: "incumbent",
        pid: process.pid,
        processStart: recorded,
      };
      f.install(incumbent);
      let clock = 0;
      const budgets: number[] = [];
      const waitMs = recovers ? 1_000 : 10;
      const acquire = () =>
        acquireDurableFileLock(f.path, {
          waitMs,
          now: () => clock,
          sleep: (milliseconds) => {
            clock += milliseconds;
          },
          owner: {
            token: "replacement",
            pid: process.pid,
            processStart: "current",
          },
          readProcessStart: (pid, timeoutMs) => {
            expect(pid).toBe(incumbent.pid);
            budgets.push(timeoutMs);
            return getProcessStart(
              pid,
              "win32",
              (_command, _args, options) => {
                expect(options?.timeout).toBe(timeoutMs);
                if (actual === null) throw new Error("identity unavailable");
                return actual;
              },
              timeoutMs,
            );
          },
        });
      if (recovers) {
        const release = acquire();
        expect(readdirSync(f.lock)).not.toContain(f.ownerName(incumbent));
        release();
      } else {
        expect(acquire).toThrow("Timed out acquiring durable filesystem lock");
        expect(readdirSync(f.lock)).toEqual([f.ownerName(incumbent)]);
      }
      expect(budgets.length).toBeGreaterThan(0);
      expect(budgets.every((budget) => budget > 0 && budget <= waitMs)).toBe(
        true,
      );
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  },
);

test("EPERM still checks PID reuse while unknown identity fails closed", () => {
  const inaccessible = () => {
    const error = new Error("inaccessible") as NodeJS.ErrnoException;
    error.code = "EPERM";
    throw error;
  };
  const recorded = { ...liveOwner, processStart: "recorded" };
  expect(
    durableLockOwnerIsAlive(recorded, () => "replacement", inaccessible),
  ).toBe(false);
  expect(durableLockOwnerIsAlive(recorded, () => null, inaccessible)).toBe(
    true,
  );
  expect(
    durableLockOwnerIsAlive(
      { ...recorded, processStart: null },
      () => "replacement",
      inaccessible,
    ),
  ).toBe(true);
});
