import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitMcpOriginatorDelivery,
  configureMcpOriginatorAuthorityPersistenceForTests,
  markMcpOriginatorHeaderless,
  markMcpOriginatorTerminal,
  mcpOriginatorAuthorityPermitsUse,
  readMcpOriginatorAuthorityForTests,
  resetMcpOriginatorAuthority,
} from "./mcp-originator-authority";
import {
  clearMcpOriginatorTokens,
  getMcpOriginatorToken,
  recordMcpOriginatorDelivery,
  retireMcpOriginatorTokenOnMixedMerge,
  retireMcpOriginatorTokenOnTerminal,
  retireMcpOriginatorTokensOnOriginSwap,
  setMcpOriginatorToken,
} from "./mcp-originator-tokens";

afterEach(() => {
  clearMcpOriginatorTokens();
  resetMcpOriginatorAuthority();
  configureMcpOriginatorAuthorityPersistenceForTests(null);
});

describe("generation floor", () => {
  test("a zombie below the durable floor is rejected on an empty store", async () => {
    await admitMcpOriginatorDelivery("run-a", 2);
    expect((await admitMcpOriginatorDelivery("run-a", 1)).admitted).toBe(false);
    expect((await admitMcpOriginatorDelivery("run-a", 2)).admitted).toBe(true);
    expect((await admitMcpOriginatorDelivery("run-a", 3)).admitted).toBe(true);
  });

  test("a legacy (generation-less) delivery is rejected beneath a floor", async () => {
    await admitMcpOriginatorDelivery("run-a", 1);
    expect(
      (await admitMcpOriginatorDelivery("run-a", undefined)).admitted,
    ).toBe(false);
  });

  test("a legacy delivery is allowed when no record exists", async () => {
    expect(
      (await admitMcpOriginatorDelivery("run-a", undefined)).admitted,
    ).toBe(true);
  });

  test("a zombie create is dropped by the store even with an empty Map", async () => {
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_b",
      mcp_originator_generation: 2,
    });
    expect(await getMcpOriginatorToken("run-a")).toBe("mst_b");
    clearMcpOriginatorTokens();
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_a",
      mcp_originator_generation: 1,
    });
    expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
  });

  test("a tokenless frame on an empty store still bumps the floor", async () => {
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_generation: 5,
    });
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_zombie",
      mcp_originator_generation: 3,
    });
    expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
  });
});

describe("authority state monotonicity", () => {
  test("headerless blocks every later delivery, even a newer generation", async () => {
    setMcpOriginatorToken("run-a", "mst_a");
    await retireMcpOriginatorTokenOnMixedMerge("run-a");
    expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_newer",
      mcp_originator_generation: 9,
    });
    expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
    expect((await readMcpOriginatorAuthorityForTests("run-a"))?.state).toBe(
      "headerless",
    );
  });

  test("terminal blocks every later delivery", async () => {
    setMcpOriginatorToken("run-a", "mst_a");
    await retireMcpOriginatorTokenOnTerminal("run-a");
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_newer",
      mcp_originator_generation: 4,
    });
    expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
    expect((await readMcpOriginatorAuthorityForTests("run-a"))?.state).toBe(
      "terminal",
    );
  });

  test("an origin swap headerlesses both runs and blocks duplicate recreate with a live-owner proof", async () => {
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_a",
      mcp_originator_generation: 1,
    });
    await recordMcpOriginatorDelivery({
      super_run_id: "run-b",
      mcp_originator_token: "mst_b",
      mcp_originator_generation: 1,
    });
    await retireMcpOriginatorTokensOnOriginSwap("run-a", "run-b");
    for (const runId of ["run-a", "run-b"]) {
      expect(await getMcpOriginatorToken(runId)).toBeUndefined();
      await recordMcpOriginatorDelivery(
        {
          super_run_id: runId,
          mcp_originator_token: "mst_rearmed",
          mcp_originator_generation: 2,
        },
        { allowCreate: false, mayRecreateOwner: () => true },
      );
      expect(await getMcpOriginatorToken(runId)).toBeUndefined();
    }
  });

  test("a same-run origin swap is a no-op and keeps authority", async () => {
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_a",
      mcp_originator_generation: 1,
    });
    await retireMcpOriginatorTokensOnOriginSwap("run-a", "run-a");
    expect(await getMcpOriginatorToken("run-a")).toBe("mst_a");
    expect((await readMcpOriginatorAuthorityForTests("run-a"))?.state).toBe(
      "live",
    );
  });

  test("crash recovery still works: a live run at the floor recreates with proof", async () => {
    await recordMcpOriginatorDelivery({
      super_run_id: "run-a",
      mcp_originator_token: "mst_a",
      mcp_originator_generation: 2,
    });
    clearMcpOriginatorTokens();
    await recordMcpOriginatorDelivery(
      {
        super_run_id: "run-a",
        mcp_originator_token: "mst_a2",
        mcp_originator_generation: 2,
      },
      { allowCreate: false, mayRecreateOwner: () => true },
    );
    expect(await getMcpOriginatorToken("run-a")).toBe("mst_a2");
  });
});

describe("durability", () => {
  test("records survive an in-memory reset via the persistence path", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      await admitMcpOriginatorDelivery("run-a", 7);
      await markMcpOriginatorTerminal("run-b", 3);
      resetMcpOriginatorAuthority();
      expect((await admitMcpOriginatorDelivery("run-a", 6)).admitted).toBe(
        false,
      );
      expect((await admitMcpOriginatorDelivery("run-a", 7)).admitted).toBe(
        true,
      );
      expect((await readMcpOriginatorAuthorityForTests("run-b"))?.state).toBe(
        "terminal",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("records older than the TTL are pruned (tokens are long dead)", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          records: {
            "run-old": {
              floor: 9,
              state: "terminal",
              updatedAtMs: Date.now() - 3 * 60 * 60 * 1000,
            },
          },
        }),
        { mode: 0o600 },
      );
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();
      expect(await mcpOriginatorAuthorityPermitsUse("run-old")).toBe("yes");
      expect(
        await readMcpOriginatorAuthorityForTests("run-old"),
      ).toBeUndefined();
      await admitMcpOriginatorDelivery("run-new", 1);
      const file = JSON.parse(readFileSync(path, "utf8")) as {
        records: Record<string, unknown>;
      };
      expect(file.records["run-old"]).toBeUndefined();
      expect(file.records["run-new"]).toBeDefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("cross-process durability", () => {
  test("a denied recreation still advances the durable floor, blocking later zombies", async () => {
    await recordMcpOriginatorDelivery(
      {
        mcp_originator_token: "token-b",
        super_run_id: "run-x",
        mcp_originator_generation: 2,
      },
      { allowCreate: false, mayRecreateOwner: () => false },
    );
    expect(await getMcpOriginatorToken("run-x")).toBeUndefined();
    expect((await readMcpOriginatorAuthorityForTests("run-x"))?.floor).toBe(2);
    await recordMcpOriginatorDelivery(
      {
        mcp_originator_token: "token-a",
        super_run_id: "run-x",
        mcp_originator_generation: 1,
      },
      { allowCreate: false, mayRecreateOwner: () => true },
    );
    expect(await getMcpOriginatorToken("run-x")).toBeUndefined();
  });

  test("another process's durable record is merged, never clobbered", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          records: {
            "run-foreign": {
              floor: 7,
              state: "terminal",
              updatedAtMs: Date.now(),
            },
          },
        }),
        { mode: 0o600 },
      );
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();
      await admitMcpOriginatorDelivery("run-local", 1);
      const file = JSON.parse(readFileSync(path, "utf8")) as {
        records: Record<string, { state: string }>;
      };
      expect(file.records["run-foreign"]?.state).toBe("terminal");
      expect(file.records["run-local"]).toBeDefined();
      expect(
        (await admitMcpOriginatorDelivery("run-foreign", 99)).admitted,
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an in-memory mark survives a failed durable write and keeps gating", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      configureMcpOriginatorAuthorityPersistenceForTests(root);
      resetMcpOriginatorAuthority();
      await recordMcpOriginatorDelivery(
        {
          mcp_originator_token: "token-y",
          super_run_id: "run-y",
          mcp_originator_generation: 3,
        },
        { allowCreate: true },
      );
      await retireMcpOriginatorTokenOnTerminal("run-y");
      expect(await getMcpOriginatorToken("run-y")).toBeUndefined();
      expect((await admitMcpOriginatorDelivery("run-y", 4)).admitted).toBe(
        false,
      );
      await recordMcpOriginatorDelivery(
        {
          mcp_originator_token: "token-y2",
          super_run_id: "run-y",
          mcp_originator_generation: 4,
        },
        { allowCreate: false, mayRecreateOwner: () => true },
      );
      expect(await getMcpOriginatorToken("run-y")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed durable write self-heals on the next successful transaction", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const broken = join(root, "blocked");
      mkdirSync(broken);
      configureMcpOriginatorAuthorityPersistenceForTests(broken);
      resetMcpOriginatorAuthority();
      await markMcpOriginatorTerminal("run-z");
      rmdirSync(broken);
      const healed = broken;
      await admitMcpOriginatorDelivery("run-next", 1);
      const file = JSON.parse(readFileSync(healed, "utf8")) as {
        records: Record<string, { state: string }>;
      };
      expect(file.records["run-z"]?.state).toBe("terminal");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("degraded durable file fail-closed", () => {
  async function withDegradedFile(run: (path: string) => Promise<void>) {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      writeFileSync(path, "{ not json !!!");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();
      await run(path);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  test("admission, use, and the gate all deny when the durable file is unreadable", async () => {
    await withDegradedFile(async () => {
      expect((await admitMcpOriginatorDelivery("run-a", 1)).admitted).toBe(
        false,
      );
      expect(await admitMcpOriginatorDelivery("run-a", 1)).toEqual({
        admitted: false,
        permanent: false,
      });
      expect(await mcpOriginatorAuthorityPermitsUse("run-a", 1)).toBe(
        "unknown",
      );
      expect(await readMcpOriginatorAuthorityForTests("run-a")).toBeUndefined();
    });
  });

  test("a terminal mark applies in-process but never clobbers the unreadable file", async () => {
    await withDegradedFile(async (path) => {
      expect(await markMcpOriginatorTerminal("run-a")).toBe(false);
      expect((await admitMcpOriginatorDelivery("run-a", 99)).admitted).toBe(
        false,
      );
      expect(readFileSync(path, "utf8")).toBe("{ not json !!!");
    });
  });

  test("the store drops a delivery the degraded authority cannot admit", async () => {
    await withDegradedFile(async () => {
      await recordMcpOriginatorDelivery({
        mcp_originator_token: "mst_a",
        super_run_id: "run-a",
        mcp_originator_generation: 1,
      });
      expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
    });
  });

  test("getMcpOriginatorToken fails closed on a degraded authority", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      writeFileSync(path, "{ not json !!!");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();
      setMcpOriginatorToken("run-a", "mst_a");
      expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("recovering the file restores fail-open admission", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      writeFileSync(path, "{ not json !!!");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();
      expect(await admitMcpOriginatorDelivery("run-a", 1)).toEqual({
        admitted: false,
        permanent: false,
      });
      writeFileSync(path, JSON.stringify({ version: 1, records: {} }));
      expect(await admitMcpOriginatorDelivery("run-a", 1)).toEqual({
        admitted: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("atomic admit and use-time recheck", () => {
  test("admit bumps the durable floor in one shot, then rejects zombies", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();
      expect(await admitMcpOriginatorDelivery("run-a", 5)).toEqual({
        admitted: true,
      });
      const disk = JSON.parse(readFileSync(path, "utf8")) as {
        records: Record<string, { floor?: number }>;
      };
      expect(disk.records["run-a"]?.floor).toBe(5);
      expect(await admitMcpOriginatorDelivery("run-a", 4)).toEqual({
        admitted: false,
        permanent: true,
      });
      expect(await admitMcpOriginatorDelivery("run-a", 5)).toEqual({
        admitted: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a terminal state cannot be re-admitted", async () => {
    await markMcpOriginatorTerminal("run-a");
    expect(await admitMcpOriginatorDelivery("run-a", 6)).toEqual({
      admitted: false,
      permanent: true,
    });
  });

  test("permitsUse tracks floor and state", async () => {
    await admitMcpOriginatorDelivery("run-a", 5);
    expect(await mcpOriginatorAuthorityPermitsUse("run-a", 5)).toBe("yes");
    expect(await mcpOriginatorAuthorityPermitsUse("run-a", 4)).toBe("no");
    await markMcpOriginatorTerminal("run-a");
    expect(await mcpOriginatorAuthorityPermitsUse("run-a", 5)).toBe("no");
  });

  test("getMcpOriginatorToken withdraws when the durable floor passed its generation", async () => {
    await recordMcpOriginatorDelivery({
      mcp_originator_token: "mst_a",
      super_run_id: "run-a",
      mcp_originator_generation: 1,
    });
    expect(await getMcpOriginatorToken("run-a")).toBe("mst_a");
    await admitMcpOriginatorDelivery("run-a", 2);
    expect(await getMcpOriginatorToken("run-a")).toBeUndefined();
  });

  test("malformed wire generations are denied fail-closed", async () => {
    for (const bad of [1.5, -1, Number.NaN, "2" as unknown as number]) {
      expect(await admitMcpOriginatorDelivery("run-bad", bad)).toEqual({
        admitted: false,
        permanent: true,
      });
      expect(
        await recordMcpOriginatorDelivery({
          mcp_originator_token: "mst_bad",
          super_run_id: "run-bad",
          mcp_originator_generation: bad,
        }),
      ).toBe("denied_permanent");
    }
    expect(await readMcpOriginatorAuthorityForTests("run-bad")).toBeUndefined();
    expect(await getMcpOriginatorToken("run-bad")).toBeUndefined();
    expect(await admitMcpOriginatorDelivery("run-bad", 2)).toEqual({
      admitted: true,
    });
    expect((await readMcpOriginatorAuthorityForTests("run-bad"))?.floor).toBe(
      2,
    );
  });

  test("a malformed generation cannot poison the floor through note/touch", async () => {
    await admitMcpOriginatorDelivery("run-c", Number.NaN);
    expect(
      (await readMcpOriginatorAuthorityForTests("run-c"))?.floor,
    ).toBeUndefined();
    await admitMcpOriginatorDelivery("run-c", 3);
    expect((await readMcpOriginatorAuthorityForTests("run-c"))?.floor).toBe(3);
    expect(await mcpOriginatorAuthorityPermitsUse("run-c", Number.NaN)).toBe(
      "no",
    );
    expect(await mcpOriginatorAuthorityPermitsUse("run-c", 3)).toBe("yes");
  });

  test("a structurally invalid floor on disk degrades the file fail-closed", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      for (const badFloor of ["3", 1.5, -2]) {
        writeFileSync(
          path,
          JSON.stringify({
            version: 1,
            records: {
              "run-d": {
                floor: badFloor,
                state: "live",
                updatedAtMs: Date.now(),
              },
            },
          }),
        );
        configureMcpOriginatorAuthorityPersistenceForTests(path);
        resetMcpOriginatorAuthority();
        expect(await admitMcpOriginatorDelivery("run-d", 4)).toEqual({
          admitted: false,
          permanent: false,
        });
        expect(await mcpOriginatorAuthorityPermitsUse("run-d", 4)).toBe(
          "unknown",
        );
        expect(readFileSync(path, "utf8")).toContain('"live"');
        configureMcpOriginatorAuthorityPersistenceForTests(null);
        resetMcpOriginatorAuthority();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("strict durable file validation", () => {
  test("an array-shaped records field degrades the WHOLE file instead of reading as empty", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          records: [["run-a", { state: "terminal", updatedAtMs: 1 }]],
        }),
      );
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      resetMcpOriginatorAuthority();
      expect(await admitMcpOriginatorDelivery("run-a", 1)).toEqual({
        admitted: false,
        permanent: false,
      });
      expect(await mcpOriginatorAuthorityPermitsUse("run-a", 1)).toBe(
        "unknown",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("negative, fractional, and far-future updatedAtMs values degrade the WHOLE file", async () => {
    const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-"));
    try {
      const path = join(root, "authority.json");
      configureMcpOriginatorAuthorityPersistenceForTests(path);
      for (const bad of [
        -1,
        1.5,
        Date.now() + 48 * 60 * 60 * 1000,
        Number.NaN,
      ]) {
        writeFileSync(
          path,
          JSON.stringify({
            version: 1,
            records: { "run-a": { state: "live", updatedAtMs: bad } },
          }),
        );
        resetMcpOriginatorAuthority();
        expect(await admitMcpOriginatorDelivery("run-a", 1)).toEqual({
          admitted: false,
          permanent: false,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("state monotonicity across out-of-order retirement marks", () => {
  test("a headerless mark landing after a terminal mark keeps the terminal state", async () => {
    await markMcpOriginatorTerminal("run-r8mono");
    await markMcpOriginatorHeaderless("run-r8mono");
    expect(
      (await readMcpOriginatorAuthorityForTests("run-r8mono"))?.state,
    ).toBe("terminal");
    expect(await admitMcpOriginatorDelivery("run-r8mono", 1)).toEqual({
      admitted: false,
      permanent: true,
    });
  });
});

test("an invalid retiringTo value degrades the WHOLE file (fail-closed, retryable)", async () => {
  const root = mkdtempSync(join(tmpdir(), "letta-mcp-authority-intent-bad-"));
  try {
    const path = join(root, "authority.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        records: {
          "run-a": {
            state: "live",
            retiringTo: "bogus",
            updatedAtMs: Date.now(),
          },
        },
      }),
    );
    configureMcpOriginatorAuthorityPersistenceForTests(path);
    resetMcpOriginatorAuthority();
    expect(await admitMcpOriginatorDelivery("run-a", 1)).toEqual({
      admitted: false,
      permanent: false,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an expired disk retirement cannot inherit a fresh cached timestamp", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-authority-ttl-"));
  const path = join(dir, "authority.json");
  configureMcpOriginatorAuthorityPersistenceForTests(path);
  try {
    expect(await admitMcpOriginatorDelivery("run", 2)).toEqual({
      admitted: true,
    });
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        records: { run: { state: "terminal", floor: 9, updatedAtMs: 1 } },
      }),
    );
    expect(await mcpOriginatorAuthorityPermitsUse("run", 2)).toBe("yes");
    expect(await admitMcpOriginatorDelivery("run", 2)).toEqual({
      admitted: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
