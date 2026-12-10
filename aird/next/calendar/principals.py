"""Who a calendar can be shared with: ``GET /api/calendar/principals?q=…`` or ``?ids=a,b`` (flag ``calendar``).

Stalwart keeps its directory to its admin. A person's ``Principal/query`` is
refused ("The administrator has disabled directory queries"), and their
``Principal/get`` of anyone else answers ``notFound``. So the web app's share
dialog asks Aird, which answers from its own data, people with a mailbox,
without the admin token.

* ``q`` follows the directory search's rules (``/api/users/search``): username
  or display name containing the text, case-insensitive, active people only,
  2–128 characters, at most 20 by username. Their mailbox address matches too;
  that search already shows it.
* ``ids`` names principal ids, comma-separated, at most 20: those people, if
  active.

A principal's id is the JMAP id of the person's Stalwart account, which is what
``mailboxes.stalwart_id`` holds. On staging, the management API's account id,
the JMAP account id and ``currentUserPrincipalId`` are one string.
"""

from __future__ import annotations

import re
import sqlite3
from typing import Any

from aird.next.calendar import db
from aird.next.core.http import ApiError

PLUGIN = "calendar"
MAX_RESULTS = 20
QUERY_MIN = 2
_ID = re.compile(r"[A-Za-z0-9_-]{1,255}")  # the JMAP Id syntax (RFC 8620, 1.2)


def _query_max() -> int:
    from aird.constants.input_limits import USER_SEARCH_QUERY_MAX_LEN

    return int(USER_SEARCH_QUERY_MAX_LEN)


def _has_display_name(conn: sqlite3.Connection) -> bool:
    return any(row[1] == "display_name" for row in conn.execute("PRAGMA table_info(users)").fetchall())


def _select(conn: sqlite3.Connection, where: str, params: list[Any]) -> list[dict[str, str]]:
    shown = "u.display_name" if _has_display_name(conn) else "''"
    rows = conn.execute(
        f"SELECT u.username, {shown}, m.address, m.stalwart_id FROM users u JOIN mailboxes m ON m.username = u.username "  # noqa: S608
        f"WHERE u.active = 1 AND m.stalwart_id <> '' AND ({where}) ORDER BY u.username LIMIT {MAX_RESULTS}",
        params,
    ).fetchall()
    out = []
    for username, display_name, address, principal_id in rows:
        item = {"id": str(principal_id), "username": str(username), "name": str(display_name or "").strip() or str(username)}
        if address:
            item["address"] = str(address)
        out.append(item)
    return out


def search(conn: sqlite3.Connection, query: str) -> list[dict[str, str]]:
    text = query.strip()
    if not QUERY_MIN <= len(text) <= _query_max():
        return []
    like = "%" + text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    fields = ["u.username", "m.address"] + (["u.display_name"] if _has_display_name(conn) else [])
    return _select(conn, " OR ".join(f"{field} LIKE ? ESCAPE '\\'" for field in fields), [like] * len(fields))


def parse_ids(value: str) -> list[str]:
    ids = list(dict.fromkeys(part.strip() for part in value.split(",") if part.strip()))
    if any(not _ID.fullmatch(item) for item in ids):
        raise ApiError(400, "bad_request", "bad_ids")
    if len(ids) > MAX_RESULTS:
        raise ApiError(400, "bad_request", "too_many_ids")
    return ids


def by_ids(conn: sqlite3.Connection, ids: list[str]) -> list[dict[str, str]]:
    if not ids:
        return []
    return _select(conn, f"m.stalwart_id IN ({','.join('?' * len(ids))})", list(ids))


def find(*, q: str | None = None, ids: str | None = None) -> dict[str, Any]:
    """The ``CalendarPrincipalList`` reply. Blocking (SQLite)."""
    wanted = parse_ids(ids) if ids and ids.strip() else None
    try:
        with db.session() as conn:
            found = by_ids(conn, wanted) if wanted is not None else search(conn, q or "")
    except sqlite3.OperationalError:  # no mail tables on this server: nobody has a mailbox
        found = []
    return {"principals": found}
