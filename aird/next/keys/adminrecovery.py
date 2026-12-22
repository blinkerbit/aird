"""Admin recovery for managed accounts (docs/e2ee-admin-recovery.md; plan docs/e2ee-admin-recovery-plan.md).

There is one recovery key per server, made in an admin's browser from an
offline kit; the server keeps only its public record. The admin marks some
accounts as *managed*, and each managed account's own device adds an ``admin``
unlock (the admin lock) for the current key. With the kit, an admin can approve
a new device for a managed account. Unmarked accounts are untouched.

``enabled()``
    The operator's deploy setting ``AIRD_E2EE_ADMIN_RECOVERY`` (``1``, ``true``,
    ``yes`` or ``on``). Off: the routes answer 404, ``/me`` sends nothing, and no
    lock is added or refused, but stored locks are **kept** (only ``sweep --yes``
    removes them).
Rules (``e2e_config`` key ``managed``)
    ``{domains, people, patterns}`` (§5): :func:`parse_rules`, :func:`load_rules`,
    :func:`save_rules`, and :func:`managed` (rules cached for 5 seconds).
Keys (table ``e2e_admin_keys``)
    :func:`current_key`, :func:`key_history`, :func:`add_key`.
Locks
    :func:`admin_lock`, :func:`drop_locks` (``unlock-remove`` + ``rotate_needed``),
    :func:`unmark` (after a rules save) and :func:`sweep_all` (the command).

The command::

    python -m aird.next.keys.adminrecovery sweep [--yes] [--db PATH]

deletes every admin lock, writes ``unlock-remove`` entries and sets
``rotate_needed = 1`` on those accounts; without ``--yes`` it only prints what
it would do. The database is ``--db``, else ``aird.constants.DB_PATH``, else
the server's default (``<data dir>/aird.sqlite3``).
"""

from __future__ import annotations

import os
import re
import sqlite3
import sys
import threading
import time
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from aird.next.keys import keylog, store, verify
from aird.next.keys.errors import fail, malformed
from aird.next.keys.live import Outbox
from aird.next.keys.schema import Rows, _db_key, dumps, get_value, loads, now_ms, ready, set_value, write

ENV = "AIRD_E2EE_ADMIN_RECOVERY"
ON_VALUES = frozenset({"1", "true", "yes", "on"})
RULES_KEY = "managed"
CACHE_SECONDS = 5.0
MAX_DOMAINS = 200
MAX_PEOPLE = 5000
MAX_PATTERNS = 20
MAX_PATTERN_CHARS = 200
#: At most this many people in a preview or status listing (``total`` says how many there are).
MAX_LISTED = 500
KIND = "admin"

_HOST_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
HOSTNAME_RE = re.compile(rf"^(?=.{{1,253}}$){_HOST_LABEL}(?:\.{_HOST_LABEL})+$")


def enabled() -> bool:
    """Whether the operator turned admin recovery on (``AIRD_E2EE_ADMIN_RECOVERY``)."""
    return os.environ.get(ENV, "").strip().lower() in ON_VALUES


# --------------------------------------------------------------------------- rules


@dataclass(frozen=True)
class Rules:
    """Which accounts are managed (§5). Build with :func:`parse_rules` or :func:`load_rules`."""

    domains: tuple[str, ...] = ()
    people: tuple[str, ...] = ()
    patterns: tuple[str, ...] = ()
    compiled: tuple[re.Pattern[str], ...] = field(default=(), compare=False, repr=False)
    folded: frozenset[str] = field(default=frozenset(), init=False, compare=False, repr=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "folded", frozenset(name.casefold() for name in self.people))

    @property
    def empty(self) -> bool:
        return not (self.domains or self.people or self.patterns)

    @property
    def needs_addresses(self) -> bool:
        return bool(self.domains or self.compiled)

    def public(self) -> dict[str, list[str]]:
        return {"domains": list(self.domains), "people": list(self.people), "patterns": list(self.patterns)}

    def matches(self, username: str, addresses: Iterable[str] = ()) -> bool:
        """Whether *username* (with its email and mailbox *addresses*) is managed under these rules."""
        if not username:
            return False
        if username.casefold() in self.folded:
            return True
        found = [a.strip() for a in addresses if isinstance(a, str) and a.strip()]
        for address in found:
            domain = address.rpartition("@")[2].strip().rstrip(".").lower() if "@" in address else ""
            if domain and any(domain == d or domain.endswith("." + d) for d in self.domains):
                return True
        for pattern in self.compiled:
            if pattern.fullmatch(username) or any(pattern.fullmatch(a) for a in found):
                return True
        return False


EMPTY = Rules()


def _strings(body: dict[str, Any], name: str) -> list[str]:
    value = body.get(name, [])
    if value is None:
        value = []
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise malformed(name)
    return value


def _known_people(conn: Any) -> dict[str, str] | None:
    """``casefold(username) -> username`` for every account, or None without a users table."""
    try:
        found = ready(conn).execute("SELECT username FROM users").fetchall()
    except sqlite3.Error:
        return None
    out: dict[str, str] = {}
    for row in found:
        name = str(row["username"] or "")
        if name:
            out.setdefault(name.casefold(), name)
    return out


def parse_rules(conn: Any, value: Any) -> Rules:
    """Check and tidy rules an admin sent (§5); raises 422 ``malformed``, ``too_many`` or ``bad_pattern`` (``{index}``).

    Domains are lower-cased without a leading ``@`` and must be hostnames with a
    dot. People are matched to existing usernames ignoring case; names that
    match no account are dropped. Duplicates are dropped; order is kept.
    """
    if not isinstance(value, dict):
        raise malformed("rules")
    raw_domains = _strings(value, "domains")
    raw_people = _strings(value, "people")
    raw_patterns = _strings(value, "patterns")
    if len(raw_domains) > MAX_DOMAINS or len(raw_people) > MAX_PEOPLE or len(raw_patterns) > MAX_PATTERNS:
        raise fail(422, "too_many")
    domains: list[str] = []
    for i, item in enumerate(raw_domains):
        domain = item.strip().lower().lstrip("@").rstrip(".")
        if not HOSTNAME_RE.match(domain):
            raise malformed(f"domains.{i}")
        if domain not in domains:
            domains.append(domain)
    known = _known_people(conn)
    people: list[str] = []
    seen: set[str] = set()
    for item in raw_people:
        name = item.strip()
        if not name or len(name) > 128:
            continue
        canonical = name if known is None else known.get(name.casefold())
        if canonical is None or canonical.casefold() in seen:
            continue
        seen.add(canonical.casefold())
        people.append(canonical)
    patterns: list[str] = []
    compiled: list[re.Pattern[str]] = []
    for i, item in enumerate(raw_patterns):
        if not item or len(item) > MAX_PATTERN_CHARS:
            raise fail(422, "bad_pattern", str(i), index=i)
        try:
            pattern = re.compile(item, re.IGNORECASE)
        except (re.error, RecursionError, OverflowError, ValueError):
            raise fail(422, "bad_pattern", str(i), index=i) from None
        if item not in patterns:
            patterns.append(item)
            compiled.append(pattern)
    return Rules(tuple(domains), tuple(people), tuple(patterns), tuple(compiled))


def _stored(value: Any) -> Rules:
    """Rules as stored, leniently (a hand-edited value never breaks a request: bad parts are skipped)."""
    if not isinstance(value, dict):
        return EMPTY

    def items(name: str) -> list[str]:
        found = value.get(name)
        return [str(x) for x in found if isinstance(x, str) and x] if isinstance(found, list) else []

    domains = tuple(d for d in (item.strip().lower().lstrip("@") for item in items("domains")) if HOSTNAME_RE.match(d))
    patterns: list[str] = []
    compiled: list[re.Pattern[str]] = []
    for item in items("patterns")[:MAX_PATTERNS]:
        try:
            compiled.append(re.compile(item, re.IGNORECASE))
            patterns.append(item)
        except (re.error, RecursionError, OverflowError, ValueError):
            continue
    return Rules(domains[:MAX_DOMAINS], tuple(items("people")[:MAX_PEOPLE]), tuple(patterns), tuple(compiled))


def load_rules(conn: Any) -> Rules:
    """The saved rules (``e2e_config`` key ``managed``), uncached."""
    return _stored(get_value(conn, RULES_KEY))


_cache: dict[str, tuple[float, Rules]] = {}
_cache_lock = threading.Lock()


def forget_cache() -> None:
    """Drop the cached rules (after a save, and in tests)."""
    with _cache_lock:
        _cache.clear()


def rules(conn: Any) -> Rules:
    """The saved rules, cached for :data:`CACHE_SECONDS` per database."""
    raw = conn.conn if isinstance(conn, Rows) else conn
    key = _db_key(raw)
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit is not None and hit[0] > now:
            return hit[1]
    found = load_rules(conn)
    with _cache_lock:
        _cache[key] = (now + CACHE_SECONDS, found)
    return found


def save_rules(conn: Any, value: Rules) -> None:
    """Store *value* (from :func:`parse_rules`) and drop the cache."""
    set_value(conn, RULES_KEY, value.public())
    forget_cache()


def addresses(conn: Any, username: str) -> list[str]:
    """*username*'s email (``aird.db.invites.get_user_email``) and Aird mailbox address (``mailboxes.address``)."""
    raw = conn.conn if isinstance(conn, Rows) else conn
    out: list[str] = []
    try:
        from aird.db.invites import get_user_email

        email = get_user_email(raw, username)
        if email and "@" in email:
            out.append(email.strip())
    except Exception:  # noqa: BLE001 - no users table, or an odd connection
        pass
    try:
        row = ready(conn).execute("SELECT address FROM mailboxes WHERE username = ?", (username,)).fetchone()
        if row is not None and row["address"] and "@" in str(row["address"]):
            out.append(str(row["address"]).strip())
    except sqlite3.Error:
        pass
    return out


def managed(conn: Any, username: str) -> bool:
    """Whether *username* matches the saved rules (§5). Doesn't look at :func:`enabled`; callers do."""
    found = rules(conn)
    if found.empty or not username:
        return False
    return found.matches(username, addresses(conn, username) if found.needs_addresses else ())


@dataclass(frozen=True)
class Person:
    user: str
    email: str
    addresses: tuple[str, ...]


def directory(conn: Any) -> list[Person]:
    """Every active account with its email and mailbox address, sorted by username (for previews and counts)."""
    rows = ready(conn)
    try:
        found = rows.execute("SELECT username, email FROM users WHERE active = 1").fetchall()
        users = [(str(r["username"]), str(r["email"] or "")) for r in found if r["username"]]
    except sqlite3.Error:
        try:
            users = [(str(r["username"]), "") for r in rows.execute("SELECT username FROM users") if r["username"]]
        except sqlite3.Error:
            users = []
    boxes: dict[str, str] = {}
    try:
        for r in rows.execute("SELECT username, address FROM mailboxes"):
            if r["username"] and r["address"]:
                boxes[str(r["username"])] = str(r["address"])
    except sqlite3.Error:
        pass
    out = []
    for user, email in sorted(users, key=lambda item: (item[0].casefold(), item[0])):
        both = tuple(a.strip() for a in (email, boxes.get(user, "")) if a and "@" in a)
        out.append(Person(user, email.strip() if "@" in email else "", both))
    return out


def matching(conn: Any, value: Rules) -> list[Person]:
    """The active accounts *value* marks as managed, sorted by username."""
    if value.empty:
        return []
    return [p for p in directory(conn) if value.matches(p.user, p.addresses)]


# --------------------------------------------------------------------------- keys


def _key(row: Any) -> dict[str, Any]:
    record = loads(row["record_json"]) or {}
    return {
        "id": str(row["id"]),
        "record": record,
        "sig": loads(row["sig_json"]),
        "by": str(row["by"]),
        "created": int(record.get("created") or row["created_at"]),
        "createdAt": int(row["created_at"]),
        "retiredAt": int(row["retired_at"]) if row["retired_at"] is not None else None,
    }


def current_key(conn: Any) -> dict[str, Any] | None:
    """The current key ``{id, record, sig, by, created, createdAt, retiredAt: None}``, or None."""
    row = ready(conn).execute("SELECT * FROM e2e_admin_keys WHERE retired_at IS NULL LIMIT 1").fetchone()
    return _key(row) if row is not None else None


def key_history(conn: Any) -> list[dict[str, Any]]:
    """The retired keys, newest first."""
    return [
        _key(row)
        for row in ready(conn).execute(
            "SELECT * FROM e2e_admin_keys WHERE retired_at IS NOT NULL ORDER BY retired_at DESC, created_at DESC, id"
        )
    ]


def fingerprint(key_id: str) -> str:
    """The key id in groups of 4, for reading out."""
    return " ".join(key_id[i:i + 4] for i in range(0, len(key_id), 4))


def add_key(conn: Any, username: str, body: dict[str, Any]) -> dict[str, Any]:
    """``POST /api/keys/admin/key`` ``{record, sig}`` from *username* (an admin, checked by the caller).

    The record must be by *username* at their current generation and signed by
    those keys (``hsign(…, "admin-key", record)``). It becomes current; the old
    current key gets ``retired_at``. Key log: ``admin-key`` in *username*'s chain.
    Sending the current record again changes nothing; any other known id is 409 ``exists``.
    """
    record = verify.admin_key_record(body.get("record"))
    with write(conn) as rows:
        account = store.account(rows, username)
        if account is None:
            raise fail(409, "not_on")
        if record["by"] != username:
            raise malformed("record.by")
        if record["gen"] != int(account["gen"]):
            raise malformed("record.gen")
        signer = store.bundle(rows, username, int(account["gen"]))
        if signer is None:
            raise fail(409, "not_on")
        sig = verify.check_admin_key_sig(record, body.get("sig"), signer)
        existing = rows.execute("SELECT * FROM e2e_admin_keys WHERE id = ?", (record["id"],)).fetchone()
        if existing is not None:
            if existing["retired_at"] is None and loads(existing["record_json"]) == record:
                return {"id": record["id"], "new": False}
            raise fail(409, "exists")
        now = now_ms()
        rows.execute("UPDATE e2e_admin_keys SET retired_at = ? WHERE retired_at IS NULL", (now,))
        rows.execute(
            "INSERT INTO e2e_admin_keys (id, record_json, sig_json, by, created_at, retired_at) VALUES (?, ?, ?, ?, ?, NULL)",
            (record["id"], dumps(record), dumps(sig), username, now),
        )
        keylog.append(rows, username, "admin-key", record["id"], record, at=now)
    return {"id": record["id"], "new": True}


# --------------------------------------------------------------------------- locks


def admin_lock(conn: Any, username: str) -> dict[str, Any] | None:
    """*username*'s admin lock (the ``admin`` unlock), or None."""
    row = ready(conn).execute(
        "SELECT unlock_json FROM e2e_unlocks WHERE username = ? AND kind = ? ORDER BY created_at DESC, id LIMIT 1",
        (username, KIND),
    ).fetchone()
    return loads(row["unlock_json"]) if row is not None else None


def lock_ids(conn: Any) -> dict[str, set[str]]:
    """``username -> {admin lock ids}`` for every account with an admin lock."""
    out: dict[str, set[str]] = {}
    for row in ready(conn).execute("SELECT username, id FROM e2e_unlocks WHERE kind = ?", (KIND,)):
        out.setdefault(str(row["username"]), set()).add(str(row["id"]))
    return out


def lock_state(on: bool, ids: set[str], key_id: str | None) -> str:
    """``off`` (encryption off), ``protected`` (a lock for the current key) or ``waiting`` (for their device)."""
    if not on:
        return "off"
    return "protected" if key_id is not None and key_id in ids else "waiting"


def drop_locks(rows: Rows, username: str, *, keep: str | None = None, now: int | None = None,
               outbox: Outbox | None = None) -> int:
    """Inside a write: delete *username*'s admin locks (but *keep*), each with an ``unlock-remove`` entry,
    and set ``rotate_needed`` when any went, so their next device rotates. Returns how many went."""
    at = now if now is not None else now_ms()
    found = rows.execute(
        "SELECT id, unlock_json FROM e2e_unlocks WHERE username = ? AND kind = ? ORDER BY id", (username, KIND)
    ).fetchall()
    gone = 0
    for row in found:
        if keep is not None and str(row["id"]) == keep:
            continue
        rows.execute("DELETE FROM e2e_unlocks WHERE username = ? AND kind = ? AND id = ?", (username, KIND, row["id"]))
        item = loads(row["unlock_json"]) or {}
        keylog.append(rows, username, "unlock-remove", f"{KIND}/{row['id']}", verify.unlock_public(item), at=at)
        gone += 1
    if gone:
        rows.execute("UPDATE e2e_accounts SET rotate_needed = 1, updated_at = ? WHERE username = ?", (at, username))
        if outbox is not None:
            outbox.add([username], "rotate")
    return gone


def unmark(conn: Any, value: Rules) -> list[str]:
    """After a rules save: every account holding an admin lock that *value* doesn't mark loses it (§4.1)."""
    holders = sorted(lock_ids(conn))
    if not holders:
        return []
    outbox = Outbox()
    swept: list[str] = []
    with write(conn) as rows:
        now = now_ms()
        for username in holders:
            if value.matches(username, addresses(rows, username) if value.needs_addresses else ()):
                continue
            if drop_locks(rows, username, now=now, outbox=outbox):
                swept.append(username)
    outbox.send()
    return swept


def sweep_all(conn: Any, *, apply: bool) -> list[str]:
    """Every account with an admin lock; with *apply*, their locks are removed (``unlock-remove``, ``rotate_needed``)."""
    holders = sorted(lock_ids(conn))
    if not apply or not holders:
        return holders
    with write(conn) as rows:
        now = now_ms()
        for username in holders:
            drop_locks(rows, username, now=now)
    return holders


# --------------------------------------------------------------------------- what the admin screens and routes read


def people_status(conn: Any, people: list[Person], key: dict[str, Any] | None) -> list[dict[str, Any]]:
    """``[{user, email?, state:'off'|'on', lock:'protected'|'waiting'|'off'}]`` for *people* (in their order)."""
    rows = ready(conn)
    on = store.on_users(rows, [p.user for p in people])
    locks = lock_ids(rows)
    key_id = key["id"] if key is not None else None
    out: list[dict[str, Any]] = []
    for person in people:
        is_on = person.user in on
        entry: dict[str, Any] = {"user": person.user}
        email = person.email or (person.addresses[0] if person.addresses else "")
        if email:
            entry["email"] = email
        entry["state"] = "on" if is_on else "off"
        entry["lock"] = lock_state(is_on, locks.get(person.user, set()), key_id)
        out.append(entry)
    return out


def listing(conn: Any, value: Rules, *, query: str = "") -> dict[str, Any]:
    """``{total, people}`` of the accounts *value* marks (at most :data:`MAX_LISTED` listed), filtered by *query*."""
    found = matching(conn, value)
    wanted = query.strip().casefold()
    if wanted:
        found = [p for p in found if wanted in p.user.casefold() or any(wanted in a.casefold() for a in p.addresses)]
    return {"total": len(found), "people": people_status(conn, found[:MAX_LISTED], current_key(conn))}


def counts(conn: Any, value: Rules, key: dict[str, Any] | None) -> dict[str, int]:
    """``{managed, off, protected, waiting}`` under *value*."""
    states = [p["lock"] for p in people_status(conn, matching(conn, value), key)]
    return {
        "managed": len(states),
        "off": states.count("off"),
        "protected": states.count("protected"),
        "waiting": states.count("waiting"),
    }


def overview(conn: Any) -> dict[str, Any]:
    """``GET /api/admin/keys/recovery``: the current key, the retired ones, the rules and the counts. No keys or wraps."""
    rows = ready(conn)
    key = current_key(rows)
    saved = load_rules(rows)
    return {
        "key": {"id": key["id"], "by": key["by"], "created": key["created"], "fingerprint": fingerprint(key["id"])}
        if key is not None else None,
        "history": [
            {"id": item["id"], "by": item["by"], "created": item["created"], "retiredAt": item["retiredAt"]}
            for item in key_history(rows)
        ],
        "rules": saved.public(),
        "counts": counts(rows, saved, key),
    }


def require_lock(conn: Any, username: str) -> tuple[Any, dict[str, Any], dict[str, Any]]:
    """*username*'s ``(account row, current key, admin lock)``; 404 ``no_lock`` unless they are on, managed,
    and hold an admin lock for the current key. (The caller checks :func:`enabled`.)"""
    rows = ready(conn)
    account = store.account(rows, username)
    key = current_key(rows)
    if account is None or key is None or not managed(rows, username):
        raise fail(404, "no_lock")
    row = rows.execute(
        "SELECT unlock_json FROM e2e_unlocks WHERE username = ? AND kind = ? AND id = ?", (username, KIND, key["id"])
    ).fetchone()
    if row is None:
        raise fail(404, "no_lock")
    return account, key, loads(row["unlock_json"])


def recover_material(conn: Any, username: str) -> dict[str, Any]:
    """``GET /api/keys/admin/recover/<user>``: only sealed and public material.

    ``{user, gen, keyring, bundles, unlock, pending: [{record}]}``: the sealed
    keyring, the public bundles, the admin lock (wrap included) and the pending
    devices, newest first.
    """
    rows = ready(conn)
    account, _key, lock = require_lock(rows, username)
    pending = sorted(store.devices(rows, username, ("pending",)), key=lambda r: (int(r["created_at"]), str(r["device_id"])),
                     reverse=True)
    return {
        "user": username,
        "gen": int(account["gen"]),
        "keyring": loads(account["keyring_json"]),
        "bundles": store.bundles(rows, username),
        "unlock": lock,
        "pending": [{"record": loads(r["record_json"])} for r in pending],
    }


# --------------------------------------------------------------------------- the command


def _db_path(given: str | None) -> str:
    if given:
        return given
    import aird.constants as constants

    path = getattr(constants, "DB_PATH", None)
    if path:
        return str(path)
    from aird.database.db import get_data_dir

    return os.path.join(get_data_dir(), "aird.sqlite3")


USAGE = "usage: python -m aird.next.keys.adminrecovery sweep [--yes] [--db PATH]"


def main(argv: Sequence[str] | None = None, *, out: Any = None) -> int:
    """``sweep [--yes] [--db PATH]``: remove every admin lock (dry run without ``--yes``)."""
    args = list(sys.argv[1:] if argv is None else argv)
    write_out = out or sys.stdout
    if not args or args[0] != "sweep":
        print(USAGE, file=sys.stderr)
        return 2
    yes = False
    db: str | None = None
    rest = args[1:]
    while rest:
        item = rest.pop(0)
        if item == "--yes":
            yes = True
        elif item == "--db" and rest:
            db = rest.pop(0)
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
        holders = sweep_all(conn, apply=yes)
    finally:
        conn.close()
    if yes:
        print(f"removed the admin lock of {len(holders)} account(s); they will rotate on their next device", file=write_out)
    else:
        print(f"would remove the admin lock of {len(holders)} account(s) (dry run; add --yes to do it)", file=write_out)
    for username in holders:
        print(f"  {username}", file=write_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
