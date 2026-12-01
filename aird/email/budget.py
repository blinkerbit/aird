"""Hard daily limits for every message that leaves through Brevo.

200 messages per Asia/Kolkata day, and 10 per recipient. Invite approval
reserves two slots (the invite and the later OTP). The relay consumes a
reserved slot instead of counting it again.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime
from zoneinfo import ZoneInfo

DAILY_GLOBAL = 200
DAILY_RECIPIENT = 10
GLOBAL_KEY = "*"
LIMIT_MESSAGE = "Daily email limit reached. Contact an admin."
_ZONE = ZoneInfo("Asia/Kolkata")


class BudgetError(RuntimeError):
    """The cap database could not be updated."""


def budget_day(now: datetime | None = None) -> str:
    current = now or datetime.now(_ZONE)
    if current.tzinfo is None:
        current = current.replace(tzinfo=_ZONE)
    return current.astimezone(_ZONE).date().isoformat()


def _raw(conn: sqlite3.Connection) -> sqlite3.Connection:
    inner = getattr(conn, "_conn", None)
    if isinstance(inner, sqlite3.Connection):
        return inner
    return conn


def _file_path(conn: sqlite3.Connection) -> str:
    try:
        row = _raw(conn).execute("PRAGMA database_list").fetchone()
    except sqlite3.Error:
        return ""
    if not row or len(row) < 3:
        return ""
    return str(row[2] or "")


def _open(conn: sqlite3.Connection) -> tuple[sqlite3.Connection, bool]:
    path = _file_path(conn)
    if path:
        other = sqlite3.connect(path, timeout=5, isolation_level=None)
        other.execute("PRAGMA busy_timeout=5000")
        return other, True
    return _raw(conn), False


def _begin(budget: sqlite3.Connection) -> None:
    if budget.in_transaction:
        budget.commit()
    budget.execute("BEGIN IMMEDIATE")


def _finish(budget: sqlite3.Connection, close: bool, *, ok: bool) -> None:
    try:
        budget.execute("COMMIT" if ok else "ROLLBACK")
    except sqlite3.Error:
        if ok:
            raise
    if close:
        budget.close()


def _used(budget: sqlite3.Connection, day: str, recipient: str) -> int:
    row = budget.execute(
        "SELECT used FROM email_budget WHERE day = ? AND recipient = ?",
        (day, recipient),
    ).fetchone()
    return int(row[0]) if row else 0


def _prepaid(budget: sqlite3.Connection, day: str, recipient: str) -> int:
    row = budget.execute(
        "SELECT prepaid FROM email_budget WHERE day = ? AND recipient = ?",
        (day, recipient),
    ).fetchone()
    return int(row[0]) if row else 0


def _add(budget: sqlite3.Connection, day: str, recipient: str, used: int, prepaid: int) -> None:
    budget.execute(
        "INSERT INTO email_budget (day, recipient, used, prepaid) VALUES (?, ?, 0, 0) "
        "ON CONFLICT(day, recipient) DO NOTHING",
        (day, recipient),
    )
    budget.execute(
        "UPDATE email_budget SET used = used + ?, prepaid = prepaid + ? "
        "WHERE day = ? AND recipient = ?",
        (used, prepaid, day, recipient),
    )


def _fits(budget: sqlite3.Connection, day: str, recipient: str, count: int) -> bool:
    return (
        _used(budget, day, GLOBAL_KEY) + count <= DAILY_GLOBAL
        and _used(budget, day, recipient) + count <= DAILY_RECIPIENT
    )


def charge(conn: sqlite3.Connection, recipient: str, count: int = 1, *, day: str | None = None) -> bool:
    """Count messages that are sent now. False when the cap would be exceeded."""
    return _reserve(conn, recipient, count, prepaid=0, day=day)


def reserve(conn: sqlite3.Connection, recipient: str, count: int, *, day: str | None = None) -> bool:
    """Count messages now and remember that many for a later delivery."""
    return _reserve(conn, recipient, count, prepaid=count, day=day)


def _reserve(
    conn: sqlite3.Connection,
    recipient: str,
    count: int,
    *,
    prepaid: int,
    day: str | None,
) -> bool:
    address = (recipient or "").strip().lower()
    if count < 1 or not address or address == GLOBAL_KEY:
        return False
    stamp = day or budget_day()
    budget, close = _open(conn)
    try:
        _begin(budget)
        if not _fits(budget, stamp, address, count):
            _finish(budget, close, ok=False)
            return False
        _add(budget, stamp, GLOBAL_KEY, count, 0)
        _add(budget, stamp, address, count, prepaid)
        _finish(budget, close, ok=True)
        return True
    except sqlite3.Error as exc:
        try:
            _finish(budget, close, ok=False)
        except sqlite3.Error:
            if close:
                budget.close()
        raise BudgetError("email cap could not be reserved") from exc


def release(conn: sqlite3.Connection, recipient: str, count: int = 1, *, day: str | None = None) -> None:
    """Give slots back after a send fails."""
    address = (recipient or "").strip().lower()
    if count < 1 or not address:
        return
    stamp = day or budget_day()
    budget, close = _open(conn)
    try:
        _begin(budget)
        for key, prepaid_cut in ((GLOBAL_KEY, 0), (address, count)):
            budget.execute(
                "UPDATE email_budget SET used = MAX(used - ?, 0), "
                "prepaid = MAX(prepaid - ?, 0) "
                "WHERE day = ? AND recipient = ?",
                (count, prepaid_cut, stamp, key),
            )
        _finish(budget, close, ok=True)
    except sqlite3.Error as exc:
        try:
            _finish(budget, close, ok=False)
        except sqlite3.Error:
            if close:
                budget.close()
        raise BudgetError("email cap could not be released") from exc


def consume_delivery(conn: sqlite3.Connection, recipient: str, *, day: str | None = None) -> str:
    """Accept one live delivery.

    Returns ``prepaid`` when a reservation covered it, ``charged`` when a new
    slot was taken, or ``refused`` when the cap is full.
    """
    address = (recipient or "").strip().lower()
    if not address or address == GLOBAL_KEY:
        return "refused"
    stamp = day or budget_day()
    budget, close = _open(conn)
    try:
        _begin(budget)
        if _prepaid(budget, stamp, address) > 0:
            budget.execute(
                "UPDATE email_budget SET prepaid = prepaid - 1 "
                "WHERE day = ? AND recipient = ?",
                (stamp, address),
            )
            _finish(budget, close, ok=True)
            return "prepaid"
        if not _fits(budget, stamp, address, 1):
            _finish(budget, close, ok=False)
            return "refused"
        _add(budget, stamp, GLOBAL_KEY, 1, 0)
        _add(budget, stamp, address, 1, 0)
        _finish(budget, close, ok=True)
        return "charged"
    except sqlite3.Error as exc:
        try:
            _finish(budget, close, ok=False)
        except sqlite3.Error:
            if close:
                budget.close()
        raise BudgetError("email cap could not be checked") from exc


def release_delivery(conn: sqlite3.Connection, recipient: str, kind: str, *, day: str | None = None) -> None:
    """Undo one accepted delivery after the upstream send fails."""
    if kind == "prepaid":
        address = (recipient or "").strip().lower()
        stamp = day or budget_day()
        budget, close = _open(conn)
        try:
            _begin(budget)
            budget.execute(
                "UPDATE email_budget SET used = MAX(used - 1, 0) "
                "WHERE day = ? AND recipient = ?",
                (stamp, GLOBAL_KEY),
            )
            budget.execute(
                "UPDATE email_budget SET used = MAX(used - 1, 0) "
                "WHERE day = ? AND recipient = ?",
                (stamp, address),
            )
            _finish(budget, close, ok=True)
        except sqlite3.Error as exc:
            try:
                _finish(budget, close, ok=False)
            except sqlite3.Error:
                if close:
                    budget.close()
            raise BudgetError("email cap could not be released") from exc
        return
    if kind == "charged":
        release(conn, recipient, 1, day=day)
