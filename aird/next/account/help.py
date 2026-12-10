"""``GET /api/account/help``: what the Help page needs that only the server knows.

The support address, and how to reach your mailbox from other mail apps (the
person's own address, the IMAP, SMTP and CalDAV hosts, the quota and the daily
sending limit). ``mail`` is null while Aird mail is off (the ``aird_mail``
flag), and then Help leaves those parts out.

``/help`` itself is the web app's Help section for people who are signed in.
The sign-in and password pages link there too, so people who are not signed in
get a small page of their own (:class:`PublicHelpHandler`): the support address
and, while Aird mail is on, the mail app settings.
"""

from __future__ import annotations

import html
import logging
from typing import Any

from aird.handlers.base_handler import BaseHandler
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
    def get(self) -> None:
        self.send_json(help_facts(self.db_conn, self.username))


_MAIL_ICON = (
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/>'
    '<path d="m22 7-10 6L2 7"/></svg>'
)


def _server(entry: dict[str, Any]) -> str:
    return f"{html.escape(str(entry['host']))}, port {int(entry['port'])}, SSL/TLS"


def public_page(handler: Any, facts: dict[str, Any]) -> str:
    """The Help page for someone who is not signed in, from :func:`help_facts`."""
    from aird.next.account.pages import head_tags, logo

    support = str(facts.get("support") or "")
    parts = [
        '<h2 class="auth-step">Support</h2>',
        '<p class="auth-hint">Questions about your account or Aird? Write to the admins.</p>',
    ]
    if support:
        parts.append(
            f'<a class="auth-link-card" href="mailto:{html.escape(support, quote=True)}">{_MAIL_ICON}'
            f"<span><strong>Write to support</strong><span>{html.escape(support)}</span></span></a>"
        )
    mail = facts.get("mail")
    links = ['<a href="/login">Sign in</a>']
    if mail:
        size = f"{int(mail['quotaBytes']) / 1024**3:g}"
        parts += [
            '<h2 class="auth-step">Mail and calendar in other apps</h2>',
            '<p class="auth-hint">Your mailbox address is your username followed by '
            f"@{html.escape(str(mail['domain']))}. Make an app password in your profile, then sign in "
            "to Thunderbird, Outlook, Gmail or your phone's mail app with that address and app password. "
            "Use these settings if the app asks:</p>",
            '<ul class="auth-hint">'
            f"<li>Incoming mail (IMAP): {_server(mail['imap'])}</li>"
            f"<li>Outgoing mail (SMTP): {_server(mail['smtp'])}</li>"
            f"<li>Calendar (CalDAV): {html.escape(str(mail['caldav']))}</li></ul>",
            f'<p class="auth-hint">Storage: {size} GB. Sending: {int(mail["sendPerDay"])} messages a day; '
            "more wait until the next day.</p>",
        ]
        links.append('<a href="/reset-password">Forgot your password?</a>')
    theme = handler.render_string("_theme_early.html").decode("utf-8")
    return (
        f'<!DOCTYPE html><html lang="en"><head>{theme}<meta charset="UTF-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1.0">'
        f'<link rel="icon" href="{html.escape(handler.static_url("favicon.png"), quote=True)}" type="image/png">'
        f"{head_tags(handler)}<title>Help · Aird</title></head>"
        '<body class="auth-page"><main class="auth-card auth-card-wide" aria-labelledby="auth-title">'
        f'{logo(handler)}<div class="auth-head"><h1 class="auth-title" id="auth-title">Help</h1>'
        '<p class="auth-lead">Sign in to see the rest of Help: getting around Aird, your own mail settings and more.</p></div>'
        f'{"".join(parts)}<p class="auth-foot">{"".join(links)}</p></main></body></html>'
    )


class PublicHelpHandler(BaseHandler):
    """``/help`` for people who are not signed in. Page loads by someone signed in get the web app."""

    def get(self) -> None:
        if self.current_user:
            from aird.next import shell

            shell.serve_page(self)
            return
        self.set_header("Cache-Control", "no-store")
        self._set_csp_header()
        self.finish(public_page(self, help_facts(self.db_conn, "")))
