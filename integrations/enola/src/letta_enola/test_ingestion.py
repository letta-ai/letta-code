import hashlib
import json
import os
import shutil
import subprocess

import pytest

from letta_enola import SnapshotError, generate, ingest, load_snapshot, render


def git(root, *arguments):
    return subprocess.run(
        ["git", *arguments], cwd=root, check=True, capture_output=True, text=True
    ).stdout.strip()


@pytest.fixture
def memory(tmp_path):
    root = tmp_path / "memory"
    root.mkdir()
    git(root, "init", "-b", "main")
    git(root, "config", "user.name", "Test agent")
    git(root, "config", "user.email", "agent@example.com")
    (root / "MEMORY.md").write_text("# Memory\n")
    git(root, "add", "MEMORY.md")
    git(root, "commit", "-m", "Seed memory")
    return root


def make_snapshot(path, facts=None, *, version=1, count=None):
    path.mkdir(exist_ok=True)
    facts = (
        facts
        if facts is not None
        else [
            {
                "id": "a" * 32,
                "repo": "api",
                "kind": "symbol",
                "name": "handler",
                "relations": [{"kind": "calls", "target": "external.Unknown"}],
            },
            {
                "id": "a" * 32,
                "repo": "api",
                "kind": "symbol",
                "name": "handler",
                "props": {"variant": "overload"},
            },
        ]
    )
    content = b"\n".join(json.dumps(fact).encode() for fact in facts) + b"\n"
    (path / "facts.jsonl").write_bytes(content)
    (path / "receipt.json").write_text(
        json.dumps(
            {
                "format_version": version,
                "snapshot_id": "sha256:fixture",
                "repo_path": "/repo",
                "fact_count": len(facts) if count is None else count,
                "output_hashes": {"facts.jsonl": hashlib.sha256(content).hexdigest()},
                "quality": {"parse_errors": 1},
            }
        )
    )
    return load_snapshot(path)


def test_maps_resolved_relationships_to_native_memory_links(tmp_path):
    snapshot = make_snapshot(
        tmp_path / "snapshot",
        facts=[
            {
                "id": "a" * 32,
                "repo": "web",
                "kind": "symbol",
                "name": "caller",
                "relations": [{"kind": "calls", "target": "handler", "target_id": "b" * 32}],
            },
            {"id": "b" * 32, "repo": "api", "kind": "symbol", "name": "handler"},
        ],
    )
    files = render(snapshot, "services")
    caller = files[f"enola-services/aa/{'a' * 32}.md"]
    assert f"../bb/{'b' * 32}.md" in caller
    assert f"enola-services/bb/{'b' * 32}.md" in files
    assert "aa/MEMORY.md" in files["enola-services/MEMORY.md"]


def test_preserves_declarations_unresolved_targets_and_quality(tmp_path, memory):
    snapshot = make_snapshot(tmp_path / "snapshot")
    report = ingest(snapshot, memory, scope="api")
    evidence = (memory / f"enola-api/aa/{'a' * 32}.md").read_text()
    assert '"variant": "overload"' in evidence and "external.Unknown" in evidence
    assert "../" not in evidence
    assert report["quality"]["parse_errors"] == 1
    assert json.loads((memory / "enola-api/receipt.json").read_text())["output_hashes"]
    assert git(memory, "status", "--porcelain") == ""


def test_reimports_replace_removed_facts_without_duplicate_commits(tmp_path, memory):
    snapshot = make_snapshot(tmp_path / "snapshot")
    first = ingest(snapshot, memory, scope="api")
    unchanged = ingest(snapshot, memory, scope="api")
    assert unchanged["changed"] is False and unchanged["commit"] == first["commit"]
    replacement = make_snapshot(
        tmp_path / "snapshot",
        facts=[
            {"id": "b" * 32, "repo": "api", "kind": "new_kind", "name": "replacement"},
        ],
    )
    updated = ingest(replacement, memory, scope="api")
    assert updated["removed"] == 2
    assert not (memory / f"enola-api/aa/{'a' * 32}.md").exists()
    assert (memory / f"enola-api/bb/{'b' * 32}.md").is_file()


def test_leaves_unrelated_staged_and_unstaged_memory_untouched(tmp_path, memory):
    (memory / "notes.md").write_text("User notes\n")
    git(memory, "add", "notes.md")
    (memory / "private.md").write_text("Unstaged notes\n")
    ingest(make_snapshot(tmp_path / "snapshot"), memory, scope="api")
    assert git(memory, "diff", "--cached", "--name-only") == "notes.md"
    assert "notes.md" not in git(memory, "show", "--name-only", "--format=")
    assert (memory / "private.md").read_text() == "Unstaged notes\n"


def test_refuses_to_overwrite_uncommitted_import_edits(tmp_path, memory):
    snapshot = make_snapshot(tmp_path / "snapshot")
    ingest(snapshot, memory, scope="api")
    index = memory / "enola-api/MEMORY.md"
    index.write_text("User edit\n")
    with pytest.raises(ValueError, match="uncommitted"):
        ingest(snapshot, memory, scope="api")
    assert index.read_text() == "User edit\n"


def test_rejects_ignored_provenance_before_writing(tmp_path, memory):
    (memory / ".gitignore").write_text("*.json\n")
    git(memory, "add", ".gitignore")
    git(memory, "commit", "-m", "Ignore JSON files")
    before = git(memory, "rev-parse", "HEAD")
    with pytest.raises(ValueError, match=r"ignored by Git: enola-api/receipt\.json"):
        ingest(make_snapshot(tmp_path / "snapshot"), memory, scope="api")
    assert not (memory / "enola-api").exists()
    assert git(memory, "rev-parse", "HEAD") == before
    assert git(memory, "status", "--porcelain") == ""


@pytest.mark.parametrize("version,count", [(2, None), (True, None), (1, 99)])
def test_rejects_incompatible_or_incomplete_snapshots(tmp_path, version, count):
    with pytest.raises(SnapshotError):
        make_snapshot(tmp_path, version=version, count=count)


def test_rejects_corruption_and_ignores_stale_optional_artifacts(tmp_path):
    make_snapshot(tmp_path)
    (tmp_path / "insights.json").write_text('[{"title":"stale finding"}]')
    assert load_snapshot(tmp_path).insights == []
    with (tmp_path / "facts.jsonl").open("ab") as file:
        file.write(b"{}")
    with pytest.raises(SnapshotError, match="match the receipt"):
        load_snapshot(tmp_path)


def test_rejects_invalid_scopes_and_symlinks(tmp_path, memory):
    snapshot = make_snapshot(tmp_path / "snapshot")
    for scope in ["../persona", "/absolute", "a/b", "", "api\nother"]:
        with pytest.raises(ValueError):
            ingest(snapshot, memory, scope=scope)
    outside = tmp_path / "outside"
    outside.mkdir()
    (memory / "enola-api").symlink_to(outside, target_is_directory=True)
    git(memory, "add", "enola-api")
    git(memory, "commit", "-m", "Existing symlink")
    with pytest.raises(ValueError, match="symlink"):
        ingest(snapshot, memory, scope="api")
    assert list(outside.iterdir()) == []


@pytest.mark.skipif(
    os.getenv("LETTA_TEST_ENOLA") != "1" or shutil.which("enola") is None,
    reason="Opt in with LETTA_TEST_ENOLA=1 and install the released enola-cli package",
)
def test_released_enola_snapshot_can_be_imported(tmp_path, memory):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "service.py").write_text("def handler():\n    return 1\n")
    snapshot = generate(repo)
    first = ingest(snapshot, memory, scope="repo")
    identity = next(fact["id"] for fact in snapshot.facts if fact["kind"] == "symbol")
    record = memory / f"enola-repo/{identity[:2]}/{identity}.md"
    assert "handler" in record.read_text()
    assert ingest(snapshot, memory, scope="repo")["commit"] == first["commit"]
    (repo / "service.py").write_text("def replacement():\n    return 2\n")
    updated = ingest(generate(repo), memory, scope="repo")
    assert updated["changed"] and not record.exists()
