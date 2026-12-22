"""End-to-end encryption, the server half: keys, devices, the key log, spaces and Encrypted storage.

The product plan is docs/e2ee-plan.md, the bytes are docs/e2ee-format.md and the
contract is docs/e2ee-api.md (§1 is this package); what was built, and how it
differs, is docs/build-notes/e2ee-built-A.md. The server only ever stores sealed or public
material. Hooks for ``aird.next.register`` and ``aird.next.jobs``:

``routes()``
    ``/api/keys/*``, ``/api/admin/keys/*``, ``/api/public/vault/*`` and ``/v/<id>``.
    Every route answers ``404 disabled`` while the ``e2ee`` flag is off (it is off by default).
``ensure_schema(conn)``
    The ``e2e_*`` tables (:mod:`aird.next.keys.schema`).
``live_areas()``
    The topic ``keys`` (:mod:`aird.next.keys.live`).
``jobs()``
    ``keys.sweep``, ``keys.inactive`` and ``keys.vacuum`` on worker 0 (:mod:`aird.next.keys.upkeep`).

What sections call (docs/e2ee-api.md §1.4)::

    from aird.next import keys
    keys.FLAG; keys.enabled(); keys.is_on(conn, username)
    keys.register_space_kind(kind, members, *, public=None)
    keys.space_state(conn, space)                 # .e2e .epoch .ready .waiting .rotate_needed
    keys.is_sealed(value); keys.require_sealed(conn, space, {field: value})   # raises keys.PlainRejected
    keys.members_changed(conn, space); keys.forget_space(conn, space)
    keys.sealed_push(payload); keys.vault_rel(rel)
    keys.check_migration_rate(username)           # 429 for sections' migration PUTs (and marks the main DB for VACUUM)
    keys.mark_dirty(*stores)                      # readable words were replaced by sealed ones (aird.next.keys.vacuum)

Pass any connection to the main database (``collab_conn()`` or the app's);
whatever its ``row_factory``. Writes commit.
"""

from __future__ import annotations

from typing import Any

from aird.next.keys import vault as _vault  # noqa: F401 - registers the vault space kind
from aird.next.keys.errors import KeysError, PlainRejected
from aird.next.keys.limits import check_migration as _check_migration
from aird.next.keys.spaces import (
    SpaceState,
    forget_space,
    is_on,
    members_changed,
    register_space_kind,
    require_sealed,
    space_state,
)
from aird.next.keys.vacuum import mark_dirty
from aird.next.keys.vault import vault_rel
from aird.next.keys.verify import is_sealed, sealed_push

FLAG = "e2ee"
TOPIC = "keys"

__all__ = [
    "FLAG",
    "KeysError",
    "PlainRejected",
    "SpaceState",
    "check_migration_rate",
    "enabled",
    "ensure_schema",
    "forget_space",
    "is_on",
    "is_sealed",
    "jobs",
    "live_areas",
    "mark_dirty",
    "members_changed",
    "register_space_kind",
    "require_sealed",
    "routes",
    "sealed_push",
    "space_state",
    "vault_rel",
]


def enabled() -> bool:
    """Whether the ``e2ee`` flag is on right now."""
    from aird.next import flags

    return flags.enabled(FLAG)


def check_migration_rate(username: str) -> None:
    """429 ``rate_limited`` for a section's migration PUT (per person, then everyone together).

    A PUT that gets through is about to replace readable rows with sealed ones,
    so the main database is marked for the nightly VACUUM (:func:`mark_dirty`).
    """
    _check_migration(username)
    mark_dirty()


def routes() -> list[Any]:
    from aird.next.keys.handlers import routes as keys_routes

    return keys_routes()


def ensure_schema(conn: Any) -> None:
    from aird.next.keys import alerts
    from aird.next.keys.schema import ensure_schema as create

    create(conn)
    alerts.teach_feed()


def live_areas() -> list[Any]:
    from aird.next.keys.live import area

    return [area()]


def jobs() -> list[Any]:
    from aird.next.keys.upkeep import jobs as keys_jobs

    return keys_jobs()
