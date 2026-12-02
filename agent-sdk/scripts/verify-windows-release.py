from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess

DEFAULT_NOTES = [
    "安装器内置终端命令 owo，重开 PowerShell / CMD 后输入 owo 进入交互终端、输入 owo tui 打开全屏 TUI",
    "重复覆盖安装自动复用 PATH 条目，卸载桌面端时自动清理",
    "模型选择器右侧统一显示积分倍率与 DeepSeek 闲时折扣，并优化用量页面与内置自动更新",
]


def run_capture(exe: Path, args: list[str]) -> str:
    res = subprocess.run(
        [str(exe), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
    )
    if res.returncode != 0:
        raise RuntimeError(f"{exe.name} {' '.join(args)} failed (exit={res.returncode}): {res.stderr}")
    return (res.stdout + "\n" + res.stderr).strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify bundled OwO Windows release and generate latest.json")
    parser.add_argument("--version", required=True)
    parser.add_argument("--dist-dir", required=True, type=Path)
    parser.add_argument("--out-dir", required=True, type=Path)
    parser.add_argument("--notes", default="")
    args = parser.parse_args()

    version = args.version.strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit(f"Invalid version format: {version}")

    dist_dir = args.dist_dir.resolve()
    unpacked = dist_dir / "win-unpacked"
    setup_exe = dist_dir / f"OwO Agent-Setup-{version}.exe"
    if not setup_exe.is_file():
        raise SystemExit(f"Missing built installer: {setup_exe}")

    with setup_exe.open("rb") as fh:
        magic = fh.read(2)
    if magic != b"MZ":
        raise SystemExit(f"Invalid PE header on {setup_exe}: {magic!r}")

    cli_exe = unpacked / "resources" / "cli" / "owo.exe"
    agent_exe = unpacked / "resources" / "owo-agent.exe"
    for p in (cli_exe, agent_exe):
        if not p.is_file():
            raise SystemExit(f"Missing bundled binary: {p}")

    cli_ver = run_capture(cli_exe, ["--version"])
    agent_ver = run_capture(agent_exe, ["--version"])
    if not cli_ver or cli_ver != agent_ver:
        raise SystemExit(f"Bundled version mismatch: owo.exe={cli_ver!r} != owo-agent.exe={agent_ver!r}")

    cli_help = run_capture(cli_exe, ["--help"])
    if not re.search(r"\btui\b", cli_help):
        raise SystemExit("Bundled owo.exe --help missing 'tui' subcommand")

    for rel in (
        "views/update-panel.view.js",
        "views/model-picker.view.js",
        "views/usage-panel.view.js",
    ):
        asset = unpacked / "resources" / "web" / rel
        if not asset.is_file():
            raise SystemExit(f"Missing bundled web asset: {asset}")

    out_dir = args.out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    out_name = f"OwO-Agent-Setup-{version}-x64.exe"
    out_exe = out_dir / out_name
    shutil.copy2(setup_exe, out_exe)

    data = out_exe.read_bytes()
    sha256 = hashlib.sha256(data).hexdigest().lower()
    size = len(data)
    released_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    raw_notes = args.notes if args.notes.strip() else os.environ.get("RELEASE_NOTES", "")
    notes = [line.strip() for line in raw_notes.split("|") if line.strip()] if raw_notes.strip() else list(DEFAULT_NOTES)
    manifest = {
        "version": version,
        "released_at": released_at,
        "url": f"https://owo.dafeiyu.homes/downloads/{out_name}",
        "sha256": sha256,
        "size": size,
        "notes": notes,
    }

    (out_dir / "latest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (out_dir / "SHA256SUMS.txt").write_text(
        f"{sha256}  {out_name}\n",
        encoding="utf-8",
    )
    print(f"Release artifact ready: {out_exe} ({size} bytes, sha256={sha256})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
