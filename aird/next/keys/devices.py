"""Devices: pending → active → removed, linked to the sessions that used them (docs/e2ee-api.md §1.2).

* Every ``/api/keys/*`` call that carries ``X-Aird-Device`` runs :func:`identify`:
  a removed device gets ``401 device_removed``; otherwise the session is linked
  to the device (``e2e_device_sessions``, by SHA-256 of the session id) and
  ``last_seen`` / ``last_ip`` are updated at most once a minute.
* :func:`remove` marks a device removed, deletes its AMK wrap, sets the
  account's ``rotate_needed`` (if it was active) and revokes every session
  linked to it with :func:`aird.db.sessions.revoke_session_by_id`.
* :func:`sweep_inactive` (job ``keys.inactive``) removes devices not seen for
  ``inactive_days`` (default 180) and pending devices not seen for 14 days.
"""

from __future__ import annotations

import hashlib
import logging
from typing import Any

from aird.next.keys import keylog, store, verify
from aird.next.keys.errors import fail
from aird.next.keys.live import Outbox
from aird.next.keys.schema import Rows, config, dumps, loads, now_ms, ready, write

logger = logging.getLogger(__name__)

SEEN_EVERY_MS = 60_000
PENDING_DAYS = 14
MAX_PENDING = 20
DAY_MS = 86_400_000


def session_hash(session_id: str) -> str:
    """What ``e2e_device_sessions`` keeps instead of the session id: its SHA-256, hex."""
    return hashlib.sha256(str(session_id).encode("utf-8")).hexdigest()


def identify(conn: Any, username: str, device_id: str, session_id: str | None, ip: str | None) -> Any:
    """The device row named by the request's ``X-Aird-Device`` (None if unknown); see the module docstring."""
    rows = ready(conn)
    found = store.device(rows, username, device_id)
    if found is None:
        return None
    if found["state"] == "removed":
        raise fail(401, "device_removed")
    now = now_ms()
    digest = session_hash(session_id) if session_id else ""
    need_link = bool(digest) and rows.execute(
        "SELECT 1 FROM e2e_device_sessions WHERE session_hash = ? AND device_id = ? AND username = ?",
        (digest, device_id, username),
    ).fetchone() is None
    stale = found["last_seen"] is None or now - int(found["last_seen"]) >= SEEN_EVERY_MS
    if not need_link and not stale:
        return found
    with write(rows) as tx:
        if need_link:
            tx.execute(
                "INSERT OR IGNORE INTO e2e_device_sessions (session_hash, device_id, username) VALUES (?, ?, ?)",
                (digest, device_id, username),
            )
        if stale:
            tx.execute(
                "UPDATE e2e_devices SET last_seen = ?, last_ip = ? WHERE username = ? AND device_id = ?",
                (now, (ip or "")[:64] or found["last_ip"], username, device_id),
            )
    return store.device(rows, username, device_id)


def link(rows: Rows, username: str, device_id: str, session_id: str | None) -> None:
    """Link the current session to *device_id* (inside a write)."""
    if session_id:
        rows.execute(
            "INSERT OR IGNORE INTO e2e_device_sessions (session_hash, device_id, username) VALUES (?, ?, ?)",
            (session_hash(session_id), device_id, username),
        )


def public(row: Any, this_device: str | None, *, full: bool = False) -> dict[str, Any]:
    """A device as ``GET /api/keys/devices`` (and, with *full*, ``GET /api/keys/me``) lists it."""
    out: dict[str, Any] = {
        "id": str(row["device_id"]),
        "state": str(row["state"]),
        "name": str(row["name"] or ""),
        "platform": str(row["platform"] or "web"),
        "created": int(row["created_at"]),
        "approvedAt": int(row["approved_at"]) if row["approved_at"] is not None else None,
        "approvedBy": str(row["approved_by"]) if row["approved_by"] else None,
        "lastSeen": int(row["last_seen"]) if row["last_seen"] is not None else None,
        "this": bool(this_device) and str(row["device_id"]) == this_device,
    }
    if full:
        out["record"] = loads(row["record_json"])
        out["cert"] = loads(row["cert_json"])
    return out


def listing(conn: Any, username: str, this_device: str | None, *, full: bool = False) -> list[dict[str, Any]]:
    """Pending and active devices, oldest first."""
    return [public(row, this_device, full=full) for row in store.devices(ready(conn), username)]


def create(conn: Any, username: str, record_in: Any, session_id: str | None, header_device: str | None) -> dict[str, Any]:
    """``POST /api/keys/devices``: a pending device for an account that is on."""
    record = verify.device_record(record_in, username)
    outbox = Outbox()
    with write(conn) as rows:
        if store.account(rows, username) is None:
            raise fail(409, "not_on")
        existing = store.device(rows, username, record["id"])
        if existing is not None:
            if existing["state"] == "removed":
                raise fail(409, "removed")
            if loads(existing["record_json"]) != record:
                raise fail(409, "exists")
        else:
            pending = rows.execute(
                "SELECT COUNT(*) FROM e2e_devices WHERE username = ? AND state = 'pending'", (username,)
            ).fetchone()[0]
            if int(pending) >= MAX_PENDING:
                raise fail(429, "rate_limited", "too_many_pending")
            now = now_ms()
            rows.execute(
                "INSERT INTO e2e_devices (username, device_id, state, record_json, name, platform, created_at, last_seen) "
                "VALUES (?, ?, 'pending', ?, ?, ?, ?, ?)",
                (username, record["id"], dumps(record), record["name"], record["platform"], now, now),
            )
            outbox.add([username], "device")
        if header_device in (None, "", record["id"]):
            link(rows, username, record["id"], session_id)
    outbox.send()
    return {"id": record["id"]}


def approve(
    conn: Any, username: str, device_id: str, caller_device: str | None, body: dict[str, Any], *,
    approved_by_override: str | None = None,
) -> dict[str, Any]:
    """``POST /api/keys/devices/<id>/approve``: ``{cert, wrap, via?}``.

    The caller is an active device of the same person, or the device itself
    (self-approve after unlocking with ``via`` = recovery, passphrase or
    passkey). Returns the approved device's row as a dict for the alerts.

    *approved_by_override* (admin recovery: ``"admin:<admin>"``) is recorded as
    ``approved_by`` instead, and the caller-device rule is skipped: the caller
    checked who may do this (docs/e2ee-admin-recovery.md §4.2). The cert must
    still verify against *username*'s current bundle and the wrap be for the
    device's ``enc``.
    """
    outbox = Outbox()
    with write(conn) as rows:
        account = store.account(rows, username)
        if account is None:
            raise fail(409, "not_on")
        target = store.device(rows, username, device_id)
        if target is None or target["state"] == "removed":
            raise fail(404, "not_found")
        if target["state"] != "pending":
            raise fail(409, "not_pending")
        if approved_by_override is not None:
            approved_by = approved_by_override
        elif caller_device == device_id:
            via = body.get("via")
            # Clients send "kit" for the recovery kit (docs/e2ee-android.md §3); it is the "recovery" unlock.
            via = "recovery" if via == "kit" else via
            approved_by = f"self:{via if via in verify.UNLOCK_KINDS and via != 'admin' else 'unlock'}"
        else:
            caller = store.device(rows, username, caller_device) if caller_device else None
            if caller is None or caller["state"] != "active":
                raise fail(403, "forbidden", "device_required")
            approved_by = str(caller_device)
        record = loads(target["record_json"])
        current = store.bundle(rows, username, int(account["gen"]))
        if current is None:
            raise fail(409, "not_on")
        cert = verify.cert(body.get("cert"), record, current)
        wrap = verify.wrap(body.get("wrap"), "wrap", for_key=record["enc"])
        now = now_ms()
        rows.execute(
            "UPDATE e2e_devices SET state = 'active', cert_json = ?, wrap_json = ?, approved_by = ?, approved_at = ? "
            "WHERE username = ? AND device_id = ?",
            (dumps(cert), dumps(wrap), approved_by, now, username, device_id),
        )
        keylog.append(rows, username, "device-add", device_id, record, at=now)
        outbox.add([username], "device")
    outbox.send()
    return {"id": device_id, "name": str(target["name"] or record.get("name") or ""), "platform": str(target["platform"])}


def rename(conn: Any, username: str, device_id: str, name: Any) -> None:
    """``PATCH /api/keys/devices/<id>`` ``{name}``: the name shown in the list (the signed record keeps its own)."""
    name = verify.text(name, "name", high=verify.NAME_MAX).strip()
    if not name:
        raise fail(422, "malformed", "name")
    outbox = Outbox()
    with write(conn) as rows:
        found = store.device(rows, username, device_id)
        if found is None or found["state"] == "removed":
            raise fail(404, "not_found")
        rows.execute("UPDATE e2e_devices SET name = ? WHERE username = ? AND device_id = ?", (name, username, device_id))
        outbox.add([username], "device")
    outbox.send()


def remove(conn: Any, username: str, device_id: str, *, leaving: bool = False) -> bool:
    """``DELETE /api/keys/devices/<id>``: removed, wrap deleted, sessions revoked; True if it was active.

    Removing an active device writes ``device-remove`` and sets the account's
    ``rotate_needed``. With *leaving* (``?leaving=1`` signed by that same
    device, on sign-out: the caller checks that) the entry gets ``why: "left"``
    and nothing is marked for rotation, since the device wiped its own keys. A
    device already removed is fine (its leftover sessions are revoked again).
    """
    outbox = Outbox()
    was_active = False
    with write(conn) as rows:
        found = store.device(rows, username, device_id)
        if found is None:
            raise fail(404, "not_found")
        if found["state"] != "removed":
            was_active = found["state"] == "active"
            now = now_ms()
            rows.execute(
                "UPDATE e2e_devices SET state = 'removed', removed_at = ?, wrap_json = NULL WHERE username = ? AND device_id = ?",
                (now, username, device_id),
            )
            if was_active:
                keylog.append(rows, username, "device-remove", device_id, loads(found["record_json"]), at=now,
                              why="left" if leaving else None)
                if not leaving:
                    rows.execute(
                        "UPDATE e2e_accounts SET rotate_needed = 1, updated_at = ? WHERE username = ?", (now, username)
                    )
                    outbox.add([username], "rotate")
            outbox.add([username], "device")
    revoke_sessions(conn, username, device_id)
    outbox.send()
    return was_active


def revoke_sessions(conn: Any, username: str, device_id: str) -> int:
    """Revoke every session linked to *device_id* (``aird.db.sessions.revoke_session_by_id``); returns how many."""
    from aird.db.sessions import revoke_session_by_id

    rows = ready(conn)
    linked = {
        str(r["session_hash"])
        for r in rows.execute(
            "SELECT session_hash FROM e2e_device_sessions WHERE username = ? AND device_id = ?", (username, device_id)
        )
    }
    if not linked:
        return 0
    revoked = 0
    try:
        sessions = [str(r["id"]) for r in rows.execute("SELECT id FROM user_sessions WHERE username = ?", (username,))]
    except Exception:  # noqa: BLE001 - a database without the sessions table (tests, tools)
        sessions = []
    for session_id in sessions:
        if session_hash(session_id) in linked and revoke_session_by_id(rows.conn, session_id):
            revoked += 1
    with write(rows) as tx:
        tx.execute("DELETE FROM e2e_device_sessions WHERE username = ? AND device_id = ?", (username, device_id))
    return revoked


def sweep_inactive(conn: Any, *, now: int | None = None) -> dict[str, int]:
    """Job ``keys.inactive``: remove devices nobody has seen for a while, and tidy session links."""
    rows = ready(conn)
    current = now if now is not None else now_ms()
    days = int(config(rows)["inactive_days"])
    removed = 0
    for row in rows.execute(
        "SELECT username, device_id, state, created_at, approved_at, last_seen FROM e2e_devices WHERE state IN ('pending', 'active')"
    ).fetchall():
        seen = max(int(v) for v in (row["last_seen"], row["approved_at"], row["created_at"]) if v is not None)
        limit_days = PENDING_DAYS if row["state"] == "pending" else days
        if current - seen <= limit_days * DAY_MS:
            continue
        try:
            remove(conn, str(row["username"]), str(row["device_id"]))
            removed += 1
        except Exception:
            logger.warning("keys: removing inactive device %s failed", row["device_id"], exc_info=True)
    # Sessions still linked to removed devices (a revoke that failed half-way), then links to sessions that are gone.
    leftovers = rows.execute(
        "SELECT DISTINCT l.username, l.device_id FROM e2e_device_sessions l JOIN e2e_devices d "
        "ON d.username = l.username AND d.device_id = l.device_id WHERE d.state = 'removed'"
    ).fetchall()
    for row in leftovers:
        revoke_sessions(conn, str(row["username"]), str(row["device_id"]))
    pruned = 0
    try:
        live = {session_hash(str(r["id"])) for r in rows.execute("SELECT id FROM user_sessions")}
    except Exception:  # noqa: BLE001
        live = None
    if live is not None:
        stale = [
            (str(r["session_hash"]), str(r["device_id"]))
            for r in rows.execute("SELECT session_hash, device_id FROM e2e_device_sessions")
            if str(r["session_hash"]) not in live
        ]
        if stale:
            with write(rows) as tx:
                tx.executemany("DELETE FROM e2e_device_sessions WHERE session_hash = ? AND device_id = ?", stale)
            pruned = len(stale)
    return {"removed": removed, "pruned": pruned}
