#!/usr/bin/env python3
"""Backups before a deploy that changes the database (first written for the end-to-end encryption deploy).

Writes to ~/backups/<date>-e2ee/:
  db/      a consistent copy (sqlite3 backup API) of every live SQLite database:
           the main ones in ~/.local/share/aird and every *.sqlite3 under /opt/aird-home
  app-before/   the web build that is live now (aird/static/app)
  source.tar.gz the source tree as it is about to go live (aird/, web/, scripts/, docs/)
  ROLLBACK.sh   puts app-before back (Python rolls forward; the e2ee flag is the off switch)

Reads no secrets and copies no secret files (no .env, no secrets folders).
Run: python3 scripts/e2ee-deploy-backup.py [--dry-run]
"""

from __future__ import annotations

import datetime as dt
import os
import shutil
import sqlite3
import sys
import tarfile
from pathlib import Path

CHECKOUT = Path("/home/vis/aird")
SOURCES = [Path.home() / ".local/share/aird", Path("/opt/aird-home")]
SKIP_PARTS = {"node_modules", ".venv", "__pycache__", ".git"}


def databases() -> list[Path]:
    found: list[Path] = []
    for base in SOURCES:
        if base.is_dir():
            found.extend(p for p in base.rglob("*.sqlite3") if p.is_file() and not (SKIP_PARTS & set(p.parts)))
    return sorted(found)


def backup_db(src: Path, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(f"file:{src}?mode=ro", uri=True) as source, sqlite3.connect(dest) as target:
        source.backup(target)


def source_filter(info: tarfile.TarInfo) -> tarfile.TarInfo | None:
    parts = set(Path(info.name).parts)
    name = Path(info.name).name
    if parts & SKIP_PARTS or name.endswith((".env", ".pem", ".key")) or name == "secrets.env" or "secrets" in parts:
        return None
    return info


def main() -> int:
    dry = "--dry-run" in sys.argv
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d-%H%M")
    out = Path.home() / "backups" / f"{stamp}-e2ee"
    dbs = databases()
    print(f"backup folder: {out}")
    print(f"databases: {len(dbs)}")
    for db in dbs:
        print(f"  {db}")
    if dry:
        return 0
    out.mkdir(parents=True, exist_ok=False)
    for db in dbs:
        rel = db.relative_to("/") if db.is_absolute() else db
        backup_db(db, out / "db" / rel)
    shutil.copytree(CHECKOUT / "aird/static/app", out / "app-before")
    with tarfile.open(out / "source.tar.gz", "w:gz") as tar:
        for part in ("aird", "web", "scripts", "docs"):
            tar.add(CHECKOUT / part, arcname=part, filter=source_filter)
    rollback = out / "ROLLBACK.sh"
    rollback.write_text(
        "#!/usr/bin/env bash\n"
        "# Puts the web build from before the e2ee deploy back. Python rolls forward;\n"
        "# turn the e2ee flag off (Admin -> Features) to hide end-to-end encryption.\n"
        "set -euo pipefail\n"
        f'here="{out}"\n'
        f'app="{CHECKOUT}/aird/static/app"\n'
        'rsync -a "$here/app-before/" "$app/"\n'
        'cp "$here/app-before/manifest.json" "$app/manifest.json"\n'
        'echo "web build restored from $here/app-before"\n'
    )
    os.chmod(rollback, 0o755)
    print(f"done: {sum(1 for _ in (out / 'db').rglob('*.sqlite3'))} databases, app-before, source.tar.gz, ROLLBACK.sh")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
