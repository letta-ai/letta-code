# Provider-memory transaction contract (proposal)

Status: bounded upstream-compatible contract slice; not provider capability acceptance.

## Upstream inspection

- Source clone: `letta-ai/letta-code`, detached revision `637c766b96c6d9b946d4bc60b23727a26d10362f` (2026-12-16).
- Latest release material available at inspection: Letta Code `v0.34.101`, release commit `13eea2da134dc0ec546989c4b601031071ca5e17`, asset `letta.js` SHA-256 `1b4aa1d82b018fea77580521106d4ae6f272a0553e0a879809564b5784bf5c2a`.
- The source has a local `withMemoryOperation` file lease and Git-backed MemFS. It has ordinary memory read/write/sync and Git revision operations, but no provider transaction endpoint, provider-authenticated memory-writer receipt, durable transaction-status read-back, provider CAS, or provider rollback/compensation operation.
- Existing candidate `724d1c8d0c0723ef87faba6d1e7be6772e3a2ccd` was correctly classified as local bounded work: its HMAC/ledger/lock are not provider authority.

## Implemented slice

`src/agent/provider-memory-transaction-contract.ts` defines an upstream-compatible provider seam without a local sidecar. It requires a provider implementation to own:

1. authenticated writer identity and signed receipts;
2. exact target/path binding;
3. atomic expected-version CAS at `begin`;
4. durable commit status and exact read-back;
5. provider-owned compensation and rollback read-back;
6. schema-version fencing.

`ProviderTransactionCoordinator` validates every request and receipt, including content-digest and schema/identity bindings, refuses a non-prepared CAS, accepts only an exact durable idempotent replay, verifies durable status after commit, and compensates after commit failure. It has no filesystem, local ledger, local key, or local lock and therefore cannot falsely claim provider authority.

The tests exercise all six contract requirements against a provider-shaped test double. They are contract tests, not proof that the current Letta provider implements the seam.

## Precise provider-owned contract still required

The current Letta App Server/Letta backend must add and expose a provider implementation of `ProviderTransactionProvider` (or equivalent wire contract) that:

- authenticates the caller's writer identity using provider-issued credentials and verifies signature/key lifecycle;
- binds that identity, `target_id`, canonical path, operation ID, expected version, content digest, and schema version in a provider-authenticated receipt;
- performs CAS and writer exclusion atomically against the canonical memory target, including writers that do not share a local checkout or lock;
- durably persists transaction state before returning and supports status read-back after process/provider restart;
- defines crash semantics between prepare/commit/status and idempotent replay behavior;
- performs provider-owned rollback/compensation with preimage or equivalent recovery state and reports its durable result;
- rejects unsupported schema versions and malformed target/path/version/digest fields at the provider boundary.

Until that provider contract exists and is exercised against a disposable provider target, this package is not installable, activatable, or evidence that the capability is closed. Live Letta was not contacted.
