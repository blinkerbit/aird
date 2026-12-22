"""Extra mailboxes an admin assigns, such as support@.

Each person has one mailbox of their own (aird.mail.identity). Only an admin
adds more. Each extra mailbox is a Stalwart group account. Its members open it
with their own sign-in: in webmail it is listed under "Shared", and in mail
apps it is the folder "Shared Folders/<address>". Members can send as it.
Aird records who was given what. Stalwart keeps the membership on each
member's own account (memberGroupIds).
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone

from aird.mail import store
from aird.mail.address import mailbox_local
from aird.mail.settings import site_label
from aird.mail.schema import ensure_mail_schema
from aird.mail.settings import (
    MAIL_QUOTA_BYTES,
    SUPPORT_LOCAL,
    SYSTEM_LOCAL,
    mail_domain,
    stalwart_configured,
)
from aird.mail.stalwart import StalwartError, client_from_env

logger = logging.getLogger(__name__)

# Addresses that sign-in or Aird's own mail already use.
BLOCKED_LOCALS = frozenset(
    {
        SUPPORT_LOCAL,
        SYSTEM_LOCAL,
        "administrator",
        "aird",
        "akadmin",
        "api",
        "authentik",
        "mailer-daemon",
        "no-reply",
        "nobody",
        "root",
        "system",
        "www",
    }
)
NAME_MAX = 80


class SharedMailboxError(ValueError):
    """A reason the admin can read."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _client():
    if not stalwart_configured():
        raise SharedMailboxError("The mail server is not set up")
    client = client_from_env()
    if client is None:
        raise SharedMailboxError("The mail server is not set up")
    return client


def normalize_address(value: str) -> str:
    """'support' or 'support@<mail domain>' -> 'support@<mail domain>'.

    Raises SharedMailboxError for any other domain or a name mail cannot use.
    """
    text = (value or "").strip().lower()
    domain = mail_domain()
    if "@" in text:
        text, given = text.rsplit("@", 1)
        if given != domain:
            raise SharedMailboxError(f"Use an address at {domain}")
    local = mailbox_local(text)
    if not local:
        raise SharedMailboxError(
            "Use 1 to 64 lowercase letters, digits, dots, dashes or underscores, "
            "starting and ending with a letter or digit"
        )
    return f"{local}@{domain}"


def _members(conn, address: str | None = None) -> list[dict]:
    if address is None:
        rows = conn.execute(
            "SELECT address, username, added_by, added_at FROM shared_mailbox_members "
            "ORDER BY address, username"
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT address, username, added_by, added_at FROM shared_mailbox_members "
            "WHERE address = ? ORDER BY username",
            (address,),
        ).fetchall()
    return [
        {"address": row[0], "username": row[1], "added_by": row[2], "added_at": row[3]}
        for row in rows
    ]


def _shared(row, members: list[dict]) -> dict:
    return {
        "address": row[0],
        "stalwart_id": row[1],
        "name": row[2] or "",
        "created_by": row[3] or "",
        "created_at": row[4] or "",
        "members": members,
    }


def get_shared(conn, address: str) -> dict | None:
    ensure_mail_schema(conn)
    wanted = (address or "").strip().lower()
    row = conn.execute(
        "SELECT address, stalwart_id, name, created_by, created_at FROM shared_mailboxes WHERE address = ?",
        (wanted,),
    ).fetchone()
    if not row:
        return None
    return _shared(row, _members(conn, wanted))


def list_shared(conn) -> list[dict]:
    """Every extra mailbox with its members, from Aird's record."""
    ensure_mail_schema(conn)
    rows = conn.execute(
        "SELECT address, stalwart_id, name, created_by, created_at FROM shared_mailboxes ORDER BY address"
    ).fetchall()
    by_address: dict[str, list[dict]] = {}
    for member in _members(conn):
        by_address.setdefault(member["address"], []).append(member)
    return [_shared(row, by_address.get(row[0], [])) for row in rows]


def shared_for_user(conn, username: str) -> list[dict]:
    """The extra mailboxes this person was given."""
    if conn is None or not username:
        return []
    ensure_mail_schema(conn)
    rows = conn.execute(
        "SELECT s.address, s.name FROM shared_mailbox_members m "
        "JOIN shared_mailboxes s ON s.address = m.address "
        "WHERE m.username = ? ORDER BY s.address",
        (username,),
    ).fetchall()
    return [{"address": row[0], "name": row[1] or ""} for row in rows]


def _check_free(conn, client, address: str) -> None:
    local = address.split("@", 1)[0]
    if local in BLOCKED_LOCALS or local == site_label():
        raise SharedMailboxError(f"{address} is kept for the system")
    if get_shared(conn, address) is not None:
        raise SharedMailboxError(f"{address} already exists")
    from aird.db.users import get_user_by_authentik_username, get_user_by_username

    if get_user_by_username(conn, local) or get_user_by_authentik_username(conn, local):
        raise SharedMailboxError(f"{local} is a person's username")
    from aird.core.authentik_directory import client_from_conn, directory_enabled

    if directory_enabled(conn):
        try:
            if client_from_conn(conn).get_user(local) is not None:
                raise SharedMailboxError(f"{local} is a person's username in Authentik")
        except SharedMailboxError:
            raise
        except Exception as exc:
            raise SharedMailboxError("Authentik could not be checked. Try again") from exc
    try:
        taken = client.address_in_use(address)
    except StalwartError as exc:
        raise SharedMailboxError("The mail server could not be checked. Try again") from exc
    if taken:
        raise SharedMailboxError(f"{address} is already in use on the mail server")


def create_shared(conn, value: str, name: str, *, actor: str, members: list[str] | None = None) -> dict:
    """Create the mailbox, then add each person. Returns who could not be added."""
    address = normalize_address(value)
    label = " ".join((name or "").split())[:NAME_MAX]
    client = _client()
    _check_free(conn, client, address)
    local = address.split("@", 1)[0]
    try:
        group_id = client.create_group(local, client.domain_id(mail_domain()), label)
    except StalwartError as exc:
        raise SharedMailboxError("The mail server did not create it") from exc
    try:
        ensure_mail_schema(conn)
        conn.execute(
            "INSERT INTO shared_mailboxes (address, stalwart_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)",
            (address, group_id, label, actor or "", _now()),
        )
        conn.commit()
    except Exception as exc:
        logger.warning("Shared mailbox %s was not recorded; removing it again", address, exc_info=True)
        try:
            client.destroy_group(group_id)
        except Exception:
            logger.warning("Shared mailbox %s (%s) is left on the mail server", address, group_id, exc_info=True)
        raise SharedMailboxError("It was not saved, so it was removed again") from exc
    failed: list[str] = []
    for username in dict.fromkeys(item.strip() for item in members or [] if item and item.strip()):
        try:
            add_member(conn, address, username, actor=actor, client=client)
        except SharedMailboxError as exc:
            failed.append(f"{username}: {exc}")
    return {"address": address, "failed": failed}


def add_member(conn, address: str, username: str, *, actor: str, client=None) -> None:
    """Give a person the mailbox. Safe to repeat: it also repairs Stalwart."""
    shared = get_shared(conn, address)
    if shared is None:
        raise SharedMailboxError("That shared mailbox was not found")
    own = store.mailbox_row(conn, username)
    if not own or not own.get("stalwart_id"):
        raise SharedMailboxError(f"{username} has no mailbox of their own yet")
    client = client or _client()
    try:
        client.set_group_member(str(own["stalwart_id"]), shared["stalwart_id"], True)
    except StalwartError as exc:
        raise SharedMailboxError("The mail server did not add them") from exc
    conn.execute(
        "INSERT OR IGNORE INTO shared_mailbox_members (address, username, added_by, added_at) VALUES (?, ?, ?, ?)",
        (shared["address"], username, actor or "", _now()),
    )
    conn.commit()


def remove_member(conn, address: str, username: str, *, actor: str) -> None:
    shared = get_shared(conn, address)
    if shared is None:
        raise SharedMailboxError("That shared mailbox was not found")
    own = store.mailbox_row(conn, username)
    if own and own.get("stalwart_id"):
        client = _client()
        try:
            client.set_group_member(str(own["stalwart_id"]), shared["stalwart_id"], False)
        except StalwartError as exc:
            raise SharedMailboxError("The mail server did not remove them") from exc
    conn.execute(
        "DELETE FROM shared_mailbox_members WHERE address = ? AND username = ?",
        (shared["address"], username),
    )
    conn.commit()
    logger.info("%s removed %s from %s", actor, username, shared["address"])


def _group_ids(account: dict) -> set[str]:
    groups = account.get("memberGroupIds") or {}
    if isinstance(groups, dict):
        return {str(key) for key, value in groups.items() if value}
    if isinstance(groups, list):
        return {str(item) for item in groups}
    return set()


def delete_shared(conn, address: str, confirm: str, *, actor: str) -> None:
    """Delete the mailbox and all mail in it. The admin types the address to confirm."""
    shared = get_shared(conn, address)
    if shared is None:
        raise SharedMailboxError("That shared mailbox was not found")
    if (confirm or "").strip().lower() != shared["address"]:
        raise SharedMailboxError(f"Type {shared['address']} to confirm")
    client = _client()
    group_id = shared["stalwart_id"]
    try:
        accounts = client.list_accounts()
        exists = any(str(item.get("id") or "") == group_id for item in accounts)
        # Stalwart refuses to delete a group that still has members, including
        # any added outside Aird.
        for item in accounts:
            if group_id in _group_ids(item):
                client.set_group_member(str(item.get("id") or ""), group_id, False)
        if exists:
            client.destroy_group(group_id)
    except StalwartError as exc:
        raise SharedMailboxError("The mail server did not delete it") from exc
    conn.execute("DELETE FROM shared_mailbox_members WHERE address = ?", (shared["address"],))
    conn.execute("DELETE FROM shared_mailboxes WHERE address = ?", (shared["address"],))
    conn.commit()
    logger.info("%s deleted shared mailbox %s", actor, shared["address"])


def forget_user(conn, username: str) -> None:
    """Drop a removed person from Aird's record of shared mailboxes."""
    if conn is None or not username:
        return
    ensure_mail_schema(conn)
    conn.execute("DELETE FROM shared_mailbox_members WHERE username = ?", (username,))
    conn.commit()


def overview(conn) -> dict:
    """What the admin page shows: each mailbox with its live size and access."""
    from aird.mail.files import size_label

    shared = list_shared(conn)
    rows = [row for row in store.list_mailboxes(conn) if row.get("stalwart_id") and row.get("address")]
    people = [{"username": row["username"], "address": row["address"]} for row in rows]
    own_ids = {row["username"]: str(row["stalwart_id"]) for row in rows}
    live: dict[str, dict] = {}
    error = ""
    configured = stalwart_configured()
    if shared and configured:
        try:
            client = client_from_env()
            if client is not None:
                live = {str(item.get("id") or ""): item for item in client.list_accounts()}
        except Exception:
            logger.warning("Shared mailbox status was not read", exc_info=True)
            error = "The mail server did not answer, so sizes and access checks are missing."
    for item in shared:
        account = live.get(item["stalwart_id"])
        item["missing"] = bool(live) and account is None
        if account is not None:
            used = int(account.get("usedDiskQuota") or 0)
            quota = int((account.get("quotas") or {}).get("maxDiskQuota") or MAIL_QUOTA_BYTES)
            item["usage"] = f"{size_label(used)} of {size_label(quota)}"
        else:
            item["usage"] = ""
        names = {member["username"] for member in item["members"]}
        addresses = {person["username"]: person["address"] for person in people}
        for member in item["members"]:
            member["mailbox"] = addresses.get(member["username"], "")
            own_id = own_ids.get(member["username"], "")
            member_account = live.get(own_id) if own_id else None
            if not live:
                member["state"] = "unknown"
            elif member_account is None:
                member["state"] = "no-mailbox"
            elif item["stalwart_id"] in _group_ids(member_account):
                member["state"] = "ok"
            else:
                member["state"] = "not-on-server"
        item["candidates"] = [person for person in people if person["username"] not in names]
    return {
        "shared": shared,
        "people": people,
        "error": error,
        "configured": configured,
        "domain": mail_domain(),
    }
