"""No double bookings when many guests race for one host's time: across processes, threads and requests."""

from __future__ import annotations

import asyncio
import multiprocessing
import queue
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest

from aird.next.booking import service
from aird.next.booking.service import BookingError
from tests.next.booking import fakes, workers
from tests.next.booking.support import make_page, make_type

THU_0900 = "2026-12-10T03:30:00Z"
THU_0915 = "2026-12-10T03:45:00Z"


@pytest.fixture
def racing(world, conn):
    page = make_page(conn)
    make_type(conn, page["id"], slotStepMinutes=15)
    world.calendar.delay = 0.05  # every guest reads free/busy before anyone holds the time
    return world


def held(conn) -> list[tuple[str, str]]:
    return [
        tuple(row)
        for row in conn.execute(
            "SELECT starts_at, state FROM booking_bookings WHERE state IN ('holding','unconfirmed','confirmed')"
        )
    ]


def test_forked_workers_cannot_double_book(racing, conn, booking_db):
    context = multiprocessing.get_context("spawn")
    starts = [THU_0900, THU_0915] * 3  # every pair overlaps
    barrier = context.Barrier(len(starts))
    results = context.Queue()
    processes = [
        context.Process(
            target=workers.book_once,
            args=(booking_db, start, f"racer{n}@guest.example", f"198.51.100.{n + 1}", barrier, results),
        )
        for n, start in enumerate(starts)
    ]
    for process in processes:
        process.start()
    outcomes = []
    try:
        for _ in processes:
            outcomes.append(results.get(timeout=120))
    except queue.Empty:
        pytest.fail(f"workers did not answer: {outcomes}")
    finally:
        for process in processes:
            process.join(timeout=30)
            if process.is_alive():
                process.kill()
    statuses = sorted(status for _, status, _ in outcomes)
    assert statuses == [201] + [409] * (len(starts) - 1), outcomes
    assert all(detail == "slot_taken" for _, status, detail in outcomes if status == 409), outcomes
    assert len(held(conn)) == 1


def test_threads_cannot_double_book(racing, conn):
    starts = [THU_0900, THU_0915] * 4

    def attempt(n_start):
        n, start = n_start
        form = {"start": start, "name": "Racer", "email": f"racer{n}@guest.example", "timeZone": "UTC"}
        try:
            return asyncio.run(service.book("ana", "intro", form, ip=f"198.51.100.{n + 1}"))[0]
        except BookingError as exc:
            return exc.status

    with ThreadPoolExecutor(max_workers=len(starts)) as pool:
        statuses = sorted(pool.map(attempt, enumerate(starts)))
    assert statuses == [201] + [409] * (len(starts) - 1)
    assert len(held(conn)) == 1


async def test_concurrent_requests_in_one_worker(racing, conn):
    starts = [THU_0900, THU_0915] * 4

    async def attempt(n, start):
        form = {"start": start, "name": "Racer", "email": f"racer{n}@guest.example", "timeZone": "UTC"}
        try:
            return (await service.book("ana", "intro", form, ip=f"198.51.100.{n + 1}"))[0]
        except BookingError as exc:
            return exc.status

    statuses = sorted(await asyncio.gather(*(attempt(n, start) for n, start in enumerate(starts))))
    assert statuses == [201] + [409] * (len(starts) - 1)
    assert len(held(conn)) == 1
    assert len(racing.calendar.events) == 1 and racing.mailer.kinds() == ["guest.booked", "host.booked"]


async def test_reschedules_racing_for_one_time(racing, conn):
    tokens = []
    for n, start in enumerate(("2026-12-10T05:30:00Z", "2026-12-10T06:30:00Z", "2026-12-10T07:30:00Z")):
        _, view = await service.book("ana", "intro", {"start": start, "name": "G", "email": f"g{n}@guest.example", "timeZone": "UTC"}, ip=f"203.0.113.{n}")
        tokens.append(view["manageUrl"].rsplit("/", 1)[-1])

    async def move(token):
        try:
            await service.reschedule(token, {"start": THU_0900}, ip="203.0.113.50")
            return 200
        except BookingError as exc:
            return exc.status

    statuses = sorted(await asyncio.gather(*(move(token) for token in tokens)))
    assert statuses == [200, 409, 409]
    starts = sorted(start for start, _ in held(conn))
    assert starts.count(THU_0900) == 1 and len(starts) == 3


def test_the_write_lock_serialises_checks_and_inserts(booking_db):
    """BEGIN IMMEDIATE: a second writer waits until the first commits, then sees its row."""
    from aird.next.booking import db

    entered = threading.Event()
    release = threading.Event()
    seen: list[int] = []

    def first():
        with db.session() as conn, db.write(conn):
            conn.execute("INSERT INTO booking_rate (bucket, window_s, window_start, count) VALUES ('lock', 1, 0, 1)")
            entered.set()
            release.wait(10)

    def second():
        entered.wait(10)
        with db.session() as conn, db.write(conn):
            seen.append(conn.execute("SELECT COUNT(*) FROM booking_rate WHERE bucket = 'lock'").fetchone()[0])

    one, two = threading.Thread(target=first), threading.Thread(target=second)
    one.start()
    two.start()
    entered.wait(10)
    two.join(0.3)
    assert two.is_alive() and seen == []  # still waiting for the lock
    release.set()
    one.join(10)
    two.join(10)
    assert seen == [1]
