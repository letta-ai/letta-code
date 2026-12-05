import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  __resetOrganizationIdForTests,
  clearOrganizationId,
  peekOrganizationId,
  warmOrganizationId,
} from "@/agent/organization-id";
import type { getBalanceMetadata } from "@/backend/api/metadata";

function fakeBalance(impl: () => Promise<{ organization_id?: string }>): {
  getBalance: typeof getBalanceMetadata;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  const getBalance = (async (options: Record<string, unknown> = {}) => {
    calls.push(options);
    const result = await impl();
    return {
      total_balance: 0,
      monthly_credit_balance: 0,
      purchased_credit_balance: 0,
      billing_tier: "free",
      ...result,
    };
  }) as typeof getBalanceMetadata;
  return { getBalance, calls };
}

describe("organization id resolution", () => {
  beforeEach(() => __resetOrganizationIdForTests());
  afterEach(() => __resetOrganizationIdForTests());

  test("a lookup in flight during clearOrganizationId does not re-cache the old org", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const { getBalance } = fakeBalance(async () => {
      await gate;
      return { organization_id: "org-old" };
    });
    const inFlight = warmOrganizationId({ getBalance });
    clearOrganizationId();
    release();
    expect(await inFlight).toBeUndefined();
    expect(peekOrganizationId()).toBeUndefined();
  });
});
