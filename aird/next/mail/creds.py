"""Each person's hidden "Aird" app password: the credential Aird acts with.

It lives in ``mailboxes.service_secret``, Fernet-encrypted (``aird.mail.store``,
``aird.mail.secretbox``), and never reaches a browser. When a person has a
mailbox but no service password yet (Authentik sign-ups only get one later),
:func:`get` creates it through the admin API, off the IO loop, one creator at a
time across workers.

A 401 from Stalwart flags the credential (:func:`reject`): nothing uses that
secret again, because repeated failures from Aird's address get it banned
(Stalwart banned 172.19.0.1 on 2026-12-07). A flag is tied to the secret's
fingerprint, so a new secret is a new credential. :func:`get` replaces a
rejected secret through the admin API at most once per :data:`RECOVER_EVERY_S`;
that call does not count against the person's sign-in failures.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import sqlite3
import time
from dataclasses import dataclass, field

from aird.next.mail import db as mail_db

logger = logging.getLogger(__name__)

RECOVER_EVERY_S = 6 * 3600
LOCK_STALE_S = 60.0
#: After a failed attempt to create a missing password, wait this long.
CREATE_RETRY_S = 60.0
_local_locks: dict[str, asyncio.Lock] = {}
_create_failed_at: dict[str, float] = {}


class CredentialError(Exception):
    """``code`` is ``no_mailbox``, ``credential_missing`` or ``credential_rejected``."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail or code


@dataclass(frozen=True)
class Credential:
    username: str
    login: str
    principal_id: str
    secret: str = field(repr=False)

    @property
    def fingerprint(self) -> str:
        return fingerprint(self.secret)

    def authorization(self) -> str:
        token = base64.b64encode(f"{self.login}:{self.secret}".encode()).decode("ascii")
        return f"Basic {token}"


def fingerprint(secret: str) -> str:
    return hashlib.sha256(("aird-mail-cred\0" + (secret or "")).encode()).hexdigest()[:20]


def _row(conn: sqlite3.Connection, username: str) -> dict | None:
    from aird.mail import store

    try:
        return store.mailbox_row(conn, username)
    except Exception:
        logger.warning("mailbox row of %s could not be read", username, exc_info=True)
        return None


def flag_of(conn: sqlite3.Connection, username: str) -> dict | None:
    mail_db.ready(conn)
    row = conn.execute(
        "SELECT secret_fp, reason, source, flagged_at, recovered_at FROM mail_cred_flags WHERE username = ?",
        (username,),
    ).fetchone()
    if not row:
        return None
    return {"fingerprint": row[0], "reason": row[1], "source": row[2], "flaggedAt": row[3], "recoveredAt": row[4]}


def flagged(conn: sqlite3.Connection, cred: Credential) -> bool:
    found = flag_of(conn, cred.username)
    return bool(found and found["fingerprint"] == cred.fingerprint)


def reject(conn: sqlite3.Connection | None, cred: Credential, *, source: str, reason: str = "401") -> None:
    """Stalwart refused *cred*: never use this secret again."""
    if conn is None:
        return
    mail_db.ready(conn)
    conn.execute(
        "INSERT INTO mail_cred_flags (username, secret_fp, reason, source, flagged_at, recovered_at) "
        "VALUES (?, ?, ?, ?, ?, (SELECT recovered_at FROM mail_cred_flags WHERE username = ?)) "
        "ON CONFLICT(username) DO UPDATE SET secret_fp = excluded.secret_fp, reason = excluded.reason, "
        "source = excluded.source, flagged_at = excluded.flagged_at",
        (cred.username, cred.fingerprint, reason[:200], source[:32], time.time(), cred.username),
    )
    conn.commit()
    mail_db.record_event(conn, source, "credential_rejected", username=cred.username, detail=reason)


def clear_flag(conn: sqlite3.Connection, username: str) -> bool:
    mail_db.ready(conn)
    cur = conn.execute("DELETE FROM mail_cred_flags WHERE username = ?", (username,))
    conn.commit()
    return cur.rowcount > 0


def flagged_accounts(conn: sqlite3.Connection) -> list[dict]:
    mail_db.ready(conn)
    rows = conn.execute(
        "SELECT username, reason, source, flagged_at, recovered_at FROM mail_cred_flags ORDER BY flagged_at DESC"
    ).fetchall()
    return [
        {"username": r[0], "reason": r[1], "source": r[2], "flaggedAt": r[3], "recoveredAt": r[4]} for r in rows
    ]


def current(conn: sqlite3.Connection, username: str) -> Credential:
    """The stored credential, without creating or checking anything. Raises CredentialError."""
    row = _row(conn, username)
    if not row or not row.get("stalwart_id") or not row.get("address"):
        raise CredentialError("no_mailbox")
    secret = str(row.get("service_secret") or "")
    if not secret:
        raise CredentialError("credential_missing")
    return Credential(
        username=username,
        login=str(row["address"]),
        principal_id=str(row["stalwart_id"]),
        secret=secret,
    )


async def get(conn: sqlite3.Connection, username: str, *, create: bool = True) -> Credential:
    """A usable credential for *username*, creating or replacing it when allowed."""
    try:
        cred = current(conn, username)
    except CredentialError as exc:
        if exc.code != "credential_missing" or not create:
            raise
        if time.monotonic() - _create_failed_at.get(username, -1e9) < CREATE_RETRY_S:
            raise CredentialError("credential_missing", "creating the password failed a moment ago") from None
        try:
            return await _replace(conn, username, reason="missing")
        except CredentialError:
            _create_failed_at[username] = time.monotonic()
            raise
    if not flagged(conn, cred):
        return cred
    found = flag_of(conn, username) or {}
    last = found.get("recoveredAt") or 0
    if not create or time.time() - float(last) < RECOVER_EVERY_S:
        raise CredentialError("credential_rejected")
    try:
        return await _replace(conn, username, reason="rejected")
    except CredentialError as exc:
        if exc.code == "no_mailbox":
            raise
        raise CredentialError("credential_rejected", exc.detail) from None


def _admin_client():
    from aird.mail.settings import stalwart_configured
    from aird.mail.stalwart import client_from_env
    from aird.next.core import staging

    if not stalwart_configured() or not staging.stalwart_allowed():
        return None
    return client_from_env()


def _take_lock(conn: sqlite3.Connection, username: str) -> bool:
    mail_db.ready(conn)
    now = time.time()
    conn.execute("DELETE FROM mail_cred_locks WHERE username = ? AND at < ?", (username, now - LOCK_STALE_S))
    cur = conn.execute("INSERT OR IGNORE INTO mail_cred_locks (username, at) VALUES (?, ?)", (username, now))
    conn.commit()
    return cur.rowcount > 0


def _drop_lock(conn: sqlite3.Connection, username: str) -> None:
    conn.execute("DELETE FROM mail_cred_locks WHERE username = ?", (username,))
    conn.commit()


async def _replace(conn: sqlite3.Connection, username: str, *, reason: str) -> Credential:
    from aird.mail.settings import mail_secret

    lock = _local_locks.setdefault(username, asyncio.Lock())
    async with lock:
        # Another request on this worker may have finished the job meanwhile.
        try:
            cred = current(conn, username)
            if not flagged(conn, cred):
                return cred
        except CredentialError as exc:
            if exc.code == "no_mailbox":
                raise
        if len(mail_secret()) < 16:
            raise CredentialError("credential_missing", "mail secret is not set, so no password can be stored")
        row = _row(conn, username)
        if not row or not row.get("stalwart_id"):
            raise CredentialError("no_mailbox")
        client = _admin_client()
        if client is None:
            raise CredentialError("credential_missing", "the mail server admin API is not available")
        if not _take_lock(conn, username):
            # Another worker is creating it: wait for its result instead.
            for _ in range(40):
                await asyncio.sleep(0.25)
                try:
                    cred = current(conn, username)
                    if not flagged(conn, cred):
                        return cred
                except CredentialError as exc:
                    if exc.code == "no_mailbox":
                        raise
            raise CredentialError("credential_missing", "another worker is still creating the password")
        try:
            from aird.mail import store
            from aird.mail.stalwart import SERVICE_PASSWORD_LABEL, service_password_permissions

            _pid, secret = await asyncio.to_thread(
                client.create_app_password_with_id, str(row["stalwart_id"]), SERVICE_PASSWORD_LABEL,
                permissions=service_password_permissions(),
            )
            store.save_mailbox(conn, username, str(row["address"]), str(row["stalwart_id"]), secret)
            if reason == "rejected":
                conn.execute(
                    "UPDATE mail_cred_flags SET recovered_at = ? WHERE username = ?", (time.time(), username)
                )
                conn.commit()
            mail_db.record_event(conn, "creds", f"service_password_{reason}", username=username,
                                 detail="created a new Aird service password")
        except CredentialError:
            raise
        except Exception as exc:
            mail_db.record_event(conn, "creds", "service_password_failed", username=username, detail=str(exc)[:200])
            if reason == "rejected":
                conn.execute(
                    "UPDATE mail_cred_flags SET recovered_at = ? WHERE username = ?", (time.time(), username)
                )
                conn.commit()
            raise CredentialError("credential_missing", "the mail server did not create a password") from None
        finally:
            _drop_lock(conn, username)
        cred = current(conn, username)
        if flagged(conn, cred):
            raise CredentialError("credential_rejected")
        return cred


async def recreate_restricted(conn: sqlite3.Connection, username: str) -> str:
    """Replace a person's service password with a restricted one and revoke the old ones.

    For the one-time move of existing (``Inherit``) passwords. Needs the admin
    API; run against production only with the user's OK. Returns the new
    password's id.
    """
    from aird.mail import store
    from aird.mail.stalwart import SERVICE_PASSWORD_LABEL, service_password_permissions

    row = _row(conn, username)
    if not row or not row.get("stalwart_id"):
        raise CredentialError("no_mailbox")
    client = _admin_client()
    if client is None:
        raise CredentialError("credential_missing", "the mail server admin API is not available")
    account = str(row["stalwart_id"])
    new_id, secret = await asyncio.to_thread(
        client.create_app_password_with_id, account, SERVICE_PASSWORD_LABEL, permissions=service_password_permissions()
    )
    store.save_mailbox(conn, username, str(row["address"]), account, secret)
    old = await asyncio.to_thread(client.list_app_passwords, account)
    for item in old:
        if item.get("description") == SERVICE_PASSWORD_LABEL and item.get("id") != new_id:
            await asyncio.to_thread(client.destroy_app_password, account, str(item["id"]))
    clear_flag(conn, username)
    return new_id
