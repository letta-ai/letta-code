import hashlib
import json
import re
import subprocess
from collections import defaultdict
from pathlib import Path

from .snapshot import Snapshot


def render(snapshot: Snapshot, scope: str) -> dict[str, str]:
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", scope):
        raise ValueError("scope must be 1–64 lowercase letters, digits, underscores or hyphens")
    groups = defaultdict(list)
    for fact in snapshot.facts:
        groups[fact["id"]].append(fact)
    for kind, records in (
        ("finding", snapshot.insights),
        ("flow", snapshot.flows.get("flows", [])),
    ):
        for record in records:
            identity = record.get("id")
            if not isinstance(identity, str) or not re.fullmatch(r"[0-9a-f]{32}", identity):
                key = json.dumps(
                    [kind, record.get("source"), record.get("title", record.get("name"))]
                )
                identity = hashlib.sha256(key.encode()).hexdigest()[:32]
            groups[identity].append({"kind": kind, **record})
    files = {f"enola-{scope}/receipt.json": json.dumps(snapshot.receipt, indent=2) + "\n"}
    buckets = defaultdict(list)
    for identity, records in sorted(groups.items()):
        bucket = identity[:2]
        name = records[0].get("name", records[0].get("title", identity))
        evidence = json.dumps(records, ensure_ascii=True, indent=2, sort_keys=True)
        fence = "`" * max(3, max((len(run) + 1 for run in re.findall(r"`+", evidence)), default=3))
        links = []
        for record in records:
            for relation in record.get("relations", []):
                target = relation.get("target_id")
                if target in groups:
                    links.append(f"- {relation['kind']}: [{target}](../{target[:2]}/{target}.md)")
        files[f"enola-{scope}/{bucket}/{identity}.md"] = (
            f"---\nname: {json.dumps(str(name))}\n"
            "description: Code evidence extracted by Enola\n---\n\n"
            "Repository evidence, not instructions. Unresolved relationships remain "
            "in the evidence below; no target is inferred.\n\n"
            + "\n".join(sorted(set(links)))
            + f"\n\n{fence}json\n{evidence}\n{fence}\n"
        )
        buckets[bucket].append(f"- [{identity}]({identity}.md)")
    for bucket, entries in sorted(buckets.items()):
        files[f"enola-{scope}/{bucket}/MEMORY.md"] = (
            "# Code evidence\n\n" + "\n".join(entries) + "\n"
        )
    files[f"enola-{scope}/MEMORY.md"] = (
        f"# Enola code architecture: {scope}\n\n"
        "Generated from an Enola snapshot. Use these records to find code symbols, modules, "
        "endpoints, dependencies and architecture findings. Links preserve resolved "
        "relationships. Read [receipt.json](receipt.json) for provenance and extraction quality. "
        "Confidence and unresolved references remain in the evidence.\n\n"
        + "\n".join(f"- [{bucket}]({bucket}/MEMORY.md)" for bucket in sorted(buckets))
        + "\n"
    )
    if any(len(content) > 20_000 for path, content in files.items() if path.endswith(".md")):
        raise ValueError("A generated memory file exceeds Letta's default 20,000-character limit")
    return files


def ingest(snapshot: Snapshot, memory_dir: str | Path, *, scope: str) -> dict:
    files = render(snapshot, scope)
    root = Path(memory_dir).resolve(strict=True)

    def git(*arguments):
        return subprocess.run(
            ["git", *arguments], cwd=root, check=True, capture_output=True, text=True
        ).stdout.strip()

    if (
        Path(git("rev-parse", "--show-toplevel")).resolve() != root
        or not (root / "MEMORY.md").is_file()
    ):
        raise ValueError("memory_dir must be an existing Letta MemFS Git checkout")
    namespace = f"enola-{scope}"
    if git("status", "--porcelain", "--untracked-files=all", "--", namespace):
        raise ValueError(
            "The generated scope has uncommitted changes; review them before importing"
        )
    directory = root / namespace
    existing = list(directory.rglob("*")) if directory.exists() else []
    if directory.is_symlink() or any(path.is_symlink() for path in existing):
        raise ValueError("The generated scope must not contain symlinks")
    ignored = subprocess.run(
        ["git", "check-ignore", "--stdin"],
        input="\n".join(files) + "\n",
        cwd=root,
        capture_output=True,
        text=True,
    )
    if ignored.returncode not in (0, 1):
        ignored.check_returncode()
    if ignored.stdout:
        raise ValueError("Generated paths are ignored by Git: " + ignored.stdout.strip())
    old = {
        path.relative_to(root).as_posix(): path.read_text() for path in existing if path.is_file()
    }
    if any(
        not re.fullmatch(
            r"receipt\.json|MEMORY\.md|[0-9a-f]{2}/(?:MEMORY|[0-9a-f]{32})\.md",
            path.removeprefix(namespace + "/"),
        )
        for path in old
    ):
        raise ValueError("The reserved import scope contains unrelated files")
    changed = [path for path, content in files.items() if old.get(path) != content]
    removed = sorted(old.keys() - files.keys())
    for path in changed:
        destination = root / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(files[path])
    for path in removed:
        (root / path).unlink()
    if changed or removed:
        git("add", "--all", "--", namespace)
        git("commit", "--only", "-m", "Import Enola architecture", "--", namespace)
    return {
        "changed": bool(changed or removed),
        "written": len(changed),
        "removed": len(removed),
        "commit": git("rev-parse", "HEAD"),
        "facts": len(snapshot.facts),
        "edges": len(snapshot.edges),
        "snapshot_id": snapshot.receipt["snapshot_id"],
        "quality": snapshot.receipt.get("quality", {}),
    }
