"""The append-only key log (docs/e2ee-format.md §4), chained separately for each person.

An entry is ``{seq, user, kind, subject, body, prev, at}`` and its ``hash`` is
``b64u(SHA-256(canon(entry)))`` (:func:`aird.next.keys.wire.entry_hash`).

* ``seq`` is the table's row number: it grows across everyone, so one
  person's entries are increasing but not consecutive.
* ``prev`` is that person's previous entry hash, ``""`` for their first.
* ``body`` is ``b64u(SHA-256(canon(x)))`` of what the entry is about:

  ===================  ==========================  ===============================
  kind                 subject                     x
  ===================  ==========================  ===============================
  ``account``          ``"1"``                     the public bundle (inner ``bundle``)
  ``rotate``           the new generation          the new public bundle
  ``reset``            ``"1"``                     the new generation-1 bundle
  ``device-add``       the device id               the device record
  ``device-remove``    the device id               the device record
  ``unlock-set``       ``<kind>/<id>``             the unlock without its ``wrap``
  ``unlock-remove``    ``<kind>/<id>``             the unlock without its ``wrap``
  ``admin-key``        the admin key id            the admin recovery key record
                                                   (in the signing admin's chain;
                                                   docs/e2ee-admin-recovery.md §2.1)
  ===================  ==========================  ===============================

  Unlock entries leave the wrap out because every rotation re-wraps the AMK
  for each method without changing the method itself.

Nothing here deletes or rewrites entries; a reset starts a new generation 1 but
keeps the chain going (its ``reset`` entry is what contacts warn about).
"""

from __future__ import annotations

from typing import Any

from aird.next.keys import wire
from aird.next.keys.schema import Rows, now_ms

KINDS = ("account", "rotate", "reset", "device-add", "device-remove", "unlock-set", "unlock-remove", "admin-key")
#: At most this many entries per person in one answer (the newest).
MAX_ENTRIES = 2000


#: Values of the optional ``why`` field: ``left`` = a device removed itself on sign-out (no rotation needed).
WHYS = ("left",)


def append(rows: Rows, username: str, kind: str, subject: str, about: Any, *, at: int | None = None,
           why: str | None = None) -> dict[str, Any]:
    """Add one entry for *username* about *about* (hashed into ``body``). Call inside a write transaction."""
    if kind not in KINDS:
        raise ValueError(f"unknown key-log kind {kind!r}")
    if why is not None and why not in WHYS:
        raise ValueError(f"unknown key-log why {why!r}")
    last = rows.execute(
        "SELECT hash FROM e2e_log WHERE username = ? ORDER BY seq DESC LIMIT 1", (username,)
    ).fetchone()
    top = rows.execute("SELECT COALESCE(MAX(seq), 0) FROM e2e_log").fetchone()
    entry = {
        "seq": int(top[0]) + 1,
        "user": username,
        "kind": kind,
        "subject": str(subject),
        "body": wire.digest(about),
        "prev": str(last["hash"]) if last is not None else "",
        "at": int(at if at is not None else now_ms()),
    }
    if why is not None:
        entry["why"] = why
    entry_hash = wire.entry_hash(entry)
    rows.execute(
        "INSERT INTO e2e_log (seq, username, kind, subject, body, prev, hash, at, why) VALUES (?,?,?,?,?,?,?,?,?)",
        (entry["seq"], username, kind, entry["subject"], entry["body"], entry["prev"], entry_hash, entry["at"], why),
    )
    return {**entry, "hash": entry_hash}


def page(rows: Rows, username: str, *, after: int = 0, limit: int = MAX_ENTRIES) -> tuple[list[dict[str, Any]], int | None]:
    """Up to *limit* of *username*'s entries with ``seq > after``, oldest first, and the ``after`` for the
    next page (the last entry's ``seq``), or None when these are the newest."""
    found = rows.execute(
        "SELECT * FROM e2e_log WHERE username = ? AND seq > ? ORDER BY seq LIMIT ?", (username, int(after), int(limit) + 1)
    ).fetchall()
    items = _items(found[:limit])
    more = len(found) > limit
    return items, (items[-1]["seq"] if more and items else None)


def entries(rows: Rows, username: str, *, limit: int = MAX_ENTRIES) -> list[dict[str, Any]]:
    """*username*'s newest *limit* entries, oldest first, each with its ``hash`` (tests and tools)."""
    found = rows.execute(
        "SELECT * FROM e2e_log WHERE username = ? ORDER BY seq DESC LIMIT ?", (username, int(limit))
    ).fetchall()
    return _items(list(reversed(found)))


def _items(found: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in found:
        item: dict[str, Any] = {
            "seq": int(row["seq"]),
            "user": str(row["username"]),
            "kind": str(row["kind"]),
            "subject": str(row["subject"]),
            "body": str(row["body"]),
            "prev": str(row["prev"]),
            "at": int(row["at"]),
            "hash": str(row["hash"]),
        }
        if row["why"] is not None:
            item["why"] = str(row["why"])
        out.append(item)
    return out


def check_chain(items: list[dict[str, Any]]) -> bool:
    """Whether *items* (one person's, oldest first, complete) chain and hash correctly. Used by tests and admins."""
    previous = ""
    for item in items:
        if item["prev"] != previous or wire.entry_hash(item) != item["hash"]:
            return False
        previous = item["hash"]
    return True
