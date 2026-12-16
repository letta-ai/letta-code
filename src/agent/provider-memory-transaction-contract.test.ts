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
    begin: async () => ({ status: "prepared", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v1", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" }, schemaVersion: 1 as const }),
    commit: async () => ({ status: "committed", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v2", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" }, schemaVersion: 1 as const }),
    readStatus: async () => ({ status: "committed", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v2", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" }, schemaVersion: 1 as const }),
    compensate: async () => ({ status: "compensated", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v1", writer: { issuer: "https://provider.test", subject: "writer-1", keyId: "key-1", algorithm: "ed25519", signature: "sig" }, schemaVersion: 1 as const }),
    ...overrides,
  };
}

test("provider receipt authenticates writer and binds target/path", async () => {
  const calls: string[] = [];
  const p = provider({
    begin: async (tx: ProviderMemoryTransaction) => { calls.push("begin"); return { status: "prepared", operationId: tx.operationId, targetId: tx.targetId, path: tx.path, expectedVersion: tx.expectedVersion, contentSha256: tx.contentSha256, version: tx.expectedVersion, writer: tx.writer, schemaVersion: 1 as const }; },
    commit: async (tx: ProviderMemoryTransaction) => { calls.push("commit"); return { status: "committed", operationId: tx.operationId, targetId: tx.targetId, path: tx.path, expectedVersion: tx.expectedVersion, contentSha256: tx.contentSha256, version: "v2", writer: tx.writer, schemaVersion: 1 as const }; },
    readStatus: async () => { calls.push("read"); return { status: "committed", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v2", writer: request().writer, schemaVersion: 1 as const }; },
  });
  const result = await new ProviderTransactionCoordinator(p).apply(request());
  expect(result.status).toBe("committed");
  expect(calls).toEqual(["begin", "commit", "read"]);
});

test("rejects a provider receipt with mismatched target or path", async () => {
  const p = provider({ commit: async () => ({ status: "committed", operationId: "op-1", targetId: "other-agent", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v2", writer: request().writer, schemaVersion: 1 as const }) });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("target/path binding");
});

test("requires provider CAS preparation and durable committed read-back", async () => {
  const p = provider({ begin: async () => ({ status: "conflict", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v9", writer: request().writer, schemaVersion: 1 as const }) });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("compare-and-swap");
});

test("compensates and reads back rollback after a failed commit", async () => {
  const calls: string[] = [];
  const p = provider({
    commit: async () => { calls.push("commit"); throw new Error("provider commit failed"); },
    compensate: async () => { calls.push("compensate"); return { status: "compensated", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v1", writer: request().writer, schemaVersion: 1 as const }; },
    readStatus: async () => { calls.push("read"); return { status: "compensated", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v1", writer: request().writer, schemaVersion: 1 as const }; },
  });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("commit failed");
  expect(calls).toEqual(["commit", "compensate", "read"]);
});

test("schema/version fencing rejects unsupported requests and receipts", async () => {
  await expect(new ProviderTransactionCoordinator(provider()).apply(request({ schemaVersion: 2 as never }))).rejects.toThrow("schema version");
  const p = provider({ begin: async () => ({ status: "prepared", operationId: "op-1", targetId: "agent-1", path: "MEMORY.md", expectedVersion: "v1", contentSha256: sha256("new memory\n"), version: "v1", writer: request().writer, schemaVersion: 2 } as unknown as ProviderTransactionReceipt) });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("schema version");
});

test("rejects replay status with a different content binding", async () => {
  const p = provider({
    begin: async () => ({ ...await provider().begin(request()), status: "committed" as const }),
    readStatus: async () => ({ ...await provider().readStatus("op-1"), contentSha256: sha256("different\n") }),
  });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("transaction binding");
});

test("rejects malformed receipts and omitted writer algorithm", async () => {
  const malformed = provider({ begin: async () => undefined as never });
  await expect(new ProviderTransactionCoordinator(malformed).apply(request())).rejects.toThrow("malformed receipt");
  const identity = provider({ begin: async () => ({ ...await provider().begin(request()), writer: { ...request().writer, algorithm: "unknown" } } as never) });
  await expect(new ProviderTransactionCoordinator(identity).apply(request())).rejects.toThrow("authenticated writer binding");
});

test("rejects stale CAS and content digest mismatch before provider writes", async () => {
  const calls: string[] = [];
  const stale = provider({ begin: async () => { calls.push("begin"); return { ...await provider().begin(request()), status: "conflict" as const, version: "v9" }; } });
  await expect(new ProviderTransactionCoordinator(stale).apply(request())).rejects.toThrow("compare-and-swap");
  await expect(new ProviderTransactionCoordinator(provider()).apply(request({ content: "tampered\n" }))).rejects.toThrow("content digest");
  expect(calls).toEqual(["begin"]);
});

test("fails closed when rollback receipt or durable status is ambiguous", async () => {
  const p = provider({
    commit: async () => { throw new Error("commit failed"); },
    compensate: async () => ({ ...await provider().compensate(request()), status: "prepared" as const }),
  });
  await expect(new ProviderTransactionCoordinator(p).apply(request())).rejects.toThrow("rollback/compensation");
});
