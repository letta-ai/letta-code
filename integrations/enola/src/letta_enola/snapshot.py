import hashlib
import json
import os
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path


class SnapshotError(ValueError):
    pass


@dataclass(frozen=True)
class Snapshot:
    receipt: dict
    facts: list[dict]
    insights: list[dict]
    flows: dict

    @property
    def edges(self):
        identities = {fact["id"] for fact in self.facts}
        return [
            {
                **relation,
                "source_id": fact["id"],
                "resolved": relation.get("target_id") in identities,
            }
            for fact in self.facts
            for relation in fact.get("relations", [])
        ]


def _read(path: Path) -> bytes:
    if path.stat().st_size > 32 * 1024 * 1024:
        raise SnapshotError(f"Artifact exceeds 32 MiB: {path.name}")
    return path.read_bytes()


def _identity(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{32}", value) is not None


def load_snapshot(directory: str | Path) -> Snapshot:
    directory = Path(directory)
    receipt_bytes = _read(directory / "receipt.json")
    receipt = json.loads(receipt_bytes)
    if (
        not isinstance(receipt, dict)
        or type(receipt.get("format_version")) is not int
        or receipt["format_version"] != 1
        or not isinstance(receipt.get("snapshot_id"), str)
        or not receipt["snapshot_id"]
        or not isinstance(receipt.get("output_hashes"), dict)
    ):
        raise SnapshotError(
            "A format-1 receipt with snapshot identity and output hashes is required"
        )

    def artifact(name, required=False):
        expected = receipt["output_hashes"].get(name)
        if expected is None and not required:
            return None
        if not isinstance(expected, str):
            raise SnapshotError(f"Receipt does not authenticate {name}")
        content = _read(directory / name)
        if hashlib.sha256(content).hexdigest() != expected.removeprefix("sha256:"):
            raise SnapshotError(f"Artifact does not match the receipt: {name}")
        return content

    content = artifact("facts.jsonl", required=True)
    facts = [json.loads(line) for line in content.splitlines() if line.strip()]
    for fact in facts:
        if (
            not isinstance(fact, dict)
            or not _identity(fact.get("id"))
            or not all(
                isinstance(fact.get(key), str) and fact[key] for key in ("kind", "name", "repo")
            )
            or not isinstance(fact.get("relations", []), list)
        ):
            raise SnapshotError("Invalid fact identity, kind, name, repository or relations")
        for relation in fact.get("relations", []):
            if (
                not isinstance(relation, dict)
                or not all(
                    isinstance(relation.get(key), str) and relation[key]
                    for key in ("kind", "target")
                )
                or ("target_id" in relation and not _identity(relation["target_id"]))
            ):
                raise SnapshotError("Invalid typed relation")
    if type(receipt.get("fact_count")) is not int or receipt["fact_count"] != len(facts):
        raise SnapshotError("Receipt fact count does not match facts.jsonl")
    insights_bytes = artifact("insights.json")
    flows_bytes = artifact("flows.json")
    insights = json.loads(insights_bytes) if insights_bytes is not None else []
    flows = json.loads(flows_bytes) if flows_bytes is not None else {}
    if not isinstance(insights, list) or not all(isinstance(item, dict) for item in insights):
        raise SnapshotError("Invalid insights document")
    if not isinstance(flows, dict) or not isinstance(flows.get("flows", []), list):
        raise SnapshotError("Invalid flows document")
    if _read(directory / "receipt.json") != receipt_bytes:
        raise SnapshotError("Receipt changed while reading; retry after indexing finishes")
    return Snapshot(receipt, facts, insights, flows)


def generate(repo: str | Path, *, binary="enola", snapshot_dir=None, timeout=600) -> Snapshot:
    repo = Path(repo).resolve(strict=True)
    if not repo.is_dir():
        raise SnapshotError("repo must be a repository directory; use snapshot input for clusters")
    subprocess.run(
        [str(binary), "--generate", str(repo)],
        cwd=repo,
        check=True,
        timeout=timeout,
        capture_output=True,
        env={
            **os.environ,
            "ENOLA_NO_UPDATE_CHECK": "1",
            "ENOLA_NO_PROMPTS": "1",
            "ENOLA_NO_RUBYDEX_FETCH": "1",
        },
    )
    snapshot = load_snapshot(snapshot_dir or repo / ".enola")
    if Path(snapshot.receipt.get("repo_path", "")).resolve() != repo:
        raise SnapshotError("Generated snapshot does not describe the requested repository")
    return snapshot
