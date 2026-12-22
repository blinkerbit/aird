"""Re-sync the Planner's calendar entries of every open task (docs/planner-api.md §5).

    python -m aird.next.planner.resync [--apply] [--db PATH]

For every list whose organizer the Planner applies to (``aird.next.planner.allows``),
each task's entries are worked out again with :func:`aird.mail.bridge.sync_task`:
lines with a due date, and lines that still have a copy (done, undated or moved
since; theirs go). This replaces the old 15-minute busy copies (source ``list``)
with free ones for the task's people.

Without ``--apply`` nothing is written: it prints how many entries would be
added, changed and removed, and how many people that touches. With ``--apply``
it writes them (the Stalwart and connected-calendar copies too). Running it
again changes nothing: an entry that is already right is not sent again.

The database is ``--db``, else ``aird.constants.DB_PATH``, else the server's
default (``<data dir>/aird.sqlite3``). Run it with the server's environment
(``AIRD_PUBLIC_BASE_URL`` and the mail settings), as the service runs, so the
links and the Stalwart copies are right; with no Stalwart configured the
entries stay in Aird (and its ICS feed) only.
"""

from __future__ import annotations

import logging
import os
import sqlite3
import sys
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

logger = logging.getLogger(__name__)

USAGE = "usage: python -m aird.next.planner.resync [--apply] [--db PATH]"


@dataclass
class Report:
    lists: int = 0
    tasks: int = 0
    added: int = 0
    changed: int = 0
    removed: int = 0
    people: set[str] = field(default_factory=set)


def _organizers(conn: sqlite3.Connection) -> dict[str, str]:
    """{list id: organizer} of every list."""
    return {str(row[0]): str(row[1] or "") for row in conn.execute("SELECT id, organizer FROM collab_lists").fetchall()}


def _candidates(conn: sqlite3.Connection, list_ids: set[str]) -> list[tuple[str, str]]:
    """(item id, list id) of lines with a due date, or with a copy already, in *list_ids*, oldest first."""
    from aird.mail import store

    found: dict[str, str] = {}
    for row in conn.execute("SELECT * FROM list_items ORDER BY created_at, id").fetchall():
        keys = row.keys()
        list_id = str(row["list_id"] or "")
        if list_id not in list_ids:
            continue
        if row["due_at"] or ("due_date" in keys and row["due_date"]):
            found[str(row["id"])] = list_id
    for item_id in store.source_ids(conn, "list"):
        if item_id in found:
            continue
        row = conn.execute("SELECT list_id FROM list_items WHERE id = ?", (item_id,)).fetchone()
        list_id = str(row[0] or "") if row is not None else ""
        if list_id in list_ids:
            found[item_id] = list_id
    return list(found.items())


def run(conn: sqlite3.Connection, *, apply: bool = False) -> Report:
    """Work out (and with *apply*, write) the entries of every task of the lists the Planner applies to."""
    from aird.mail import bridge
    from aird.next import planner

    report = Report()
    if not planner.on():
        return report
    allowed = {list_id for list_id, organizer in _organizers(conn).items() if organizer and planner.allows(conn, organizer)}
    report.lists = len(allowed)
    e2e_of: dict[str, bool] = {}
    for item_id, list_id in _candidates(conn, allowed):
        if list_id not in e2e_of:
            e2e_of[list_id] = bridge._list_e2e(conn, list_id)
        try:
            done = bridge.sync_task(conn, item_id, e2e=e2e_of[list_id], apply=apply)
        except Exception:  # noqa: BLE001 - one bad line must not stop the rest
            logger.warning("planner resync: line %s failed", item_id, exc_info=True)
            continue
        report.tasks += 1
        report.added += len(done.added)
        report.changed += len(done.changed)
        report.removed += len(done.removed)
        report.people |= {name.casefold() for name in done.people}
    return report


def _db_path(given: str | None) -> str:
    if given:
        return given
    import aird.constants as constants

    path = getattr(constants, "DB_PATH", None)
    if path:
        return str(path)
    from aird.database.db import get_data_dir

    return os.path.join(get_data_dir(), "aird.sqlite3")


def _prepare(conn: sqlite3.Connection, path: str) -> None:
    """What the server sets up before list code runs: the shared connection (flags), the base URL, the tables."""
    import aird.config as app_config
    import aird.constants as constants

    constants.DB_CONN = conn
    constants.DB_PATH = path
    if not getattr(app_config, "PUBLIC_BASE_URL", None) and os.environ.get("AIRD_PUBLIC_BASE_URL", "").strip():
        app_config.PUBLIC_BASE_URL = os.environ["AIRD_PUBLIC_BASE_URL"].strip()
    from aird.mail.schema import ensure_mail_schema
    from aird.plugins.collab.schema import ensure_collab_schema

    ensure_collab_schema(conn)
    ensure_mail_schema(conn)


def main(argv: Sequence[str] | None = None, *, out: Any = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    write_out = out or sys.stdout
    apply = False
    db: str | None = None
    while args:
        item = args.pop(0)
        if item == "--apply":
            apply = True
        elif item == "--db" and args:
            db = args.pop(0)
        elif item.startswith("--db="):
            db = item.split("=", 1)[1]
        else:
            print(USAGE, file=sys.stderr)
            return 2
    path = _db_path(db)
    if not os.path.exists(path):
        print(f"no database at {path}", file=sys.stderr)
        return 1
    conn = sqlite3.connect(path, timeout=10, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 10000")
    try:
        _prepare(conn, path)
        from aird.next import planner

        if not planner.on():
            print("the planner flag is off: nothing to do", file=write_out)
            return 0
        report = run(conn, apply=apply)
    finally:
        conn.close()
    verb = "" if apply else "would be "
    print(
        f"{report.tasks} line(s) in {report.lists} list(s): {report.added} entries {verb}added, "
        f"{report.changed} {verb}changed, {report.removed} {verb}removed, for {len(report.people)} people",
        file=write_out,
    )
    if not apply:
        print("dry run: add --apply to write them", file=write_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
