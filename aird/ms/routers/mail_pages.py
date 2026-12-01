"""Mail pages for the split services."""

from __future__ import annotations

import sqlite3

from starlette.requests import Request
from starlette.responses import PlainTextResponse, RedirectResponse, Response
from starlette.routing import Route

from aird.mail.actions import (
    add_calendar_copy,
    begin_backup,
    confirm_reset,
    library_for,
    remove_calendar_copy,
    request_reset,
    verify_backup,
)
from aird.mail.calendar import feed_ics
from aird.mail.profile import profile_context
from aird.mail.settings import support_address
from aird.mail import store
from aird.ms.ctx import check_xsrf_token
from aird.ms.render import render_html
from aird.ms.routers._helpers import db_conn, is_admin_user, require_user
from aird.utils.util import is_feature_enabled


def _on() -> bool:
    return is_feature_enabled("aird_mail", True)


def _sqlite(request: Request):
    conn = db_conn(request)
    return conn if isinstance(conn, sqlite3.Connection) else None


async def help_page(request: Request):
    if not _on():
        return PlainTextResponse("Not found", status_code=404)
    return render_html(
        request,
        "help.html",
        mail=profile_context(None, ""),
        support=support_address(),
    )


async def reset_get(request: Request):
    if not _on():
        return PlainTextResponse("Not found", status_code=404)
    return render_html(request, "reset_password.html", notice="", error="")


async def reset_post(request: Request):
    if not _on():
        return PlainTextResponse("Not found", status_code=404)
    form = await request.form()
    check_xsrf_token(request, form.get("_xsrf"))
    conn = _sqlite(request)
    if conn is None:
        return render_html(
            request, "reset_password.html", notice="", error="Password reset is unavailable."
        )
    username = str(form.get("username") or "")
    if str(form.get("action") or "") == "confirm":
        error = confirm_reset(conn, username, str(form.get("code") or ""), str(form.get("password") or ""))
        notice = "" if error else "Password updated. You can sign in."
        return render_html(request, "reset_password.html", notice=notice, error=error or "")
    return render_html(
        request,
        "reset_password.html",
        notice=request_reset(conn, username),
        error="",
    )


async def calendar_feed(request: Request):
    if not _on():
        return PlainTextResponse("Not found", status_code=404)
    conn = _sqlite(request)
    token = str(request.path_params.get("token") or "")
    if token.endswith(".ics"):
        token = token[: -len(".ics")]
    if conn is None:
        return PlainTextResponse("Not found", status_code=404)
    username = store.username_for_feed(conn, token)
    if not username:
        return PlainTextResponse("Not found", status_code=404)
    body = feed_ics(conn, username)
    return Response(body, media_type="text/calendar")


async def profile_mail(request: Request):
    if not _on():
        return PlainTextResponse("Not found", status_code=404)
    user = require_user(request)
    if isinstance(user, RedirectResponse):
        return user
    form = await request.form()
    check_xsrf_token(request, form.get("_xsrf"))
    conn = _sqlite(request)
    username = str(user.get("username") or "")
    if conn is None:
        return RedirectResponse("/profile", status_code=302)
    action = str(form.get("action") or "")
    error = None
    success = None
    if action == "backup_email":
        error = begin_backup(conn, username, str(form.get("backup_email") or ""))
        success = None if error else "Code sent. Enter it to verify this backup email."
    elif action == "backup_verify":
        error = verify_backup(conn, username, str(form.get("code") or ""))
        success = None if error else "Backup email verified."
    elif action == "calendar_copy":
        error = add_calendar_copy(
            conn,
            username,
            str(form.get("label") or ""),
            str(form.get("url") or ""),
            str(form.get("auth_user") or ""),
            str(form.get("auth_secret") or ""),
        )
        success = None if error else "Calendar copy added."
    elif action == "calendar_remove":
        try:
            connection_id = int(form.get("id") or 0)
        except ValueError:
            connection_id = 0
        remove_calendar_copy(conn, username, connection_id)
        success = "Calendar copy removed."
    else:
        error = "Unknown request."
    from aird.plugins.access import user_facing_plugins

    return render_html(
        request,
        "profile.html",
        user=user,
        error=error,
        success=success,
        ldap_enabled=False,
        quota={"quota_bytes": None, "used_bytes": 0},
        shared_with_me=[],
        passkeys=[],
        user_plugins=user_facing_plugins(username, conn),
        account_email="",
        mail=profile_context(conn, username),
    )


async def library_page(request: Request):
    if not _on():
        return PlainTextResponse("Not found", status_code=404)
    user = require_user(request)
    if isinstance(user, RedirectResponse):
        return user
    viewer = str(user.get("username") or "")
    owner = viewer
    admin = is_admin_user(user)
    if admin:
        requested = (request.query_params.get("user") or "").strip()
        if requested:
            owner = requested
    conn = _sqlite(request)
    people = []
    if admin and conn is not None:
        try:
            people = [
                str(row[0])
                for row in conn.execute(
                    "SELECT username FROM users WHERE active = 1 ORDER BY username"
                ).fetchall()
                if row and row[0]
            ]
        except Exception:
            people = []
    return render_html(
        request,
        "library.html",
        library=library_for(conn, owner, viewer, admin),
        people=people,
        viewer=viewer,
    )


public_routes = [
    Route("/help", help_page, methods=["GET"]),
    Route("/reset-password", reset_get, methods=["GET"]),
    Route("/reset-password", reset_post, methods=["POST"]),
    Route("/calendar/feed/{token}", calendar_feed, methods=["GET"]),
]

account_routes = [
    Route("/profile/mail", profile_mail, methods=["POST"]),
]

library_routes = [
    Route("/library", library_page, methods=["GET"]),
]
