import { afterEach, describe, expect, test } from "bun:test";
import {
  __testOverrideLoadPendingControlRequestStore,
  __testOverrideSavePendingControlRequestStore,
  clearPendingControlRequestStore,
} from "@/channels/pending-control-requests";
import { getChannelRegistry } from "@/channels/registry";
import { __listenClientTestUtils } from "@/websocket/listen-client";

const {
  createRuntime,
  resolveRecoveryBatchId,
  resolvePendingApprovalBatchId,
  rememberPendingApprovalBatchIds,
} = __listenClientTestUtils;

afterEach(async () => {
  const registry = getChannelRegistry();
  if (registry) {
    await registry.stopAll();
  }
  __testOverrideLoadPendingControlRequestStore(null);
  __testOverrideSavePendingControlRequestStore(null);
  clearPendingControlRequestStore();
});

describe("resolveRecoveryBatchId cold-start", () => {
  test("each cold-start call generates a unique batch ID", () => {
    const runtime = createRuntime();
    const id1 = resolveRecoveryBatchId(runtime, [{ toolCallId: "call-1" }]);
    const id2 = resolveRecoveryBatchId(runtime, [{ toolCallId: "call-1" }]);

    expect(id1).not.toBe(id2);
  });
});

describe("resolveRecoveryBatchId warm path", () => {
  test("returns null for ambiguous mapping (multiple batch IDs)", () => {
    const runtime = createRuntime();
    rememberPendingApprovalBatchIds(
      runtime,
      [{ toolCallId: "call-1" }],
      "batch-1",
    );
    rememberPendingApprovalBatchIds(
      runtime,
      [{ toolCallId: "call-2" }],
      "batch-2",
    );

    const batchId = resolveRecoveryBatchId(runtime, [
      { toolCallId: "call-1" },
      { toolCallId: "call-2" },
    ]);

    expect(batchId).toBeNull();
  });
});

describe("resolvePendingApprovalBatchId original behavior preserved", () => {
  test("returns null for conflicting mappings (strict fail-closed)", () => {
    const runtime = createRuntime();
    rememberPendingApprovalBatchIds(
      runtime,
      [{ toolCallId: "call-1" }],
      "batch-a",
    );
    rememberPendingApprovalBatchIds(
      runtime,
      [{ toolCallId: "call-2" }],
      "batch-b",
    );

    const batchId = resolvePendingApprovalBatchId(runtime, [
      { toolCallId: "call-1" },
      { toolCallId: "call-2" },
    ]);
    expect(batchId).toBeNull();
  });
});
