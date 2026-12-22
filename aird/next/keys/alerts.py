"""What the keys package tells people outside the app: emails and Notifications entries.

* "Encryption is on" after setup, and "A new device can open your encrypted
  things" (plus a Notifications entry, kind ``keys.device``) after a device is
  approved. Both go to the person's verified recovery email
  (``aird.core.recovery_email.current_state``), or to their Aird mailbox when
  they have none.
* "Your end-to-end encryption was reset" (plus a Notifications entry, kind
  ``keys.reset``) after ``POST /api/keys/reset``, naming the new device and the time.
* The locked recovery kit (``POST /api/keys/kit-email``) goes to the same address.

Mail goes through ``aird.mail.send.send_system``, looked up when used so tests
can replace it, and never from a request's IO loop: :func:`later` runs a job
on a short-lived thread (tests run it inline).
"""

from __future__ import annotations

import logging
import threading
from collections.abc import Callable
from typing import Any

logger = logging.getLogger(__name__)

NOTIFY_KIND = "keys.device"
RESET_KIND = "keys.reset"
NOTIFY_GROUP = "security"
SECURITY_URL = "/profile/security"
MAX_KIT_BYTES = 64 * 1024


def teach_feed() -> None:
    """Tell the Notifications feed about ``keys.device`` and ``keys.reset`` (settings group ``security``)."""
    from aird.next.notifications import store

    store.GROUP_OF.setdefault(NOTIFY_KIND, NOTIFY_GROUP)
    store.GROUP_OF.setdefault(RESET_KIND, NOTIFY_GROUP)


def later(job: Callable[[], Any]) -> None:
    """Run *job* off the request (a daemon thread); failures are logged."""

    def run() -> None:
        try:
            job()
        except Exception:
            logger.warning("keys: background alert failed", exc_info=True)

    threading.Thread(target=run, name="aird-keys-alert", daemon=True).start()


def _send_system() -> Callable[..., bool]:
    from aird.mail import send

    return send.send_system


def recipient(conn: Any, username: str) -> str:
    """The verified recovery email, else the person's own Aird mailbox, else ''."""
    try:
        from aird.core import recovery_email

        state = recovery_email.current_state(conn, username)
        if state.get("verified") and state.get("email"):
            return str(state["email"])
    except Exception:
        logger.debug("keys: recovery email lookup failed for %s", username, exc_info=True)
    try:
        from aird.mail.identity import own_mailbox

        row = own_mailbox(conn, username)
        if row and row.get("address"):
            return str(row["address"])
    except Exception:
        logger.debug("keys: mailbox lookup failed for %s", username, exc_info=True)
    return ""


def mask(address: str) -> str:
    """``a***@gmail.com``."""
    local, sep, domain = address.partition("@")
    if not sep:
        return "***"
    return f"{local[:1]}***@{domain}"


def _mail(conn: Any, username: str, subject: str, text: str) -> str:
    """Send one system mail to *username*; returns the address it went to ('' if none or refused)."""
    address = recipient(conn, username)
    if not address:
        logger.info("keys: no address to tell %s about %r", username, subject)
        return ""
    if not _send_system()(address, subject, text):
        return ""
    return address


def _with_conn(work: Callable[[Any], Any]) -> Any:
    from aird.next.keys.schema import connect

    conn = connect()
    if conn is None:
        return None
    try:
        return work(conn)
    finally:
        conn.close()


#: The "Encryption is on" email's warning, left out for managed accounts (docs/e2ee-admin-recovery-plan.md,
#: "Wording for managed accounts"): their admin can recover them, and the terms live in the company's documents.
NO_BACK_DOOR = (
    "Keep your recovery kit somewhere safe: if you forget your passphrase, lose the kit and\n"
    "have no signed-in device left, nobody can open your encrypted things again, not even an admin.\n"
)


def encryption_on_text(managed: bool) -> str:
    """The "Encryption is on" email's text; *managed* drops the no-back-door sentence."""
    return (
        "End-to-end encryption is now on for your Aird account.\n\n"
        "Your chats, lists and Encrypted storage can now be opened only on your own devices.\n"
        + ("" if managed else NO_BACK_DOOR)
        + "\n"
        "If this wasn't you, change your password and contact your Aird admin straight away.\n"
    )


def _managed(conn: Any, username: str) -> bool:
    try:
        from aird.next.keys import adminrecovery

        return adminrecovery.enabled() and adminrecovery.managed(conn, username)
    except Exception:
        logger.debug("keys: admin recovery lookup failed for %s", username, exc_info=True)
        return False


def encryption_on(username: str) -> None:
    """The "Encryption is on" email (sent in the background)."""

    def work(conn: Any) -> str:
        return _mail(conn, username, "Encryption is on for your Aird account", encryption_on_text(_managed(conn, username)))

    later(lambda: _with_conn(work))


def device_added(username: str, device_id: str, name: str, platform: str) -> None:
    """A new device was approved: an email and a Notifications entry (both in the background)."""
    shown = name or ("Android app" if platform == "android" else "a browser")
    title = f"A new device can open your encrypted things: {shown}"
    text = (
        f"{title}\n\n"
        "If this was you, there is nothing to do.\n"
        "If it wasn't, open Aird → Profile → Security → Devices, remove the device, and change your password.\n"
    )

    def work(conn: Any) -> None:
        from aird.next.notifications import store

        teach_feed()
        try:
            store.put(conn, username, kind=NOTIFY_KIND, group=f"keys:device:{device_id}", title=title,
                      body="Not you? Remove it in Security.", url=SECURITY_URL, push=True)
        except Exception:
            logger.warning("keys: notification for %s failed", username, exc_info=True)
        _mail(conn, username, "New device on your Aird account", text)

    later(lambda: _with_conn(work))


def when_text(at_ms: int) -> str:
    """``20 December 2026, 14:05 UTC``."""
    from datetime import datetime, timezone

    moment = datetime.fromtimestamp(at_ms / 1000, tz=timezone.utc)
    return f"{moment.day} {moment:%B %Y, %H:%M} UTC"


def encryption_reset(username: str, device_id: str, name: str, platform: str, at_ms: int) -> None:
    """``POST /api/keys/reset`` worked: an email and a Notifications entry (both in the background)."""
    shown = name or ("Android app" if platform == "android" else "a browser")
    when = when_text(at_ms)
    subject = "Your end-to-end encryption was reset"
    text = (
        f"{subject}.\n\n"
        f"Device: {shown}\n"
        f"When: {when}\n\n"
        "Your old keys and devices were removed. Things encrypted before the reset can't be opened any more,\n"
        "and the people you share with will see that your keys changed.\n\n"
        "If this wasn't you, change your password now and contact your Aird admin straight away.\n"
    )

    def work(conn: Any) -> None:
        from aird.next.notifications import store

        teach_feed()
        try:
            store.put(conn, username, kind=RESET_KIND, group=f"keys:reset:{at_ms}", title=subject,
                      body=f"From {shown}, {when}. Not you? Change your password.", url=SECURITY_URL, push=True)
        except Exception:
            logger.warning("keys: reset notification for %s failed", username, exc_info=True)
        _mail(conn, username, subject, text)

    later(lambda: _with_conn(work))


def send_kit(conn: Any, username: str, blob: str) -> str:
    """Email the locked recovery kit; returns the masked address (409 ``no_address``, 503 ``not_sent``).

    Blocking: call it off the IO loop.
    """
    text = (
        "This is your locked Aird recovery kit.\n\n"
        "It can only be opened with the 10-character code that was shown on your screen when you\n"
        "sent it. Keep this email, and keep the code somewhere else (written down, not in your email).\n\n"
        "To use it: open Aird on a new device, choose \"Use my recovery kit\", then \"Open an emailed kit\",\n"
        "paste everything between the lines below, and type the code.\n\n"
        "----- BEGIN AIRD RECOVERY KIT -----\n"
        f"{blob}\n"
        "----- END AIRD RECOVERY KIT -----\n"
    )
    from aird.next.keys.errors import fail

    address = recipient(conn, username)
    if not address:
        raise fail(409, "no_address")
    if not _send_system()(address, "Your Aird recovery kit (locked)", text):
        raise fail(503, "not_sent")
    return mask(address)
