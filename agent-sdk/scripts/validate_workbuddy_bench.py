"""Check the pinned WorkBuddy Bench runner and both extracted task sets."""

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path


SDK = Path(__file__).resolve().parents[1]
FREEZE = SDK / "evals" / "workbuddy-v1" / "freeze.json"
DEFAULT_RUNNER = SDK.parent.parent / "workbuddy-bench"


def dataset_fingerprint(root: Path) -> str:
    fingerprint = hashlib.sha256()
    for path in sorted(root.rglob("*"), key=lambda entry: entry.relative_to(root).as_posix()):
        if path.is_symlink() or path.is_junction():
            raise ValueError(f"Unexpected link in dataset: {path}")
        if path.is_dir():
            continue
        with path.open("rb") as handle:
            digest = hashlib.file_digest(handle, "sha256")
        relative = path.relative_to(root).as_posix()
        fingerprint.update(relative.encode("utf-8") + b"\0" + digest.digest())
    return fingerprint.hexdigest()


def validate(runner: Path, freeze: dict) -> None:
    commit = subprocess.check_output(
        ["git", "-C", str(runner), "rev-parse", "HEAD"], text=True
    ).strip()
    if commit != freeze["runner_commit"]:
        raise ValueError(f"Runner commit mismatch: expected {freeze['runner_commit']}, got {commit}")
    subprocess.run(["git", "-C", str(runner), "diff", "--quiet", "HEAD", "--"], check=True)

    for suite in freeze["suites"]:
        root = runner / suite["path"]
        entries = list((root / "tasks").iterdir())
        if any(not entry.is_dir() or not (entry / "instruction.md").is_file() for entry in entries):
            raise ValueError(f"Unexpected task layout in {root}")
        if sorted(entry.name for entry in entries) != suite["task_ids"]:
            raise ValueError(f"Task list mismatch for {suite['name']}")
        if dataset_fingerprint(root) != suite["tree_sha256"]:
            raise ValueError(f"Dataset content mismatch for {suite['name']}")
        print(f"{suite['name']}: {len(entries)} tasks verified")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runner", type=Path, default=DEFAULT_RUNNER)
    args = parser.parse_args()
    try:
        freeze = json.loads(FREEZE.read_text(encoding="utf-8"))
        validate(args.runner, freeze)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"WorkBuddy Bench validation failed: {error}", file=sys.stderr)
        return 1
    print(f"{freeze['name']} verified ({freeze['runner_commit'][:12]})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
