"""Health of the aird/next packages, shown on the old admin page.

A package may define ``health(conn) -> dict``: JSON-safe, never a secret. The
mail package's follows ``MailHealth``. :func:`reports` collects them, isolating
failures, and :func:`admin_panel` renders them for ``admin.html``. Accounts in
mail's ``flaggedAccounts`` that have not recovered get a Repair button
(``POST /api/mail/health/repair``). The new web app's admin section will show
the same reports in its own way. Owned by the foundation session.
"""

from __future__ import annotations

import html
import logging
import sqlite3
from datetime import datetime, timezone
from typing import Any

from aird.next import register

logger = logging.getLogger(__name__)

MAX_DEPTH = 4
MAX_ROWS = 50
MAX_TEXT = 300
#: Package -> (its list of flagged people, the endpoint that repairs one).
REPAIR = {"mail": ("flaggedAccounts", "/api/mail/health/repair")}
_MUTED = '<span class="text-base-content/50">{}</span>'


def reports(conn: sqlite3.Connection | None) -> list[tuple[str, dict[str, Any]]]:
    """``(package, report)`` for every package with a ``health`` hook."""
    out: list[tuple[str, dict[str, Any]]] = []
    for module in register.discover():
        # Not a package's submodule that happens to be called health (core's is this file).
        hook = getattr(module, "health", None)
        if not callable(hook):
            continue
        name = register.package_name(module)
        try:
            data = hook(conn)
        except Exception:
            logger.exception("aird.next.%s: health() failed", name)
            data = {"error": "health() failed; see the server log"}
        out.append((name, data if isinstance(data, dict) else {"value": data}))
    return out


def _is_time(key: str, value: Any) -> bool:
    # Epoch seconds under "at", "since" or "...At"; small numbers are counters.
    return (key in ("at", "since") or key.endswith("At")) and isinstance(value, (int, float)) and value > 10**8


def _time(value: float) -> str:
    moment = datetime.fromtimestamp(value, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    return f'<time datetime="{int(value)}">{moment}</time>'


def _text(value: str) -> str:
    return html.escape(value if len(value) <= MAX_TEXT else value[:MAX_TEXT] + "…")


def _value(key: str, value: Any, depth: int, repair: str | None = None) -> str:
    if value is None:
        return _MUTED.format("—")
    if isinstance(value, bool):
        return '<span class="badge badge-success badge-sm">on</span>' if value else '<span class="badge badge-ghost badge-sm">off</span>'
    if _is_time(key, value):
        return _time(value)
    if isinstance(value, (int, float)):
        return html.escape(str(value))
    if isinstance(value, str):
        return _text(value)
    if depth >= MAX_DEPTH:
        return _MUTED.format("…")
    if isinstance(value, dict):
        return _mapping(value, depth + 1)
    if isinstance(value, list):
        return _sequence(value, depth + 1, repair)
    return _text(repr(value))


def _mapping(data: dict[str, Any], depth: int, repair_field: tuple[str, str] | None = None) -> str:
    if not data:
        return _MUTED.format("none")
    rows = []
    for key, value in data.items():
        name = str(key)
        repair = repair_field[1] if repair_field and name == repair_field[0] else None
        rows.append(f'<dt class="font-medium">{html.escape(name)}</dt><dd class="min-w-0">{_value(name, value, depth, repair)}</dd>')
    return f'<dl class="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1">{"".join(rows)}</dl>'


def _repair_button(endpoint: str, username: str) -> str:
    who = html.escape(username, quote=True)
    return (
        f'<button type="button" class="btn btn-xs btn-outline" data-next-repair="{html.escape(endpoint, quote=True)}" '
        f'data-username="{who}" title="Give {who} a new service password">Repair</button>'
        '<span class="text-xs ml-2" aria-live="polite"></span>'
    )


def _sequence(items: list[Any], depth: int, repair: str | None = None) -> str:
    if not items:
        return _MUTED.format("none")
    if not all(isinstance(item, dict) for item in items):
        return ", ".join(_value("", item, depth) for item in items[:MAX_ROWS])
    columns: list[str] = []
    for item in items[:MAX_ROWS]:
        columns.extend(str(key) for key in item if str(key) not in columns)
    head = "".join(f"<th>{html.escape(name)}</th>" for name in columns)
    if repair:
        head += "<th></th>"
    body = []
    for item in items[:MAX_ROWS]:
        cells = "".join(f"<td>{_value(name, item.get(name), depth)}</td>" for name in columns)
        if repair:
            username = item.get("username")
            wants = isinstance(username, str) and username and item.get("recoveredAt") is None
            cells += f"<td>{_repair_button(repair, username) if wants else ''}</td>"
        body.append(f"<tr>{cells}</tr>")
    more = len(items) - MAX_ROWS
    tail = f'<p class="text-xs text-base-content/60 mt-1">and {more} more</p>' if more > 0 else ""
    return (
        f'<div class="overflow-x-auto"><table class="table table-xs"><thead><tr>{head}</tr></thead>'
        f'<tbody>{"".join(body)}</tbody></table></div>{tail}'
    )


def render(found: list[tuple[str, dict[str, Any]]]) -> str:
    """The admin page's card for *found*; empty when no package reports."""
    if not found:
        return ""
    sections = []
    for name, data in found:
        body = _mapping(data, 0, REPAIR.get(name))
        sections.append(
            '<details class="collapse collapse-arrow border border-base-300 rounded-lg" open>'
            f'<summary class="collapse-title text-sm font-medium">{html.escape(name.capitalize())}</summary>'
            f'<div class="collapse-content text-sm overflow-x-auto">{body}</div></details>'
        )
    return (
        '<div class="card bg-base-100 shadow-sm border border-base-300 aird-admin-card" id="next-health">'
        '<div class="card-body"><h2 class="card-title text-base">New web app health</h2>'
        '<p class="text-sm text-base-content/70 mt-1">What the new server parts report, as of this page load. '
        "Request counters are for the worker that served this page.</p>"
        f'<div class="space-y-3 mt-3">{"".join(sections)}</div></div></div>'
    )


def admin_panel(handler: Any) -> str:
    """For ``admin.html``: never raises, so the admin page always renders."""
    try:
        return render(reports(getattr(handler, "db_conn", None)))
    except Exception:
        logger.exception("new web app health panel failed")
        return ""
