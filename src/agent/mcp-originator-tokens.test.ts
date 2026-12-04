import { afterEach, describe, expect, test } from "bun:test";
import {
  admitMcpOriginatorDelivery,
  resetMcpOriginatorAuthority,
} from "@/agent/mcp-originator-authority";
import {
  clearMcpOriginatorTokens,
  deleteMcpOriginatorToken,
  getMcpOriginatorToken,
  mcpOriginatorTokenCount,
  readMcpOriginatorDelivery,
  recordMcpOriginatorDelivery,
  retireMcpOriginatorTokensOnOriginSwap,
  setMcpOriginatorToken,
} from "./mcp-originator-tokens";

describe("MCP originator token store", () => {
  afterEach(() => {
    clearMcpOriginatorTokens();
    resetMcpOriginatorAuthority();
  });

  test("stores and resolves a token keyed by super run id", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");
    expect(mcpOriginatorTokenCount()).toBe(1);
  });

  test("never leaks a token across super runs", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    setMcpOriginatorToken("sr-2", "mst_two.secret-b");
    expect(await getMcpOriginatorToken("sr-2")).toBe("mst_two.secret-b");
    expect(await getMcpOriginatorToken("sr-3")).toBeUndefined();
    deleteMcpOriginatorToken("sr-1");
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    expect(await getMcpOriginatorToken("sr-2")).toBe("mst_two.secret-b");
  });

  test("a re-delivered run replaces its older token", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    setMcpOriginatorToken("sr-1", "mst_one.secret-c");
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-c");
  });

  test("resolving a missing or empty super run id yields nothing", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    expect(await getMcpOriginatorToken(undefined)).toBeUndefined();
    expect(await getMcpOriginatorToken(null)).toBeUndefined();
    expect(await getMcpOriginatorToken("")).toBeUndefined();
  });

  test("clearing the store drops every run's token", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    setMcpOriginatorToken("sr-2", "mst_two.secret-b");
    clearMcpOriginatorTokens();
    resetMcpOriginatorAuthority();
    expect(mcpOriginatorTokenCount()).toBe(0);
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    expect(await getMcpOriginatorToken("sr-2")).toBeUndefined();
  });
});

describe("readMcpOriginatorDelivery", () => {
  test("parses a complete delivery", async () => {
    expect(
      readMcpOriginatorDelivery({
        super_run_id: "sr-1",
        mcp_originator_token: "mst_one.secret-a",
      }),
    ).toEqual({ superRunId: "sr-1", token: "mst_one.secret-a" });
  });

  test("treats a missing token as an unattributed delivery", async () => {
    expect(readMcpOriginatorDelivery({ super_run_id: "sr-1" })).toEqual({
      superRunId: "sr-1",
    });
    expect(readMcpOriginatorDelivery({})).toEqual({});
  });

  test("ignores malformed wire values instead of trusting them", async () => {
    expect(
      readMcpOriginatorDelivery({
        super_run_id: 42 as unknown as string,
        mcp_originator_token: "mst_one.secret-a",
      }),
    ).toEqual({ token: "mst_one.secret-a" });
    expect(
      readMcpOriginatorDelivery({
        super_run_id: "sr-1",
        mcp_originator_token: "",
      }),
    ).toEqual({ superRunId: "sr-1" });
  });
});

describe("recordMcpOriginatorDelivery", () => {
  afterEach(() => {
    clearMcpOriginatorTokens();
    resetMcpOriginatorAuthority();
  });

  test("an accepted delivery records or refreshes its run's token", async () => {
    await recordMcpOriginatorDelivery({
      super_run_id: "sr-1",
      mcp_originator_token: "mst_one.secret-a",
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");
    await recordMcpOriginatorDelivery({
      super_run_id: "sr-1",
      mcp_originator_token: "mst_one.secret-c",
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-c");
  });

  test("a tokenless redelivery clears stale authority for its run", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    await recordMcpOriginatorDelivery({ super_run_id: "sr-1" });
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    setMcpOriginatorToken("sr-2", "mst_two.secret-b");
    await recordMcpOriginatorDelivery({ super_run_id: "sr-3" });
    expect(await getMcpOriginatorToken("sr-2")).toBe("mst_two.secret-b");
    expect(mcpOriginatorTokenCount()).toBe(1);
  });

  test("a delivery without a super run id records nothing", async () => {
    await recordMcpOriginatorDelivery({
      mcp_originator_token: "mst_one.secret-a",
    });
    await recordMcpOriginatorDelivery({});
    expect(mcpOriginatorTokenCount()).toBe(0);
  });

  test("refresh-only deliveries update live entries but never create new ones", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    await recordMcpOriginatorDelivery(
      { super_run_id: "sr-1", mcp_originator_token: "mst_one.secret-b" },
      { allowCreate: false },
    );
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-b");

    await recordMcpOriginatorDelivery(
      { super_run_id: "sr-2", mcp_originator_token: "mst_two.secret-c" },
      { allowCreate: false },
    );
    expect(await getMcpOriginatorToken("sr-2")).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(1);
  });

  test("a post-terminal duplicate cannot resurrect its run's retired token", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    deleteMcpOriginatorToken("sr-1");
    await recordMcpOriginatorDelivery(
      { super_run_id: "sr-1", mcp_originator_token: "mst_one.secret-b" },
      { allowCreate: false },
    );
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(0);
  });

  test("refresh-only still honors the tokenless clear for a live run", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    await recordMcpOriginatorDelivery(
      { super_run_id: "sr-1" },
      { allowCreate: false },
    );
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
  });
});

describe("retireMcpOriginatorTokensOnOriginSwap", () => {
  afterEach(() => {
    clearMcpOriginatorTokens();
    resetMcpOriginatorAuthority();
  });

  test("a cross-run approval swap retires both runs' tokens", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    setMcpOriginatorToken("sr-2", "mst_two.secret-b");
    setMcpOriginatorToken("sr-unrelated", "mst_three.secret-c");
    await retireMcpOriginatorTokensOnOriginSwap("sr-1", "sr-2");
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    expect(await getMcpOriginatorToken("sr-2")).toBeUndefined();
    expect(await getMcpOriginatorToken("sr-unrelated")).toBe(
      "mst_three.secret-c",
    );
  });

  test("a same-run follow-up keeps its held token", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    await retireMcpOriginatorTokensOnOriginSwap("sr-1", "sr-1");
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_one.secret-a");
  });

  test("an unattributed queued input still drops the turn's token", async () => {
    setMcpOriginatorToken("sr-1", "mst_one.secret-a");
    await retireMcpOriginatorTokensOnOriginSwap("sr-1", undefined);
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
  });

  test("an unattributed turn does not mint authority from the queued run", async () => {
    setMcpOriginatorToken("sr-2", "mst_two.secret-b");
    await retireMcpOriginatorTokensOnOriginSwap(undefined, "sr-2");
    expect(await getMcpOriginatorToken("sr-2")).toBeUndefined();
  });
});

describe("MCP originator mint-generation ordering", () => {
  afterEach(() => {
    clearMcpOriginatorTokens();
    resetMcpOriginatorAuthority();
  });

  const frame = (superRunId: string, token?: string, generation?: number) => ({
    type: "input",
    super_run_id: superRunId,
    ...(token ? { mcp_originator_token: token } : {}),
    ...(generation !== undefined
      ? { mcp_originator_generation: generation }
      : {}),
  });

  test("a newer generation supersedes; an older zombie is dropped", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_a.secret", 3));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_a.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_b.secret", 4));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_b.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_zombie.secret", 2));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_b.secret");
  });

  test("an equal generation is an idempotent re-delivery (last write wins)", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_a.secret", 3));
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_b.secret", 3));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_b.secret");
  });

  test("a generated entry rejects legacy (generation-less) deliveries", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_a.secret", 3));
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_legacy.secret"));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_a.secret");
  });

  test("a legacy entry accepts any delivery, including generated upgrades", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_legacy.secret"));
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_older.secret", 1));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_older.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_newer.secret", 2));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_newer.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_legacy2.secret"));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_newer.secret");
  });

  test("a stale tokenless frame cannot clear a generated entry", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_a.secret", 5));
    await recordMcpOriginatorDelivery(frame("sr-1"));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_a.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", undefined, 4));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_a.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", undefined, 5));
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    expect(mcpOriginatorTokenCount()).toBe(0);
  });

  test("a tombstone blocks a stale re-create below its generation", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_a.secret", 5));
    await recordMcpOriginatorDelivery(frame("sr-1", undefined, 6));
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_zombie.secret", 5));
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_live.secret", 7));
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_live.secret");
  });

  test("a malformed generation degrades to legacy", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_a.secret", 3));
    await recordMcpOriginatorDelivery({
      type: "input",
      super_run_id: "sr-1",
      mcp_originator_token: "mst_bad.secret",
      mcp_originator_generation: Number.NaN,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_a.secret");
    await recordMcpOriginatorDelivery({
      type: "input",
      super_run_id: "sr-1",
      mcp_originator_token: "mst_bad2.secret",
      mcp_originator_generation: -1,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_a.secret");
    await recordMcpOriginatorDelivery({
      type: "input",
      super_run_id: "sr-1",
      mcp_originator_token: "mst_bad3.secret",
      mcp_originator_generation: 2.5,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_a.secret");
  });

  test("refresh-only deliveries need a live durable owner to recreate", async () => {
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_a.secret", 3));
    deleteMcpOriginatorToken("sr-1");
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_b.secret", 4), {
      allowCreate: false,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_b.secret", 4), {
      allowCreate: false,
      mayRecreateOwner: () => false,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBeUndefined();
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_b.secret", 4), {
      allowCreate: false,
      mayRecreateOwner: () => true,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_b.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_zombie.secret", 2), {
      allowCreate: false,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_b.secret");
    await recordMcpOriginatorDelivery(frame("sr-1", "mst_c.secret", 5), {
      allowCreate: false,
    });
    expect(await getMcpOriginatorToken("sr-1")).toBe("mst_c.secret");
  });
});

describe("round-8 verdict split + sanitized denial logging", () => {
  afterEach(() => {
    clearMcpOriginatorTokens();
    resetMcpOriginatorAuthority();
  });

  test("a malformed generation denies PERMANENTLY and the log never contains the raw wire value", async () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => String(a)).join(" "));
    };
    try {
      const verdict = await recordMcpOriginatorDelivery({
        mcp_originator_token: "mst_r8tok_malformed",
        super_run_id: "run-r8tok-malformed",
        mcp_originator_generation:
          "mst_SECRET_TOKEN_VALUE" as unknown as number,
      });
      expect(verdict).toBe("denied_permanent");
      expect(
        await getMcpOriginatorToken("run-r8tok-malformed"),
      ).toBeUndefined();
      expect(errors.length).toBeGreaterThan(0);
      for (const line of errors) {
        expect(line).not.toContain("mst_SECRET_TOKEN_VALUE");
      }
    } finally {
      console.error = originalError;
    }
  });

  test("a stale generation at-or-below the durable floor denies PERMANENTLY", async () => {
    await admitMcpOriginatorDelivery("run-r8tok-stale", 5);
    expect(
      await recordMcpOriginatorDelivery({
        mcp_originator_token: "mst_r8tok_stale",
        super_run_id: "run-r8tok-stale",
        mcp_originator_generation: 4,
      }),
    ).toBe("denied_permanent");
    expect(await getMcpOriginatorToken("run-r8tok-stale")).toBeUndefined();
  });
});
