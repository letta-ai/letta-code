import argparse
import json
import os
import sys

from .importer import ingest, render
from .snapshot import generate, load_snapshot


def main():
    parser = argparse.ArgumentParser(
        description="Import Enola evidence into configured Letta memory"
    )
    parser.add_argument("--repo", help="Generate a snapshot of this repository with released Enola")
    parser.add_argument(
        "--snapshot", help="Existing artifact directory, or custom output for --repo"
    )
    parser.add_argument("--enola-path", default=os.getenv("ENOLA_PATH", "enola"))
    parser.add_argument(
        "--memory-dir", default=os.getenv("LETTA_MEMORY_DIR"), help="Existing Letta MemFS checkout"
    )
    parser.add_argument("--scope", required=True, help="Stable namespace for this import")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if not args.repo and not args.snapshot:
        parser.error("Provide --repo or --snapshot")
    if not args.dry_run and not args.memory_dir:
        parser.error("Provide --memory-dir or LETTA_MEMORY_DIR")
    try:
        snapshot = (
            generate(args.repo, binary=args.enola_path, snapshot_dir=args.snapshot)
            if args.repo
            else load_snapshot(args.snapshot)
        )
        if args.dry_run:
            files = render(snapshot, args.scope)
            result = {
                "files": len(files),
                "bytes": sum(len(content.encode()) for content in files.values()),
                "facts": len(snapshot.facts),
                "edges": len(snapshot.edges),
                "quality": snapshot.receipt.get("quality", {}),
            }
        else:
            result = ingest(snapshot, args.memory_dir, scope=args.scope)
        print(json.dumps(result, indent=2))
        return 0
    except Exception as error:
        print(f"Import failed ({type(error).__name__}): {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
