"""Per-person progress of moving plain data to sealed data (``e2e_migrations``, docs/e2ee-format.md §11).

The browser does the moving; the server keeps where it got to, so it resumes
after a reload. A section name is ``[a-z][a-z0-9_-]{0,31}`` (``chat``,
``lists``, …); its state is ``todo``, ``running`` or ``done``, and its
progress any JSON object up to 16 KB (the client's cursor).

Finished sections are what the nightly ``keys.vacuum`` job looks for, and a
``running`` one updated in the last :data:`RUNNING_FRESH_MS` holds VACUUM back.
"""

from __future__ import annotations

import re
from typing import Any

from aird.next.keys import store, verify
from aird.next.keys.errors import fail, malformed
from aird.next.keys.schema import dumps, loads, now_ms, ready, write

SECTION_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
STATES = ("todo", "running", "done")
MAX_PROGRESS_BYTES = 16 * 1024
MAX_SECTIONS = 64
#: A migration still counts as running if it was updated this recently (a browser that left stops counting).
RUNNING_FRESH_MS = 2 * 3600 * 1000


def listing(conn: Any, username: str) -> dict[str, dict[str, Any]]:
    """``GET /api/keys/migrations``: ``{section: {state, progress, updatedAt}}``."""
    return {
        str(r["section"]): {"state": str(r["state"]), "progress": loads(r["progress_json"], {}), "updatedAt": int(r["updated_at"])}
        for r in ready(conn).execute("SELECT * FROM e2e_migrations WHERE username = ? ORDER BY section", (username,))
    }


def put(conn: Any, username: str, section: str, body: dict[str, Any]) -> dict[str, Any]:
    """``PUT /api/keys/migrations/<section>`` ``{state, progress}``."""
    if not SECTION_RE.match(section or ""):
        raise malformed("section")
    state = body.get("state")
    if state not in STATES:
        raise malformed("state")
    progress = body.get("progress", {})
    if progress is None:
        progress = {}
    verify.obj(progress, "progress")
    if len(dumps(progress).encode("utf-8")) > MAX_PROGRESS_BYTES:
        raise fail(413, "too_large", "progress")
    now = now_ms()
    with write(conn) as rows:
        if store.account(rows, username) is None:
            raise fail(409, "not_on")
        count = rows.execute(
            "SELECT COUNT(*) FROM e2e_migrations WHERE username = ? AND section != ?", (username, section)
        ).fetchone()[0]
        if int(count) >= MAX_SECTIONS:
            raise malformed("section")
        rows.execute(
            "INSERT INTO e2e_migrations (username, section, state, progress_json, updated_at) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(username, section) DO UPDATE SET state = excluded.state, progress_json = excluded.progress_json, "
            "updated_at = excluded.updated_at",
            (username, section, state, dumps(progress), now),
        )
    return {"section": section, "state": state, "progress": progress, "updatedAt": now}


def finished_since(conn: Any, since: int) -> list[tuple[str, str]]:
    """``(username, section)`` of migrations that reached ``done`` after *since* (ms)."""
    return [
        (str(r["username"]), str(r["section"]))
        for r in ready(conn).execute(
            "SELECT username, section FROM e2e_migrations WHERE state = 'done' AND updated_at > ? ORDER BY username, section",
            (int(since),),
        )
    ]


def any_running(conn: Any, *, now: int | None = None) -> bool:
    """Whether some migration is ``running`` and was updated in the last :data:`RUNNING_FRESH_MS`."""
    current = now if now is not None else now_ms()
    row = ready(conn).execute(
        "SELECT 1 FROM e2e_migrations WHERE state = 'running' AND updated_at > ? LIMIT 1", (current - RUNNING_FRESH_MS,)
    ).fetchone()
    return row is not None
