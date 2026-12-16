import { createHash } from "node:crypto";

/**
 * Upstream-compatible provider transaction contract.
 *
 * This module deliberately contains no local persistence, lock, receipt signer,
 * or filesystem mutation. The provider implementation owns those authorities.
 */

export const PROVIDER_TRANSACTION_SCHEMA_VERSION = 1 as const;
export type ProviderTransactionStatus = "prepared" | "committed" | "conflict" | "compensated";

export interface ProviderWriterIdentity {
  issuer: string;
  subject: string;
  keyId: string;
  algorithm: "ed25519" | "rsa-pss-sha256";
  signature: string;
}

export interface ProviderMemoryTransaction {
  schemaVersion: 1;
  operationId: string;
  targetId: string;
  path: string;
  expectedVersion: string;
  content: string;
  contentSha256: string;
  writer: ProviderWriterIdentity;
}

export interface ProviderTransactionReceipt {
  status: ProviderTransactionStatus;
  operationId: string;
  targetId: string;
  path: string;
  expectedVersion: string;
  contentSha256: string;
  version: string;
  writer: ProviderWriterIdentity;
  schemaVersion: 1;
}

export interface ProviderTransactionProvider {
  /** Atomically authenticates writer, binds target/path, and performs CAS. */
  begin(transaction: ProviderMemoryTransaction): Promise<ProviderTransactionReceipt>;
  /** Commits only the prepared operation; provider must durably record status. */
  commit(transaction: ProviderMemoryTransaction): Promise<ProviderTransactionReceipt>;
  /** Reads the provider's durable transaction status, not a local cache. */
  readStatus(operationId: string): Promise<ProviderTransactionReceipt>;
  /** Applies provider-owned compensation guarded by the transaction identity. */
  compensate(transaction: ProviderMemoryTransaction): Promise<ProviderTransactionReceipt>;
}

function fail(message: string): never {
  throw new Error(`Invalid provider transaction: ${message}`);
}

function validateRequest(transaction: ProviderMemoryTransaction): void {
  if (!transaction || typeof transaction !== "object") fail("request");
  if (transaction.schemaVersion !== PROVIDER_TRANSACTION_SCHEMA_VERSION) fail("schema version");
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(transaction.operationId)) fail("operation id");
  if (!/^[A-Za-z0-9._:-]{1,256}$/.test(transaction.targetId)) fail("target id");
  if (!/^(?!\/)(?!.*(?:^|\/)\.\.?\/?)(?!.*\\)[A-Za-z0-9._/-]{1,512}$/.test(transaction.path)) fail("canonical path");
  if (!/^v[0-9A-Za-z._:-]{1,128}$/.test(transaction.expectedVersion)) fail("expected version");
  if (!/^[a-f0-9]{64}$/.test(transaction.contentSha256)) fail("content digest");
  if (typeof transaction.content !== "string" || createHash("sha256").update(transaction.content).digest("hex") !== transaction.contentSha256) fail("content digest");
  if (!transaction.writer || typeof transaction.writer !== "object") fail("writer identity");
  if (!transaction.writer.issuer || !transaction.writer.subject || !transaction.writer.keyId || !transaction.writer.signature) fail("writer identity");
  if (transaction.writer.algorithm !== "ed25519" && transaction.writer.algorithm !== "rsa-pss-sha256") fail("writer algorithm");
}

function validateReceipt(transaction: ProviderMemoryTransaction, receipt: ProviderTransactionReceipt): void {
  if (!receipt || typeof receipt !== "object") fail("malformed receipt");
  if (receipt.schemaVersion !== PROVIDER_TRANSACTION_SCHEMA_VERSION) fail("schema version receipt");
  if (receipt.operationId !== transaction.operationId || receipt.targetId !== transaction.targetId || receipt.path !== transaction.path) fail("target/path binding");
  if (receipt.expectedVersion !== transaction.expectedVersion || receipt.contentSha256 !== transaction.contentSha256) fail("transaction binding");
  if (!receipt.writer || receipt.writer.issuer !== transaction.writer.issuer || receipt.writer.subject !== transaction.writer.subject || receipt.writer.keyId !== transaction.writer.keyId || receipt.writer.algorithm !== transaction.writer.algorithm || receipt.writer.signature !== transaction.writer.signature) fail("authenticated writer binding");
}

export class ProviderTransactionCoordinator {
  constructor(private readonly provider: ProviderTransactionProvider) {}

  async apply(transaction: ProviderMemoryTransaction): Promise<ProviderTransactionReceipt> {
    validateRequest(transaction);
    const prepared = await this.provider.begin(transaction);
    validateReceipt(transaction, prepared);
    if (prepared.status === "committed") {
      const durable = await this.provider.readStatus(transaction.operationId);
      validateReceipt(transaction, durable);
      if (durable.status !== "committed" || durable.version !== prepared.version) fail("replay status");
      return durable;
    }
    if (prepared.status !== "prepared") fail("compare-and-swap was not prepared");
    if (prepared.version !== transaction.expectedVersion) fail("compare-and-swap version");

    try {
      const committed = await this.provider.commit(transaction);
      validateReceipt(transaction, committed);
      if (committed.status !== "committed") fail("provider did not commit");
      const durable = await this.provider.readStatus(transaction.operationId);
      validateReceipt(transaction, durable);
      if (durable.status !== "committed" || durable.version !== committed.version) fail("durable transaction read-back");
      return durable;
    } catch (error) {
      const compensation = await this.provider.compensate(transaction);
      validateReceipt(transaction, compensation);
      if (compensation.status !== "compensated") fail("rollback/compensation");
      const durable = await this.provider.readStatus(transaction.operationId);
      validateReceipt(transaction, durable);
      if (durable.status !== "compensated") {
        throw new Error(`${error instanceof Error ? error.message : String(error)}; durable rollback read-back failed`);
      }
      throw error;
    }
  }
}
