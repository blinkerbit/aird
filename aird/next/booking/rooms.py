"""Aird Meet rooms for booked meetings.

A booking whose location is Aird Meet gets a private, scheduled room owned by
the host (``meet_db.create_meet`` with ``starts_at``/``ends_at``, kind
``booking``): it works until 6 hours after the booked end, however far ahead
the booking is, and it moves with a reschedule. Its slug is random, never the guest's name.
"""

from __future__ import annotations

import logging
import secrets
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Room:
    id: str
    slug: str

    def join_path(self) -> str:
        return f"/meet/{self.slug}"


class Rooms(Protocol):
    def create(self, host: str, title: str, start: datetime, end: datetime) -> Room | None: ...

    def move(self, host: str, room_id: str, start: datetime, end: datetime) -> None: ...

    def end(self, host: str, room_id: str) -> None: ...


class MeetRooms:
    """:class:`Rooms` on ``aird.plugins.collab.meet_db``. Returns None when Meet is off for the host."""

    def available(self, host: str) -> bool:
        try:
            from aird.plugins.access import PLUGIN_MEET, user_may_use_plugin
            from aird.plugins.meet import is_meet_enabled
            from aird.next.booking import db

            if not is_meet_enabled():
                return False
            with db.session() as conn:
                return bool(user_may_use_plugin(PLUGIN_MEET, host, conn))
        except Exception:
            logger.warning("could not tell whether Meet is available for a booking host", exc_info=True)
            return False

    def create(self, host: str, title: str, start: datetime, end: datetime) -> Room | None:
        if not self.available(host):
            return None
        from aird.plugins.collab import meet_db
        from aird.plugins.collab.schema import collab_conn

        conn = collab_conn()
        if conn is None:
            return None
        try:
            made = meet_db.create_meet(
                conn,
                organizer=host,
                title=title,
                visibility="private",
                participants=[],
                slug=f"booked-{secrets.token_hex(5)}",
                starts_at=start,
                ends_at=end,
                kind="booking",
            )
        finally:
            conn.close()
        if not made.get("id"):
            return None
        return Room(str(made["id"]), str(made["slug"]))

    def move(self, host: str, room_id: str, start: datetime, end: datetime) -> None:
        from aird.plugins.collab import meet_db
        from aird.plugins.collab.schema import collab_conn

        conn = collab_conn()
        if conn is None:
            return
        try:
            meet_db.schedule_meet(conn, room_id, host, starts_at=start, ends_at=end)
        finally:
            conn.close()

    def end(self, host: str, room_id: str) -> None:
        from aird.plugins.collab import meet_db
        from aird.plugins.collab.schema import collab_conn

        conn = collab_conn()
        if conn is None:
            return
        try:
            meet_db.end_meet(conn, room_id, host)
        finally:
            conn.close()
