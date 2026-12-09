"""Processes for the concurrency test: each books like one forked Aird worker on the shared database."""

from __future__ import annotations

import asyncio
import os
from typing import Any


def book_once(db_path: str, start: str, email: str, ip: str, barrier: Any, results: Any) -> None:
    import aird.mail.settings as mail_settings

    mail_settings._MAIL_ENV_LOADED = True  # never read the server's own mail settings

    import aird.constants as constants
    from aird.next.booking import service
    from tests.next.booking import fakes

    os.environ["AIRD_COOKIE_SECRET"] = fakes.SECRET
    constants.DB_PATH = db_path
    # Each worker has its own view of the host's calendar, which shows none of
    # the others' bookings yet: only the database can stop a double booking.
    service.use(fakes.make_world(delay=0.05).services)
    form = {"start": start, "name": "Racer", "email": email, "timeZone": "UTC"}
    barrier.wait(timeout=60)
    try:
        status, view = asyncio.run(service.book("ana", "intro", form, ip=ip))
        results.put((email, status, view["state"]))
    except service.BookingError as exc:
        results.put((email, exc.status, exc.detail))
    except Exception as exc:  # reported to the test, which fails on it
        results.put((email, 500, repr(exc)))
