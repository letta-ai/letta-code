import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import {
  ProviderTransactionCoordinator,
  type ProviderMemoryTransaction,
  type ProviderTransactionProvider,
  type ProviderTransactionReceipt,
} from "./provider-memory-transaction-contract";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function request(overrides: Partial<ProviderMemoryTransaction> = {}): ProviderMemoryTransaction {
  const content = "new memory\n";
  return {
    schemaVersion: 1,
    operationId: "op-1",
    targetId: "agent-1",
    path: "MEMORY.md",
    expectedVersion: "v1",
    content,
    contentSha256: sha256(content),
    writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" },
    ...overrides,
  };
}

function provider(overrides: Partial<ProviderTransactionProvider> = {}): ProviderTransactionProvider {
  return {
    begin: async () => ({ status: "prepared", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v1", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" } }),
    commit: async () => ({ status: "committed", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v2", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" } }),
    readStatus: async () => ({ status: "committed", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v2", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" } }),
    compensate: async () => ({ status: "compensated", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v1", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" } }),
    ...overrides,
  };
}

test("provider receipt authenticates writer and binds target/path", async () => {
  const calls: string[] = [];
  const p = provider({
    begin: async (tx) => { calls.push("begin"); return { status: "prepared", operationId: tx.operationId, targetId: tx.targetId, path: tx.path, version: tx.expectedVersion, writer: tx.writer }; },
    commit: async (tx) => { calls.push("commit"); return { status: "committed", operationId: tx.operationId, targetId: tx.targetId, path: tx.path, version: "v2", writer: tx.writer }; },
    readStatus: async () => { calls.push("read"); return { status: "committed", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v2", writer: request().writer }; },
  });
  const result = await new ProviderTransactionCoordinator(p).apply(request());
  expect(result.status).toBe("committed");
  expect(calls).toEqual(["begin", "commit", "read"]);
});

test("rejects a provider receipt with mismatched target or path", async () => {
  const p = provider({ commit: async () => ({ status: "committed", operationId: "op-1", targetId: "other-agent", path: "MEMORY.md", version: "v2", writer: request().writer }) });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("target/path binding");
});

test("requires provider CAS preparation and durable committed read-back", async () => {
  const p = provider({ begin: async () => ({ status: "conflict", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v9", writer: request().writer }) });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("compare-and-swap");
});

test("compensates and reads back rollback after a failed commit", async () => {
  const calls: string[] = [];
  const p = provider({
    commit: async () => { calls.push("commit"); throw new Error("provider commit failed"); },
    compensate: async () => { calls.push("compensate"); return { status: "compensated", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v1", writer: request().writer }; },
    readStatus: async () => { calls.push("read"); return { status: "compensated", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v1", writer: request().writer }; },
  });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("commit failed");
  expect(calls).toEqual(["commit", "compensate", "read"]);
});

test("schema/version fencing rejects unsupported requests and receipts", async () => {
  await expect(new ProviderTransactionCoordinator(provider()).apply(request({ schemaVersion: 2 as never }))).rejects.toThrow("schema version");
  const p = provider({ begin: async () => ({ status: "prepared", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", version: "v1", writer: request().writer, schemaVersion: 2 } as unknown as ProviderTransactionReceipt) });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("schema version");
});
