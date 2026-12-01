# Enola ingestion for Letta

Run released Enola, validate its snapshot, and import the evidence into an existing
Letta MemFS checkout. Facts become ordinary searchable memory records. Resolved
relationships become links between those records; unresolved references stay in
the evidence. Findings, flows, duplicate declarations, and snapshot provenance
are retained.

This is an ingestion adapter. It does not implement a Letta network client, run
agents, install hooks, or introduce another memory store.

## Use

From the Letta repository:

```sh
python -m pip install './integrations/enola[cli]'
letta-enola --repo /workspace/api --memory-dir /path/to/agent/memory --scope api
```

The `cli` extra installs a released `enola-cli` package from PyPI. Omit the extra
when Enola is already installed. `--enola-path` or `ENOLA_PATH` selects its binary.
No Enola source checkout or runtime installer is used.

`--memory-dir` must point to the existing Git-backed MemFS checkout used by the
agent. The SDK's `session.getDeviceStatus()` reports its `memoryDirectory`; run
the adapter on the computer with that checkout. A remote URL is not sufficient.
See [Letta memory](https://docs.letta.com/agent-sdk/memory).

To ingest artifacts already produced by an Enola backend, including a linked
multi-repository snapshot:

```sh
letta-enola --snapshot /workspace/graph --memory-dir /path/to/agent/memory --scope services
```

`--repo` generates a snapshot using the repository's Enola configuration. For a
custom output directory, also supply `--snapshot`. Format-1 receipts, artifact
hashes, identities and matching fact counts are validated before memory changes.
Unlisted optional artifacts are ignored, so stale findings or flows are not
imported. Quality and confidence remain visible rather than becoming guarantees.

Preview without writing:

```sh
letta-enola --snapshot /workspace/graph --scope services --dry-run
```

Or use Python:

```python
from letta_enola import ingest, load_snapshot

snapshot = load_snapshot('/workspace/graph')
result = ingest(snapshot, '/path/to/agent/memory', scope='services')
```

## Storage and updates

The generated scope is `enola-<scope>/`. It contains normal `MEMORY.md` indexes,
one Markdown record per fact identity, and `receipt.json` for provenance. Records
sharing an identity retain their separate declaration evidence. Source names,
properties and findings remain data. The files follow Letta's default memory
depth and size limits; oversized records fail before writing.

Repeat the import to update changed records and remove obsolete ones. Identical
files produce no new commit. Git commits include only this generated scope;
unrelated staged and unstaged memory is left alone. Pending changes inside the
scope, symlinks and unrelated files cause the importer to stop for review. Git
ignore rules that exclude generated files are rejected before writing, so
provenance cannot silently be omitted from the commit.

The result reports a local Git commit. The adapter does not push or manage remote
synchronization; use the configured Letta memory workflow for that. Serialize
imports with other writers to this scope. If a Git hook rejects a commit, the
changes remain in the checkout for review; memory policy is never relaxed.

## Verification

From the Letta repository root:

```sh
python -m pip install './integrations/enola[test]'
python -m pytest -q integrations/enola/src
python -m ruff check integrations/enola/src
python -m ruff format --check integrations/enola/src
```

Tests cover artifact validation, native record mapping, updates, and preservation
of unrelated Git changes. With an installed Enola release, opt into the test that
generates a real snapshot and imports it into a temporary memory checkout:

```sh
LETTA_TEST_ENOLA=1 python -m pytest -q integrations/enola/src -k released_enola
```

The opt-in test runs Enola with its normal artifact and history behavior.
No running Letta server, account, model credentials, or Node.js runtime is needed.
