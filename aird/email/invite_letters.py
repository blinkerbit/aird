"""HTML invite and welcome letters through Stalwart (noreply)."""

from __future__ import annotations

from html import escape

from aird.mail.settings import MAIL_QUOTA_BYTES, mail_domain
from aird.services.email_service import public_base_url, site_name

ESTATE_STORAGE_GB = 10
ESTATE_QUOTA_BYTES = ESTATE_STORAGE_GB * 1024 * 1024 * 1024
AIR_DOMAIN = mail_domain()


def _allowances_html() -> str:
    mail_gb = MAIL_QUOTA_BYTES // (1024 * 1024 * 1024)
    return (
        "<ul class=\"perks\">"
        f"<li><strong>{ESTATE_STORAGE_GB}&nbsp;GB</strong> AirD storage "
        "(files and chat attachments)</li>"
        f"<li><strong>{mail_gb}&nbsp;GB</strong> mailbox at "
        f"<em>you@{AIR_DOMAIN}</em></li>"
        "<li><strong>10 messages per day</strong> to addresses outside "
        f"{AIR_DOMAIN}</li>"
        f"<li>Unlimited mail between <em>@{AIR_DOMAIN}</em> addresses</li>"
        "<li>Unlimited incoming mail</li>"
        "</ul>"
    )


def _allowances_text() -> str:
    mail_gb = MAIL_QUOTA_BYTES // (1024 * 1024 * 1024)
    return (
        f"- {ESTATE_STORAGE_GB} GB AirD storage (files and chat)\n"
        f"- {mail_gb} GB mailbox at you@{AIR_DOMAIN}\n"
        f"- 10 messages per day to addresses outside {AIR_DOMAIN}\n"
        f"- Unlimited mail between @{AIR_DOMAIN} addresses\n"
        "- Unlimited incoming mail\n"
    )


def _wrap_html(title: str, body_html: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{escape(title)}</title>
<style>
body{{margin:0;background:#f0f4f8;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e293b}}
.wrap{{max-width:520px;margin:32px auto;padding:0 16px}}
.card{{background:#fff;border-radius:12px;box-shadow:0 4px 24px rgba(15,23,42,.08);overflow:hidden}}
.head{{background:linear-gradient(135deg,#2563eb,#7c3aed);color:#fff;padding:28px 24px}}
.head h1{{margin:0;font-size:1.35rem;font-weight:600}}
.body{{padding:24px;font-size:15px;line-height:1.55}}
.perks{{margin:16px 0;padding:0 0 0 20px;color:#334155}}
.perks li{{margin:6px 0}}
.btn{{display:inline-block;margin:20px 0 8px;padding:12px 22px;background:#2563eb;color:#fff!important;text-decoration:none;border-radius:8px;font-weight:600}}
.muted{{color:#64748b;font-size:13px;word-break:break-all}}
.foot{{padding:16px 24px 24px;font-size:12px;color:#94a3b8;border-top:1px solid #e2e8f0}}
</style></head><body><div class="wrap"><div class="card">
<div class="head"><h1>{escape(title)}</h1></div>
<div class="body">{body_html}</div>
<div class="foot">{escape(site_name())} · {escape(AIR_DOMAIN)}</div>
</div></div></body></html>"""


def invite_letter(
    *,
    link: str,
    estate: bool,
) -> tuple[str, str, str]:
    subject = f"You are invited to {site_name()}"
    perks = _allowances_html() if estate else ""
    perks_t = _allowances_text() if estate else ""
    body_html = _wrap_html(
        f"Welcome to {site_name()}",
        (
            f"<p>We would be glad to have you on {escape(site_name())}.</p>"
            + (f"<p>Your estate includes:</p>{perks}" if estate else "")
            + f'<p><a class="btn" href="{escape(link)}">Create your account</a></p>'
            f'<p class="muted">{escape(link)}</p>'
            "<p>You choose a username and a password, and confirm this email "
            "address with a code. This address becomes your recovery email: "
            "use <em>Forgot password?</em> on the sign-in page if you ever "
            "need to set a new password.</p>"
            "<p>This link works once and expires in 72 hours.</p>"
        ),
    )
    text = (
        f"You are invited to {site_name()}.\n\n"
        + (f"Your estate includes:\n{perks_t}\n" if estate else "")
        + f"Open this link to create your account (once, 72 hours):\n{link}\n\n"
        "You choose a username and a password, and confirm this email address "
        "with a code. This address becomes your recovery email: use "
        "'Forgot password?' on the sign-in page if you ever need a new password.\n"
    )
    return subject, text, body_html


def welcome_letter(
    *,
    first_name: str,
    username: str,
    estate: bool,
    email: str,
) -> tuple[str, str, str]:
    greet = escape(first_name.strip() or username)
    base = public_base_url().rstrip("/")
    mail = f"{base}/mail" if estate else ""
    subject = f"Your {site_name()} account is ready"
    perks = _allowances_html() if estate else ""
    perks_t = _allowances_text() if estate else ""
    extra = (
        f'<p>Your mailbox is <strong>{escape(username)}@{escape(AIR_DOMAIN)}</strong>. '
        f'Mail: <a href="{escape(mail)}">{escape(mail)}</a></p>'
        if estate
        else ""
    )
    body_html = _wrap_html(
        "You are in",
        (
            f"<p>Hello {greet},</p>"
            "<p>Your account is ready. Your username is "
            f"<strong>{escape(username)}</strong>.</p>"
            + (f"<p>Your estate includes:</p>{perks}" if estate else "")
            + extra
            + f'<p><a class="btn" href="{escape(base)}">Open AirD</a></p>'
        ),
    )
    text = (
        f"Hello {first_name or username},\n\n"
        f"Your account is ready. Username: {username}\n"
        + (f"\nYour estate includes:\n{perks_t}\n" if estate else "")
        + (f"\nMailbox: {username}@{AIR_DOMAIN}\nMail: {mail}\n" if estate else "")
        + f"\nOpen AirD: {base}\n"
    )
    return subject, text, body_html


def otp_letter(code: str) -> tuple[str, str, str]:
    subject = f"Your {site_name()} sign-up code"
    body_html = _wrap_html(
        "Sign-up code",
        (
            "<p>Use this code to verify your email address:</p>"
            f'<p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">'
            f"{escape(code)}</p>"
            "<p>It expires in 10 minutes.</p>"
        ),
    )
    text = f"Your {site_name()} sign-up code is {code}. It expires in 10 minutes.\n"
    return subject, text, body_html