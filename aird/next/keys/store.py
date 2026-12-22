"""Small reads the other keys modules share: accounts, bundles, devices and who is on."""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from typing import Any

from aird.next.keys.schema import Rows, loads


def account(rows: Rows, username: str) -> sqlite3.Row | None:
    """*username*'s ``e2e_accounts`` row if encryption is on for them."""
    return rows.execute("SELECT * FROM e2e_accounts WHERE username = ? AND state = 'on'", (username,)).fetchone()


def on_users(rows: Rows, usernames: Iterable[str]) -> set[str]:
    """Which of *usernames* have turned encryption on."""
    wanted = sorted({str(u) for u in usernames if u})
    found: set[str] = set()
    for start in range(0, len(wanted), 500):
        chunk = wanted[start:start + 500]
        marks = ",".join("?" for _ in chunk)
        for row in rows.execute(
            f"SELECT username FROM e2e_accounts WHERE state = 'on' AND username IN ({marks})",  # noqa: S608 - placeholders only
            chunk,
        ):
            found.add(str(row["username"]))
    return found


def bundle(rows: Rows, username: str, gen: int) -> dict[str, Any] | None:
    """The stored bundle ``{bundle, self, prev?}`` of generation *gen*."""
    row = rows.execute("SELECT bundle_json FROM e2e_bundles WHERE username = ? AND gen = ?", (username, int(gen))).fetchone()
    return loads(row["bundle_json"]) if row is not None else None


def bundles(rows: Rows, username: str) -> list[dict[str, Any]]:
    """Every stored bundle of *username*, oldest generation first."""
    return [
        loads(row["bundle_json"])
        for row in rows.execute("SELECT bundle_json FROM e2e_bundles WHERE username = ? ORDER BY gen", (username,))
    ]


def newest_bundle(rows: Rows, username: str) -> dict[str, Any] | None:
    """The bundle of *username*'s current generation (only while encryption is on)."""
    found = account(rows, username)
    return bundle(rows, username, int(found["gen"])) if found is not None else None


def newest_bundles(rows: Rows, usernames: Iterable[str]) -> dict[str, tuple[int, dict[str, Any]]]:
    """``user -> (gen, stored bundle)`` for those of *usernames* who are on."""
    out: dict[str, tuple[int, dict[str, Any]]] = {}
    for name in sorted({str(u) for u in usernames if u}):
        found = account(rows, name)
        if found is None:
            continue
        stored = bundle(rows, name, int(found["gen"]))
        if stored is not None:
            out[name] = (int(found["gen"]), stored)
    return out


def device(rows: Rows, username: str, device_id: str) -> sqlite3.Row | None:
    return rows.execute(
        "SELECT * FROM e2e_devices WHERE username = ? AND device_id = ?", (username, device_id)
    ).fetchone()


def devices(rows: Rows, username: str, states: tuple[str, ...] = ("pending", "active")) -> list[sqlite3.Row]:
    marks = ",".join("?" for _ in states)
    return rows.execute(
        f"SELECT * FROM e2e_devices WHERE username = ? AND state IN ({marks}) ORDER BY created_at, device_id",  # noqa: S608
        (username, *states),
    ).fetchall()


def unlocks(rows: Rows, username: str) -> list[dict[str, Any]]:
    return [
        loads(row["unlock_json"])
        for row in rows.execute("SELECT unlock_json FROM e2e_unlocks WHERE username = ? ORDER BY kind, id", (username,))
    ]


def user_exists(rows: Rows, username: str) -> bool:
    """Whether *username* is an active Aird account."""
    try:
        row = rows.execute("SELECT active FROM users WHERE username = ?", (username,)).fetchone()
    except sqlite3.Error:
        return False
    return row is not None and bool(row["active"])
