"""Change the recovery email: prove the new address, then update Authentik and AIRD.

Authentik's "Forgot password?" sends its link to the email on the Authentik
account, so that is the address that has to change. AIRD keeps a copy on the
user row. The code itself lives in the ``backup_emails`` table.

"Forgot password?" sends a link only to an address someone proved they own:
the Authentik user attribute ``aird_recovery_verified`` must equal the email
(see ``deploy/authentik/two_step.py``). Typing back the code we mail is that
proof, so ``finish_change`` sets the attribute. The same code path verifies the
current address when it was never proved (an admin typed it, for example).
"""

from __future__ import annotations

import logging

from aird.db.invites import email_on_user, get_user_email, normalize_email, set_user_email
from aird.db.users import get_user_by_username
from aird.email.resolve import looks_like_email
from aird.mail import store
from aird.mail.otp import MAX_ATTEMPTS, codes_match, expired, new_code, stamp
from aird.mail.schema import ensure_mail_schema
from aird.mail.send import send_system
from aird.mail.settings import mail_domain

logger = logging.getLogger(__name__)

NOT_LINKED = "Your account is not linked to a sign-in account yet. Ask an admin."
AUTHENTIK_DOWN = "Could not update your sign-in account. Try again in a minute."
#: Authentik user attribute: the address that was proved with a mailed code.
VERIFIED_ATTR = "aird_recovery_verified"


def _ensure_attempts(conn) -> None:
    ensure_mail_schema(conn)
    cols = {row[1] for row in conn.execute("PRAGMA table_info(backup_emails)")}
    if "otp_attempts" not in cols:
        conn.execute(
            "ALTER TABLE backup_emails ADD COLUMN otp_attempts INTEGER NOT NULL DEFAULT 0"
        )
        conn.commit()


def _attempts(conn, username: str) -> int:
    _ensure_attempts(conn)
    row = conn.execute(
        "SELECT otp_attempts FROM backup_emails WHERE username = ?", (username,)
    ).fetchone()
    return int(row[0] or 0) if row else 0


def pending_change(conn, username: str) -> str:
    """The new address that is waiting for its code, or ''."""
    if conn is None or not username:
        return ""
    row = store.backup_row(conn, username)
    if row and not row["verified"] and row["otp_hash"]:
        return row["email"]
    return ""


def current_state(conn, username: str, directory=None) -> dict:
    """The recovery email "Forgot password?" uses, and whether it was proved.

    For an account linked to Authentik that is the Authentik email; otherwise
    AIRD's copy. ``verified`` is None when Authentik could not be asked.
    """
    account = get_user_by_username(conn, username) or {}
    local = normalize_email(account.get("email") or get_user_email(conn, username) or "")
    linked = str(account.get("authentik_username") or "").strip()
    if not linked:
        row = store.backup_row(conn, username)
        proved = bool(row and row["verified"] and normalize_email(row["email"]) == local and local)
        return {"email": local, "verified": proved, "linked": False}
    remote = _remote_user(conn, linked, directory)
    if remote is None:
        return {"email": local, "verified": None, "linked": True}
    email = normalize_email(remote.get("email") or "")
    proved = normalize_email(str((remote.get("attributes") or {}).get(VERIFIED_ATTR) or ""))
    return {"email": email, "verified": bool(email) and proved == email, "linked": True}


def _remote_user(conn, linked: str, directory=None):
    from aird.core.authentik_directory import AuthentikError, client_from_conn, directory_enabled

    try:
        client = directory
        if client is None:
            if not directory_enabled(conn):
                return None
            client = client_from_conn(conn)
        user = client.get_user(linked)
    except (AuthentikError, TypeError, ValueError):
        logger.warning("Authentik user %s could not be read", linked, exc_info=True)
        return None
    return user if isinstance(user, dict) and user.get("pk") is not None else None


def start_change(conn, username: str, email: str, send=send_system, *, current: dict | None = None) -> str | None:
    """Send a code to the new address (or to the current one, to verify it). Return an error, or None."""
    address = normalize_email(email)
    domain = mail_domain()
    if not looks_like_email(address):
        return "Enter a valid email address."
    if domain and address.endswith("@" + domain.lower()):
        return f"Use an address outside {domain}, so it still works if Aird mail does not."
    if current is None:
        current = {"email": normalize_email(get_user_email(conn, username)), "verified": True}
    same = address == normalize_email(current.get("email") or "")
    if same and current.get("verified"):
        return "That is already your recovery email."
    if email_on_user(conn, address) and not same:
        return "That email belongs to another account."
    if store.backup_send_blocked(conn, username):
        return "Wait a minute before sending another code."
    code = new_code()
    purpose = "to verify your recovery email" if same else "to make this address your recovery email"
    text = (
        f"Your Aird code is {code}. It expires in 10 minutes.\n\n"
        f"Enter it on your Aird profile {purpose}.\n"
        "If you did not ask for this, ignore this email.\n"
    )
    if not send(address, "Your Aird code", text):
        return "The code could not be sent. Check the address and try again."
    _ensure_attempts(conn)
    store.save_backup_challenge(conn, username, address, code)
    conn.execute("UPDATE backup_emails SET otp_attempts = 0 WHERE username = ?", (username,))
    conn.commit()
    return None


def cancel_change(conn, username: str) -> None:
    """Drop a pending change. The current recovery email stays as it is."""
    if pending_change(conn, username):
        conn.execute("DELETE FROM backup_emails WHERE username = ?", (username,))
        conn.commit()


def finish_change(conn, username: str, code: str, *, directory=None, send=send_system) -> str | None:
    """Check the code, then update Authentik and AIRD. Return an error, or None.

    ``directory`` is an Authentik API client; tests pass a fake one.
    """
    row = store.backup_row(conn, username)
    if not row or row["verified"] or not row["otp_hash"]:
        return "Send a code first."
    attempts = _attempts(conn, username)
    if attempts >= MAX_ATTEMPTS:
        return "Too many wrong codes. Send a new code."
    if expired(row["otp_expires"]):
        return "That code has expired. Send a new one."
    if not codes_match(username, (code or "").strip(), row["otp_hash"]):
        conn.execute(
            "UPDATE backup_emails SET otp_attempts = otp_attempts + 1 WHERE username = ?",
            (username,),
        )
        conn.commit()
        left = MAX_ATTEMPTS - attempts - 1
        if left <= 0:
            return "Too many wrong codes. Send a new code."
        return f"That code is not right. {left} tries left."

    address = row["email"]
    account = get_user_by_username(conn, username)
    if not account:
        return "Account not found."
    if email_on_user(conn, address) and normalize_email(account.get("email") or "") != address:
        return "That email belongs to another account."
    old = normalize_email(current_state(conn, username, directory).get("email") or account.get("email") or "")
    error = _update_authentik(conn, account, address, directory)
    if error:
        return error
    try:
        set_user_email(conn, int(account["id"]), address)
    except ValueError as exc:
        logger.warning("Authentik has the new recovery email but AIRD did not save it")
        return str(exc)
    conn.execute(
        "UPDATE backup_emails SET verified = 1, otp_hash = '', otp_expires = '', "
        "otp_attempts = 0, updated_at = ? WHERE username = ?",
        (stamp(), username),
    )
    conn.commit()
    if old and old != address:
        _tell_old_address(send, old, address)
    return None


def _update_authentik(conn, account: dict, address: str, directory) -> str | None:
    """Set the email on the linked Authentik account, where "Forgot password?" looks."""
    from aird.core.authentik_directory import (
        AuthentikError,
        client_from_conn,
        directory_enabled,
    )
    from aird.core.authentik_sso import authentik_only

    linked = str(account.get("authentik_username") or "").strip()
    if not linked:
        # A local account outside Authentik-only mode keeps its email in AIRD.
        return NOT_LINKED if authentik_only(conn) else None
    client = directory
    if client is None:
        if not directory_enabled(conn):
            return AUTHENTIK_DOWN
        try:
            client = client_from_conn(conn)
        except AuthentikError:
            return AUTHENTIK_DOWN
    try:
        remote = client.get_user(linked)
        if not isinstance(remote, dict) or remote.get("pk") is None:
            return NOT_LINKED
        attributes = dict(remote.get("attributes") or {})
        attributes[VERIFIED_ATTR] = address
        client.update_user(int(remote["pk"]), {"email": address, "attributes": attributes})
    except (AuthentikError, TypeError, ValueError):
        logger.warning("Authentik email was not updated for %s", linked, exc_info=True)
        return AUTHENTIK_DOWN
    return None


def mask_email(address: str) -> str:
    local, _, domain = (address or "").partition("@")
    if not domain:
        return "…"
    return (local[:2] if len(local) > 2 else local[:1]) + "…@" + domain


def _tell_old_address(send, old: str, new: str) -> None:
    text = (
        f"The recovery email on your Aird account was changed to {mask_email(new)}.\n\n"
        "If you made this change, you can ignore this email.\n"
        "If you did not, contact your Aird admin straight away: someone may be "
        "using your account.\n"
    )
    try:
        send(old, "Your Aird recovery email was changed", text)
    except Exception:
        logger.warning("Could not tell the old recovery address about the change", exc_info=True)
