"""A person's keys: setup, unlock methods, rotation, reset, and what others may read.

All writes are single transactions with their key-log entries (docs/e2ee-format.md §4).
The server only ever holds sealed or public material: the sealed keyring,
public bundles, unlock public keys with AMK wraps, and device records with
certs and wraps.
"""

from __future__ import annotations

import hashlib
from typing import Any

from aird.next.keys import adminrecovery, devices, keylog, spaces, store, verify
from aird.next.keys.errors import fail, malformed
from aird.next.keys.live import Outbox
from aird.next.keys.schema import config, dumps, loads, now_ms, ready, write

MAX_PEOPLE = 100


# --------------------------------------------------------------------------- reading


def migrations(rows: Any, username: str) -> dict[str, str]:
    return {
        str(r["section"]): str(r["state"])
        for r in rows.execute("SELECT section, state FROM e2e_migrations WHERE username = ? ORDER BY section", (username,))
    }


def admin_recovery(rows: Any, username: str) -> tuple[bool, dict[str, Any] | None]:
    """``(managed, adminRecovery)`` for ``GET /api/keys/me`` (docs/e2ee-admin-recovery.md §3).

    *managed* needs the deploy setting and the rules; ``adminRecovery`` is sent
    only to a managed account while a current key exists: ``{key: {record, sig}, has}``.
    """
    if not adminrecovery.enabled() or not adminrecovery.managed(rows, username):
        return False, None
    key = adminrecovery.current_key(rows)
    if key is None:
        return True, None
    has = rows.execute(
        "SELECT 1 FROM e2e_unlocks WHERE username = ? AND kind = 'admin' AND id = ?", (username, key["id"])
    ).fetchone() is not None
    return True, {"key": {"record": key["record"], "sig": key["sig"]}, "has": has}


def me(conn: Any, username: str, this_device: str | None) -> dict[str, Any]:
    """``GET /api/keys/me``. A pending device gets the sealed keyring and unlocks too (that is how it unlocks).

    ``unlocks`` includes the admin lock (rotation needs it; the screens hide it).
    """
    rows = ready(conn)
    settings = config(rows)
    account = store.account(rows, username)
    is_managed, recovery = admin_recovery(rows, username)
    out: dict[str, Any] = {
        "state": "on" if account is not None else "off",
        "require": bool(settings["require"]),
        "rotateNeeded": bool(account["rotate_needed"]) if account is not None else False,
        "migrations": migrations(rows, username),
        "managed": is_managed,
    }
    if recovery is not None:
        out["adminRecovery"] = recovery
    if account is None:
        out.update({"bundles": [], "unlocks": [], "devices": []})
        return out
    out["gen"] = int(account["gen"])
    out["keyring"] = loads(account["keyring_json"])
    out["bundles"] = store.bundles(rows, username)
    out["unlocks"] = store.unlocks(rows, username)
    out["devices"] = devices.listing(rows, username, this_device, full=True)
    if this_device:
        found = store.device(rows, username, this_device)
        if found is not None:
            mine: dict[str, Any] = {"id": this_device, "state": str(found["state"])}
            if found["state"] == "active" and found["wrap_json"]:
                mine["wrap"] = loads(found["wrap_json"])
            out["thisDevice"] = mine
    return out


def people(conn: Any, usernames: list[str], after: dict[str, int] | None = None) -> list[dict[str, Any]]:
    """``GET /api/keys/people``: public keys, devices and the key log of each person.

    Devices are the active ones as ``{record, cert}`` and the removed ones that had been
    approved as ``{record, cert, state:'removed', removedAt}`` (so readers can still check
    what they signed before, and flag what came after). ``log`` is the oldest 2000 entries
    after ``after[user]`` (default: from the start), with ``logNext`` for
    ``GET /api/keys/log/<user>?after=`` (None when that was the newest).
    """
    rows = ready(conn)
    out: list[dict[str, Any]] = []
    for name in usernames:
        account = store.account(rows, name)
        if account is None:
            out.append({"user": name, "state": "off"})
            continue
        log, log_next = keylog.page(rows, name, after=(after or {}).get(name, 0))
        out.append(
            {
                "user": name,
                "state": "on",
                "gen": int(account["gen"]),
                "bundles": store.bundles(rows, name),
                "devices": [
                    {"record": loads(r["record_json"]), "cert": loads(r["cert_json"])}
                    for r in store.devices(rows, name, ("active",))
                ] + [
                    {"record": loads(r["record_json"]), "cert": loads(r["cert_json"]), "state": "removed",
                     "removedAt": int(r["removed_at"]) if r["removed_at"] is not None else None}
                    for r in store.devices(rows, name, ("removed",)) if r["cert_json"]
                ],
                "log": log,
                "logNext": log_next,
            }
        )
    return out


def etag(value: Any) -> str:
    from aird.next.keys import wire

    return 'W/"' + hashlib.sha256(wire.canon_bytes(value)).hexdigest()[:32] + '"'


# --------------------------------------------------------------------------- checking a whole set of keys


def _unlocks(items: Any, username: str, bundle: dict[str, Any]) -> list[dict[str, Any]]:
    """Setup's and reset's unlocks, each signed by the new generation-1 *bundle*."""
    if not isinstance(items, list) or not 1 <= len(items) <= 50:
        raise malformed("unlocks")
    checked = [verify.unlock(item, f"unlocks.{i}") for i, item in enumerate(items)]
    for i, item in enumerate(checked):
        verify.check_unlock_sig(item, username, bundle, f"unlocks.{i}")
    seen: set[tuple[str, str]] = set()
    for item in checked:
        key = (item["kind"], item["id"])
        if key in seen:
            raise malformed("unlocks")
        seen.add(key)
    if sum(1 for item in checked if item["kind"] == "recovery") != 1:
        raise malformed("unlocks.recovery")
    if sum(1 for item in checked if item["kind"] == "admin") > 1:
        raise malformed("unlocks.admin")
    return checked


def _check_admin_unlocks(rows: Any, username: str, unlocks: list[dict[str, Any]], *, required: bool) -> None:
    """The admin lock in setup's (*required*) or reset's unlocks (docs/e2ee-admin-recovery.md §4.3).

    Deploy setting off: no admin lock is taken (409 ``admin_recovery_off``).
    On: a managed account with a current key must bring the lock for that key
    when *required* (422 ``admin_unlock_missing``, also for a lock of another
    key); an unmarked account, or one without a current key, may not bring one
    (422 ``malformed``).
    """
    admin = [item for item in unlocks if item["kind"] == "admin"]
    if not adminrecovery.enabled():
        if admin:
            raise fail(409, "admin_recovery_off")
        return
    key = adminrecovery.current_key(rows) if adminrecovery.managed(rows, username) else None
    if key is None:
        if admin:
            raise malformed("unlocks.admin")
        return
    ok = [item for item in admin if item["id"] == key["id"] and item["pub"] == key["record"].get("pub")]
    if not ok and (admin or required):
        raise fail(422, "admin_unlock_missing")


def _device(value: Any, username: str, account_bundle: dict[str, Any], header_device: str | None) -> dict[str, Any]:
    device = verify.obj(value, "device")
    record = verify.device_record(device.get("record"), username, "device.record")
    if header_device and header_device != record["id"]:
        raise malformed("device.record.id")
    cert = verify.cert(device.get("cert"), record, account_bundle, "device.cert")
    wrap = verify.wrap(device.get("wrap"), "device.wrap", for_key=record["enc"])
    return {"record": record, "cert": cert, "wrap": wrap}


def _keyring(value: Any) -> dict[str, Any]:
    return verify.sealed_box(value, "keyring", max_bytes=verify.MAX_KEYRING_BYTES)


def _start(
    rows: Any, username: str, bundle: dict[str, Any], keyring: dict[str, Any], unlocks: list[dict[str, Any]],
    device: dict[str, Any], session_id: str | None, *, approved_by: str, first_kind: str, now: int,
) -> None:
    """Write a fresh generation 1: account, bundle, unlocks, this device, and their log entries."""
    rows.execute(
        "INSERT INTO e2e_accounts (username, state, gen, keyring_json, rotate_needed, created_at, updated_at) "
        "VALUES (?, 'on', 1, ?, 0, ?, ?) ON CONFLICT(username) DO UPDATE SET state = 'on', gen = 1, "
        "keyring_json = excluded.keyring_json, rotate_needed = 0, updated_at = excluded.updated_at",
        (username, dumps(keyring), now, now),
    )
    rows.execute("INSERT INTO e2e_bundles (username, gen, bundle_json, created_at) VALUES (?, 1, ?, ?)", (username, dumps(bundle), now))
    keylog.append(rows, username, first_kind, "1", bundle["bundle"], at=now)
    for item in unlocks:
        rows.execute(
            "INSERT INTO e2e_unlocks (username, kind, id, unlock_json, created_at) VALUES (?, ?, ?, ?, ?)",
            (username, item["kind"], item["id"], dumps(item), now),
        )
        keylog.append(rows, username, "unlock-set", f"{item['kind']}/{item['id']}", verify.unlock_public(item), at=now)
    record = device["record"]
    rows.execute(
        "INSERT INTO e2e_devices (username, device_id, state, record_json, cert_json, wrap_json, name, platform, approved_by, "
        "created_at, approved_at, last_seen) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(username, device_id) DO UPDATE SET state = 'active', record_json = excluded.record_json, "
        "cert_json = excluded.cert_json, wrap_json = excluded.wrap_json, name = excluded.name, platform = excluded.platform, "
        "approved_by = excluded.approved_by, approved_at = excluded.approved_at, removed_at = NULL",
        (username, record["id"], dumps(record), dumps(device["cert"]), dumps(device["wrap"]), record["name"],
         record["platform"], approved_by, now, now, now),
    )
    devices.link(rows, username, record["id"], session_id)
    keylog.append(rows, username, "device-add", record["id"], record, at=now)


# --------------------------------------------------------------------------- setup and reset


def setup(conn: Any, username: str, body: dict[str, Any], *, session_id: str | None, header_device: str | None) -> dict[str, Any]:
    """``POST /api/keys/setup`` ``{bundle, keyring, unlocks, device}``: 409 ``exists`` if already on."""
    bundle = verify.bundle(body.get("bundle"), username, gen=1)
    if "prev" in bundle:
        raise malformed("bundle.prev")
    keyring = _keyring(body.get("keyring"))
    unlocks = _unlocks(body.get("unlocks"), username, bundle)
    device = _device(body.get("device"), username, bundle, header_device)
    outbox = Outbox()
    with write(conn) as rows:
        if store.account(rows, username) is not None:
            raise fail(409, "exists")
        _check_admin_unlocks(rows, username, unlocks, required=True)
        existing = store.device(rows, username, device["record"]["id"])
        if existing is not None and existing["state"] == "removed":
            raise fail(409, "removed")
        # Leftovers of an account that was switched off by hand (not a state this build makes).
        for table in ("e2e_bundles", "e2e_unlocks"):
            rows.execute(f"DELETE FROM {table} WHERE username = ?", (username,))  # noqa: S608 - fixed names
        _start(rows, username, bundle, keyring, unlocks, device, session_id, approved_by="self:setup",
               first_kind="account", now=now_ms())
        outbox.add([username], "device")
    outbox.send()
    spaces.refresh_person(conn, username)
    return {"state": "on", "gen": 1, "device": device["record"]["id"]}


FRESH_SIGN_IN_MS = 10 * 60 * 1000


def require_fresh_sign_in(conn: Any, username: str, session_id: str | None, *, now: int | None = None) -> None:
    """403 ``fresh_sign_in`` unless this request's session was created in the last :data:`FRESH_SIGN_IN_MS`."""
    from datetime import datetime, timezone

    from aird.db.sessions import get_session

    session = get_session(conn, session_id) if session_id else None
    created = None
    if session is not None and session.get("username") == username:
        text = str(session.get("created_at") or "").strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            parsed = None
        if parsed is not None:
            created = int((parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).timestamp() * 1000)
    current = now_ms() if now is None else now
    if created is None or not -60_000 <= current - created <= FRESH_SIGN_IN_MS:
        raise fail(403, "fresh_sign_in")


def reset(conn: Any, username: str, body: dict[str, Any], *, session_id: str | None, header_device: str | None) -> dict[str, Any]:
    """``POST /api/keys/reset`` ``{confirm:'RESET', bundle, keyring, unlocks, device}``: a new generation 1.

    Every old device is removed (and its sessions revoked, except this
    request's), the person's wraps are deleted, and the spaces they were in
    get a grant for them and ``rotate_needed``. Old encrypted data stays unreadable.
    """
    if body.get("confirm") != "RESET":
        raise malformed("confirm")
    bundle = verify.bundle(body.get("bundle"), username, gen=1)
    if "prev" in bundle:
        raise malformed("bundle.prev")
    keyring = _keyring(body.get("keyring"))
    unlocks = _unlocks(body.get("unlocks"), username, bundle)
    device = _device(body.get("device"), username, bundle, header_device)
    new_id = device["record"]["id"]
    outbox = Outbox()
    with write(conn) as rows:
        if store.account(rows, username) is None:
            raise fail(409, "not_on")
        if adminrecovery.enabled() and adminrecovery.admin_lock(rows, username) is not None:
            # Start over would destroy what the admin could recover (docs/e2ee-admin-recovery.md §4.3).
            raise fail(409, "managed")
        _check_admin_unlocks(rows, username, unlocks, required=False)
        now = now_ms()
        old = [str(r["device_id"]) for r in store.devices(rows, username) if str(r["device_id"]) != new_id]
        for device_id in old:
            rows.execute(
                "UPDATE e2e_devices SET state = 'removed', removed_at = ?, wrap_json = NULL WHERE username = ? AND device_id = ?",
                (now, username, device_id),
            )
        held = [str(r["space"]) for r in rows.execute("SELECT space FROM e2e_wraps WHERE member = ?", (username,))]
        rows.execute("DELETE FROM e2e_wraps WHERE member = ?", (username,))
        for table in ("e2e_bundles", "e2e_unlocks"):
            rows.execute(f"DELETE FROM {table} WHERE username = ?", (username,))  # noqa: S608 - fixed names
        rows.execute("DELETE FROM e2e_device_sessions WHERE username = ? AND device_id = ?", (username, new_id))
        _start(rows, username, bundle, keyring, unlocks, device, session_id, approved_by="self:reset",
               first_kind="reset", now=now)
        spaces.mark_rotate(rows, username, outbox)
        for space in held:
            rows.execute("INSERT OR IGNORE INTO e2e_grants (space, member, created_at) VALUES (?, ?, ?)", (space, username, now))
        outbox.add([username], "device")
    for device_id in old:
        _revoke_except(conn, username, device_id, session_id)
    outbox.send()
    spaces.refresh_person(conn, username)
    return {"state": "on", "gen": 1, "device": new_id}


def _revoke_except(conn: Any, username: str, device_id: str, keep_session: str | None) -> None:
    rows = ready(conn)
    if keep_session:
        with write(rows) as tx:
            tx.execute(
                "DELETE FROM e2e_device_sessions WHERE username = ? AND device_id = ? AND session_hash = ?",
                (username, device_id, devices.session_hash(keep_session)),
            )
    devices.revoke_sessions(conn, username, device_id)


# --------------------------------------------------------------------------- unlock methods


def set_unlock(conn: Any, username: str, value: Any) -> dict[str, Any]:
    """``POST /api/keys/unlocks`` ``{unlock}``: add or replace one method (log ``unlock-set``).

    Kind ``admin`` (docs/e2ee-admin-recovery.md §4.3): 409 ``admin_recovery_off``
    without the deploy setting; only for a managed account and the current key
    (409 ``admin_key_stale``). Any other admin lock goes (``unlock-remove``) and
    the account gets ``rotate_needed``: the swap after a new key.
    """
    item = verify.unlock(value)
    if item["kind"] == "admin" and not adminrecovery.enabled():
        raise fail(409, "admin_recovery_off")
    outbox = Outbox()
    with write(conn) as rows:
        account = store.account(rows, username)
        if account is None:
            raise fail(409, "not_on")
        signer = store.bundle(rows, username, int(account["gen"]))
        if signer is None:
            raise fail(409, "not_on")
        if item["kind"] == "admin":
            key = adminrecovery.current_key(rows) if adminrecovery.managed(rows, username) else None
            if key is None or item["id"] != key["id"] or item["pub"] != key["record"].get("pub"):
                raise fail(409, "admin_key_stale")
        verify.check_unlock_sig(item, username, signer)
        now = now_ms()
        if item["kind"] == "admin":
            adminrecovery.drop_locks(rows, username, keep=item["id"], now=now, outbox=outbox)
        rows.execute(
            "INSERT INTO e2e_unlocks (username, kind, id, unlock_json, created_at) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(username, kind, id) DO UPDATE SET unlock_json = excluded.unlock_json, created_at = excluded.created_at",
            (username, item["kind"], item["id"], dumps(item), now),
        )
        entry = keylog.append(rows, username, "unlock-set", f"{item['kind']}/{item['id']}", verify.unlock_public(item), at=now)
    outbox.send()
    return {"kind": item["kind"], "id": item["id"], "log": entry["hash"]}


def remove_unlock(conn: Any, username: str, kind: str, unlock_id: str) -> None:
    """``DELETE /api/keys/unlocks/<kind>/<id>``: never the recovery kit, never the last other method.

    Neither the kit nor the admin lock counts as an "other method". The admin
    lock stays while the account is managed (409 ``admin_required``, deploy
    setting on); otherwise it may go.
    """
    with write(conn) as rows:
        if store.account(rows, username) is None:
            raise fail(409, "not_on")
        row = rows.execute(
            "SELECT unlock_json FROM e2e_unlocks WHERE username = ? AND kind = ? AND id = ?", (username, kind, unlock_id)
        ).fetchone()
        if row is None:
            raise fail(404, "not_found")
        if kind == "recovery":
            raise fail(409, "recovery_required")
        if kind == "admin":
            if adminrecovery.enabled() and adminrecovery.managed(rows, username):
                raise fail(409, "admin_required")
        else:
            others = rows.execute(
                "SELECT COUNT(*) FROM e2e_unlocks WHERE username = ? AND kind NOT IN ('recovery', 'admin')", (username,)
            ).fetchone()[0]
            if int(others) <= 1:
                raise fail(409, "last_unlock")
        rows.execute("DELETE FROM e2e_unlocks WHERE username = ? AND kind = ? AND id = ?", (username, kind, unlock_id))
        keylog.append(rows, username, "unlock-remove", f"{kind}/{unlock_id}", verify.unlock_public(loads(row["unlock_json"])))


# --------------------------------------------------------------------------- rotation


def _check_rotated_unlock(item: dict[str, Any], stored: dict[str, Any], username: str, bundle: dict[str, Any], where: str) -> None:
    """An unlock in a rotation: signed by the new generation, or carried over unchanged (same signed
    fields and the same ``sig`` the server already checked when it was stored); only its wrap is new."""
    carried = (
        isinstance(stored.get("sig"), dict)
        and stored.get("sig") == item.get("sig")
        and {k: stored.get(k) for k in ("kind", "id", "params", "pub")} == {k: item.get(k) for k in ("kind", "id", "params", "pub")}
    )
    if not carried:
        verify.check_unlock_sig(item, username, bundle, where)


def rotate(conn: Any, username: str, body: dict[str, Any]) -> dict[str, Any]:
    """``POST /api/keys/rotate`` (format §3.1): generation g+1, all in one transaction.

    Every unlock method and every active device must be included (422
    ``incomplete`` with ``missing: {unlocks, devices}``). Clears the account's
    ``rotate_needed`` and marks every end-to-end space the person is in.
    """
    raw_unlocks = body.get("unlocks")
    raw_devices = body.get("devices")
    if not isinstance(raw_unlocks, list) or len(raw_unlocks) > 50:
        raise malformed("unlocks")
    if not isinstance(raw_devices, list) or len(raw_devices) > 500:
        raise malformed("devices")
    keyring = _keyring(body.get("keyring"))
    outbox = Outbox()
    with write(conn) as rows:
        account = store.account(rows, username)
        if account is None:
            raise fail(409, "not_on")
        gen = int(account["gen"]) + 1
        bundle = verify.bundle(body.get("bundle"), username, gen=gen)
        previous = store.bundle(rows, username, gen - 1)
        if previous is None:
            raise fail(409, "not_on")
        verify.check_prev(bundle, previous)
        unlocks: dict[tuple[str, str], dict[str, Any]] = {}
        for i, item in enumerate(raw_unlocks):
            entry = verify.obj(item, f"unlocks.{i}")
            checked = verify.unlock(entry.get("unlock"), f"unlocks.{i}.unlock")
            if entry.get("kind") != checked["kind"] or entry.get("id") != checked["id"]:
                raise malformed(f"unlocks.{i}")
            unlocks[(checked["kind"], checked["id"])] = checked
        given: dict[str, dict[str, Any]] = {}
        for i, item in enumerate(raw_devices):
            entry = verify.obj(item, f"devices.{i}")
            device_id = entry.get("id")
            if not isinstance(device_id, str) or not verify.DEVICE_ID_RE.match(device_id):
                raise malformed(f"devices.{i}.id")
            given[device_id] = entry
        stored_unlocks = {(str(r["kind"]), str(r["id"])): loads(r["unlock_json"]) or {} for r in rows.execute(
            "SELECT kind, id, unlock_json FROM e2e_unlocks WHERE username = ?", (username,))}
        have_unlocks = set(stored_unlocks)
        active = {str(r["device_id"]): r for r in store.devices(rows, username, ("active",))}
        missing_unlocks = sorted(f"{k}/{i}" for k, i in have_unlocks - set(unlocks))
        missing_devices = sorted(set(active) - set(given))
        extra = sorted(set(given) - set(active))
        if missing_unlocks or missing_devices:
            raise fail(422, "incomplete", missing={"unlocks": missing_unlocks, "devices": missing_devices})
        if extra or set(unlocks) - have_unlocks:
            raise malformed("devices" if extra else "unlocks")
        for (kind, uid), item in unlocks.items():
            _check_rotated_unlock(item, stored_unlocks[(kind, uid)], username, bundle, f"unlocks.{kind}/{uid}.unlock")
        checked_devices: dict[str, tuple[dict[str, str], dict[str, Any]]] = {}
        for device_id, entry in given.items():
            record = loads(active[device_id]["record_json"])
            cert = verify.cert(entry.get("cert"), record, bundle, f"devices.{device_id}.cert")
            wrap = verify.wrap(entry.get("wrap"), f"devices.{device_id}.wrap", for_key=record["enc"])
            checked_devices[device_id] = (cert, wrap)
        now = now_ms()
        rows.execute("INSERT INTO e2e_bundles (username, gen, bundle_json, created_at) VALUES (?, ?, ?, ?)",
                     (username, gen, dumps(bundle), now))
        rows.execute(
            "UPDATE e2e_accounts SET gen = ?, keyring_json = ?, rotate_needed = 0, updated_at = ? WHERE username = ?",
            (gen, dumps(keyring), now, username),
        )
        for (kind, uid), item in unlocks.items():
            rows.execute("UPDATE e2e_unlocks SET unlock_json = ? WHERE username = ? AND kind = ? AND id = ?",
                         (dumps(item), username, kind, uid))
        for device_id, (cert, wrap) in checked_devices.items():
            rows.execute("UPDATE e2e_devices SET cert_json = ?, wrap_json = ? WHERE username = ? AND device_id = ?",
                         (dumps(cert), dumps(wrap), username, device_id))
        keylog.append(rows, username, "rotate", str(gen), bundle["bundle"], at=now)
        marked = spaces.mark_rotate(rows, username, outbox)
        outbox.add([username], "device")
    outbox.send()
    return {"gen": gen, "spaces": len(marked)}
