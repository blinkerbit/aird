"""``GET /api/account/help``: what the Help page needs that only the server knows.

The support address, and how to reach your mailbox from other mail apps (the
person's own address, the IMAP, SMTP and CalDAV hosts, the quota and the daily
sending limit). ``mail`` is null while Aird mail is off (the ``aird_mail``
flag), and then Help leaves those parts out.
"""

from __future__ import annotations

import logging
from typing import Any

from aird.next import flags
from aird.next.core.http import NextJsonHandler

logger = logging.getLogger(__name__)


def mail_on() -> bool:
    from aird.utils.util import is_feature_enabled

    return bool(is_feature_enabled("aird_mail", True))


def help_facts(conn: Any, username: str) -> dict[str, Any]:
    from aird.mail.identity import own_address
    from aird.mail.settings import MAIL_QUOTA_BYTES, OUTBOUND_PER_DAY, mail_domain, public_host, support_address

    facts: dict[str, Any] = {"support": support_address(), "mail": None}
    if not mail_on():
        return facts
    host = public_host()
    try:
        address = own_address(conn, username) if conn is not None else ""
    except Exception:
        logger.debug("own address lookup failed", exc_info=True)
        address = ""
    facts["mail"] = {
        "address": address or None,
        "domain": mail_domain(),
        "imap": {"host": host, "port": 993, "security": "ssl"},
        "smtp": {"host": host, "port": 465, "security": "ssl"},
        "caldav": f"https://{host}/.well-known/caldav",
        "quotaBytes": MAIL_QUOTA_BYTES,
        "sendPerDay": OUTBOUND_PER_DAY,
    }
    return facts


class HelpHandler(NextJsonHandler):
    flag = flags.NEXT_SHELL

    def get(self) -> None:
        self.send_json(help_facts(self.db_conn, self.username))
