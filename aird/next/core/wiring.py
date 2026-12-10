"""Answers the questions other packages' server parts ask the foundation.

The mail live bridge (``aird.next.mail.live``) needs two things it cannot work
out itself:

* **whom to serve**: every active person the Mail plugin is on for
  (:func:`mail_wanted`);
* **how each person wants to be told**: the ``mail.notifications`` setting
  (``MailNotifySettings``) and the shared ``notify.quiet_hours`` setting
  (``QuietHours``), turned into the keys the bridge reads.

:func:`install` hands both over once per worker. A package that is not
installed is skipped. Owned by the foundation session.
"""

from __future__ import annotations

import importlib.util
import logging
import re
import sqlite3
from typing import Any

from aird.next import shell
from aird.next.core import settings

logger = logging.getLogger(__name__)

MAIL_NOTIFY_KEY = "mail.notifications"
QUIET_HOURS_KEY = "notify.quiet_hours"
MAX_MUTED = 500

# MailNotifySettings field -> the bridge's preference key
_SWITCHES = {"enabled": "mail", "push": "push", "inboxOnly": "inboxOnly", "calendarAlerts": "calendarAlerts"}
_MUTED = ("mutedAccounts", "mutedMailboxes")
_CLOCK_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,255}$")


def _db() -> sqlite3.Connection | None:
    import aird.constants as constants

    return getattr(constants, "DB_CONN", None)


def _value(conn: sqlite3.Connection, username: str, key: str) -> Any:
    item = settings.get_setting(conn, username, key)
    return item["value"] if item else None


def mail_wanted() -> list[str]:
    """People the mail bridge keeps a stream for: every active person the Mail plugin is on for."""
    from aird.plugins.access import PLUGIN_MAIL

    conn = _db()
    if conn is None:
        return []
    rows = conn.execute("SELECT username FROM users WHERE active = 1 ORDER BY username").fetchall()
    return [str(row[0]) for row in rows if row[0] and shell.plugin_on(PLUGIN_MAIL, str(row[0]), conn)]


def quiet_hours(conn: sqlite3.Connection, username: str) -> dict[str, str] | None:
    hours = _value(conn, username, QUIET_HOURS_KEY)
    if not isinstance(hours, dict):
        return None
    start, end = hours.get("start"), hours.get("end")
    if not (isinstance(start, str) and isinstance(end, str) and _CLOCK_RE.match(start) and _CLOCK_RE.match(end)):
        return None
    out = {"start": start, "end": end}
    zone = hours.get("timeZone")
    if isinstance(zone, str) and 0 < len(zone) <= 64:
        out["timeZone"] = zone
    return out


def mail_prefs(username: str) -> dict[str, Any]:
    """The bridge's preferences for *username*; fields that are missing or malformed keep its defaults."""
    conn = _db()
    if conn is None:
        return {}
    out: dict[str, Any] = {}
    value = _value(conn, username, MAIL_NOTIFY_KEY)
    if isinstance(value, dict):
        for field, key in _SWITCHES.items():
            if isinstance(value.get(field), bool):
                out[key] = value[field]
        for field in _MUTED:
            ids = value.get(field)
            if isinstance(ids, list):
                out[field] = [i for i in ids if isinstance(i, str) and _ID_RE.match(i)][:MAX_MUTED]
    quiet = quiet_hours(conn, username)
    if quiet:
        out["quietHours"] = quiet
    return out


def _wire_mail() -> None:
    if importlib.util.find_spec("aird.next.mail") is None:
        return
    try:
        from aird.next.mail import live as mail_live
    except Exception:
        logger.exception("aird.next.mail.live failed to import; the mail bridge serves nobody")
        return
    mail_live.set_wanted_source(mail_wanted)
    mail_live.set_prefs_source(mail_prefs)


def install() -> None:
    """Hand the answers to the packages that are installed (once per worker)."""
    _wire_mail()
