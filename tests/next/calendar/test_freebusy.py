"""Free/busy for scheduling (aird/next/calendar/freebusy.py): busy blocks only, each person read as themselves."""

from __future__ import annotations

import json
import logging
import os
import shutil
import sqlite3
import tempfile
import threading
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest import mock

import fastjsonschema
import pytest
import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import contracts, flags
from aird.next.calendar import freebusy, routes
from aird.next.calendar.busy import BusyReader, BusyTime
from aird.next.calendar.jmap import PersonJmap
from aird.next.core.http import ApiError
from aird.plugins.access import PLUGIN_CALENDAR, set_assignment
from tests.next.calendar.fakes import BASE, FakeStalwart, http_error, prepare_database

FREE_BUSY = fastjsonschema.compile(contracts.definition("FreeBusy"))
FROM, TO = "2026-12-14T00:00:00Z", "2026-12-21T00:00:00Z"
SECRETS = ("Secret title", "Room 4", "boss@example.com", "uid-secret", "Ben's secret")
BOSS = {"calendarAddress": "mailto:boss@example.com", "roles": {"owner": True}}
MAIL_SECRET = {"AIRD_MAIL_SECRET": "freebusy-tests-only-0123456789"}  # seals the mailboxes' app passwords


def at(day: int, hour: int, minute: int = 0) -> datetime:
    return datetime(2026, 12, day, hour, minute, tzinfo=UTC)


def block(start: str, end: str) -> dict:
    return {"start": start, "end": end}


class People:
    """Stalwart for several people: each mailbox address reaches its own fake account."""

    def __init__(self, fakes: dict[str, FakeStalwart]) -> None:
        self.fakes = fakes

    def _fake(self, address: str) -> FakeStalwart:
        return next(fake for fake in self.fakes.values() if fake.address == address)

    def jmap_session(self, address, secret):
        return self._fake(address).jmap_session(address, secret)

    def jmap_user(self, address, secret, using, calls, *, api=None):
        return self._fake(address).jmap_user(address, secret, using, calls, api=api)

    def jmap(self) -> PersonJmap:
        def credentials(who):
            fake = self.fakes.get(who)
            return (fake.address, fake.secret) if fake else None

        return PersonJmap(credentials=credentials, base_url=lambda: BASE, client_factory=lambda url: self)


def ana_week(fake: FakeStalwart) -> None:
    utc = {"timeZone": "Etc/UTC"}
    fake.add_event(uid="uid-secret", title="Secret title", locations={"l": {"name": "Room 4"}},
                   start="2026-12-14T09:00:00", duration="PT1H", **utc)  # fmt: skip
    fake.add_event(uid="m2", start="2026-12-14T10:00:00", duration="PT1H", **utc)  # touches the one before
    fake.add_event(uid="m3", start="2026-12-14T10:30:00", duration="PT90M", **utc)  # overlaps: one block 09:00-12:00
    fake.add_event(uid="night", start="2026-12-13T23:00:00", duration="PT2H", **utc)  # clipped to the range
    fake.add_event(uid="free", start="2026-12-15T09:00:00", duration="PT1H", freeBusyStatus="free", **utc)
    fake.add_event(uid="gone", start="2026-12-15T11:00:00", duration="PT1H", status="cancelled", **utc)
    me = {"calendarAddress": "mailto:ana@aird.example"}
    fake.add_event(uid="no", start="2026-12-15T13:00:00", duration="PT1H", organizerCalendarAddress="mailto:boss@example.com",
                   participants={"o": BOSS, "a": {**me, "participationStatus": "declined"}}, **utc)  # fmt: skip
    fake.add_event(uid="maybe", start="2026-12-16T13:00:00", duration="PT1H", organizerCalendarAddress="mailto:boss@example.com",
                   participants={"o": BOSS, "a": {**me, "participationStatus": "needs-action"}}, **utc)  # fmt: skip
    fake.add_event(uid="weekly", start="2026-11-02T15:00:00", timeZone="Europe/London", duration="PT1H",
                   recurrenceRule={"frequency": "weekly"})  # fmt: skip


ANA = [
    block("2026-12-14T00:00:00Z", "2026-12-14T01:00:00Z"),
    block("2026-12-14T09:00:00Z", "2026-12-14T12:00:00Z"),
    block("2026-12-14T15:00:00Z", "2026-12-14T16:00:00Z"),
    block("2026-12-16T13:00:00Z", "2026-12-16T14:00:00Z"),
]


def make_people(path: str) -> None:
    from aird.db.users import create_user, update_user
    from aird.mail.store import save_mailbox

    conn = sqlite3.connect(path)
    for name in ("ana", "ben", "cleo", "dev", "eve", "fay"):
        user = create_user(conn, name, f"pw-{name}-123456")
        if name == "fay":
            update_user(conn, user["id"], active=0)
    for name, address in (("ana", "ana@aird.example"), ("ben", "ben.kumar@aird.example"), ("cleo", "cleo@aird.example"),
                          ("dev", "dev@aird.example"), ("fay", "fay@aird.example")):  # fmt: skip
        save_mailbox(conn, name, address, f"sw-{name}", f"secret-{name}")
    set_assignment(conn, PLUGIN_CALENDAR, "users", ["ana", "ben", "dev", "eve", "fay"])  # cleo may not use the calendar
    conn.commit()
    conn.close()


def make_fakes() -> dict[str, FakeStalwart]:
    fakes = {
        name: FakeStalwart(address=address, secret=f"secret-{name}", account=f"acct-{name}")
        for name, address in (("ana", "ana@aird.example"), ("ben", "ben.kumar@aird.example"), ("dev", "dev@aird.example"),
                              ("fay", "fay@aird.example"), ("cleo", "cleo@aird.example"))  # fmt: skip
    }
    ana_week(fakes["ana"])
    fakes["ben"].add_event(uid="b1", title="Ben's secret", start="2026-12-17T08:00:00", timeZone="Etc/UTC", duration="PT30M")
    for name in ("cleo", "fay"):
        fakes[name].add_event(uid=f"{name}1", start="2026-12-17T08:00:00", timeZone="Etc/UTC", duration="PT30M")
    return fakes


@pytest.fixture
def world(tmp_path, monkeypatch):
    for name, value in MAIL_SECRET.items():
        monkeypatch.setenv(name, value)
    path = str(tmp_path / "aird.sqlite3")
    prepare_database(path)
    make_people(path)
    monkeypatch.setattr(constants, "DB_PATH", path)
    fakes = make_fakes()
    reader = BusyReader(People(fakes).jmap())
    reads: list[str] = []
    real = reader.busy_times

    def counted(person, start, end, **kwargs):
        reads.append(person)
        return real(person, start, end, **kwargs)

    reader.busy_times = counted
    now, wall = [1000.0], [1_800_000_000.0]
    freebusy.use(reader=reader, clock=lambda: now[0], wall=lambda: wall[0])
    yield SimpleNamespace(fakes=fakes, reads=reads, now=now, wall=wall)
    freebusy.use()


async def ask(*people: str, start: str = FROM, end: str = TO, asker: str = "ana") -> dict:
    reply = await freebusy.answer(asker, list(people), start, end)
    FREE_BUSY(reply)
    return reply


# ------------------------------------------------------------------ what counts


async def test_busy_blocks_only_merged_clipped_and_sorted(world):
    reply = await ask("ana")
    assert reply == {"from": FROM, "to": TO, "people": {"ana": {"status": "ok", "busy": ANA}}}


async def test_nothing_about_the_events_reaches_the_reply_or_the_logs(world, caplog):
    world.fakes["dev"].fail_next = [http_error(401)]
    with caplog.at_level(logging.DEBUG):
        reply = await ask("ana", "ben.kumar@aird.example", "dev")
    text = json.dumps(reply) + caplog.text
    assert not [secret for secret in SECRETS if secret in text]
    assert reply["people"]["ben.kumar@aird.example"]["busy"] == [block("2026-12-17T08:00:00Z", "2026-12-17T08:30:00Z")]


async def test_people_are_keyed_as_asked(world):
    reply = await freebusy.answer("ben", [" ana , Ben.Kumar@Aird.Example", "ana,"], FROM, TO)
    FREE_BUSY(reply)
    assert list(reply["people"]) == ["ana", "Ben.Kumar@Aird.Example"]
    assert reply["people"]["ana"]["busy"] == ANA and reply["people"]["Ben.Kumar@Aird.Example"]["status"] == "ok"
    assert world.reads.count("ana") == 1  # asked twice, read once


async def test_everyone_who_cannot_be_read_gets_the_same_answer(world):
    world.fakes["dev"].fail_next = [http_error(401)]  # their calendar cannot be read just now
    asked = ["cleo", "eve", "fay", "nobody", "nobody@aird.example", "dev", "cleo@aird.example"]
    reply = await ask("ana", *asked)
    assert {entry: reply["people"][entry] for entry in asked} == {entry: {"status": "unavailable", "busy": []} for entry in asked}
    assert reply["people"]["ana"]["status"] == "ok"
    assert set(world.reads) == {"ana", "dev"}  # no calendar plugin, no mailbox, not active, nobody: never read


# ------------------------------------------------------------------ the question


@pytest.mark.parametrize(
    ("people", "start", "end", "detail"),
    [
        ([], FROM, TO, "bad_people"),
        ([" , ,"], FROM, TO, "bad_people"),
        (["a" * 255], FROM, TO, "bad_people"),
        (["ana\x00"], FROM, TO, "bad_people"),
        ([",".join(f"p{n}" for n in range(21))], FROM, TO, "too_many_people"),
        (["ana"], None, TO, "bad_from"),
        (["ana"], "2026-12-14", TO, "bad_from"),
        (["ana"], "2026-12-14T00:00:00+05:30", TO, "bad_from"),
        (["ana"], "2026-13-01T00:00:00Z", TO, "bad_from"),
        (["ana"], "２０２６-12-14T00:00:00Z", TO, "bad_from"),
        (["ana"], FROM, "2026-12-14T24:00:00Z", "bad_to"),
        (["ana"], FROM, FROM, "bad_range"),
        (["ana"], TO, FROM, "bad_range"),
        (["ana"], FROM, "2027-01-25T00:00:01Z", "range_too_long"),
    ],
)
def test_bad_questions(people, start, end, detail):
    with pytest.raises(ApiError) as info:
        freebusy.parse(people, start, end)
    assert (info.value.status_code, info.value.code, info.value.detail) == (400, "bad_request", detail)


def test_good_questions():
    ask = freebusy.parse(["ana,ben", "ana", ",".join(f"p{n}" for n in range(18))], FROM, "2027-01-25T00:00:00Z")  # 42 days
    assert len(ask.entries) == 20 and ask.entries[:3] == ("ana", "ben", "p0")
    assert (ask.start, ask.end) == (at(14, 0), datetime(2027, 1, 25, tzinfo=UTC))


# ------------------------------------------------------------------ blocks


def test_blocks_round_outwards_to_whole_seconds():
    found = [BusyTime(at(14, 9).replace(microsecond=500_000), at(14, 10).replace(microsecond=1)),
             BusyTime(at(14, 10, 0).replace(second=1), at(14, 11))]  # fmt: skip
    assert freebusy.blocks_of(found, at(14, 0), at(15, 0)) == [(at(14, 9), at(14, 11))]  # 10:00:01 now touches


def test_too_many_blocks_never_turn_busy_time_free(monkeypatch):
    monkeypatch.setattr(freebusy, "MAX_BLOCKS", 3)
    found = [BusyTime(at(14, hour), at(14, hour, 30)) for hour in (9, 11, 13, 15, 17)]
    assert freebusy.blocks_of(found, at(14, 0), at(15, 0)) == [(at(14, 9), at(14, 9, 30)), (at(14, 11), at(14, 11, 30)),
                                                                (at(14, 13), at(14, 17, 30))]  # fmt: skip


# ------------------------------------------------------------------ load


async def test_answers_are_kept_a_minute_and_failures_fifteen_seconds(world):
    world.fakes["dev"].fail_next = [http_error(401)]
    await ask("ana", "dev")
    await ask("ana", "dev")
    assert sorted(world.reads) == ["ana", "dev"]
    world.now[0] += freebusy.FAILED_CACHE_S + 1
    reply = await ask("ana", "dev")
    assert sorted(world.reads) == ["ana", "dev", "dev"] and reply["people"]["dev"] == {"status": "ok", "busy": []}
    world.now[0] += freebusy.CACHE_S
    await ask("ana", "dev")
    assert sorted(world.reads) == ["ana", "ana", "dev", "dev", "dev"]
    await ask("ana", start="2026-12-15T00:00:00Z")  # another range: another answer
    assert world.reads.count("ana") == 3


async def test_people_are_read_a_few_at_a_time(world, monkeypatch):
    active, most = [0], [0]
    lock = threading.Lock()
    real = freebusy.person_blocks

    def watched(*args):
        with lock:
            active[0] += 1
            most[0] = max(most[0], active[0])
        try:
            threading.Event().wait(0.02)
            return real(*args)
        finally:
            with lock:
                active[0] -= 1

    monkeypatch.setattr(freebusy, "person_blocks", watched)
    for name in ("gil", "hal", "ida", "jo", "kim", "lou"):
        world.fakes[name] = FakeStalwart(address=f"{name}@aird.example", secret=f"secret-{name}", account=f"acct-{name}")
    with mock.patch.object(freebusy, "_resolve_all", lambda entries: {entry: entry for entry in entries}):
        reply = await ask("ana", "ben", "gil", "hal", "ida", "jo", "kim", "lou")
    assert all(person["status"] == "ok" for person in reply["people"].values())
    assert 1 < most[0] <= freebusy.AT_ONCE


async def test_each_asker_is_limited(world, monkeypatch):
    monkeypatch.setattr(freebusy, "ASK_LIMIT", (2, 60))
    world.wall[0] = 1_800_000_010.0
    await ask("ana")
    await ask("ana")
    with pytest.raises(ApiError) as info:
        await ask("ana")
    assert (info.value.status_code, info.value.code, info.value.retry_after) == (429, "rate_limited", 50)
    await ask("ana", asker="ben")  # another asker has their own allowance
    world.wall[0] += 50
    await ask("ana")


def test_the_plugin_is_the_calendar():
    assert freebusy.PLUGIN == PLUGIN_CALENDAR


# ------------------------------------------------------------------ over HTTP


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class FreeBusyHttpTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-freebusy-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.path = os.path.join(self.tmp, "aird.sqlite3")
        self.flags_on = {flags.CALENDAR_FREEBUSY}
        for patcher in (
            mock.patch.dict(os.environ, MAIL_SECRET),
            mock.patch.object(constants, "DB_PATH", self.path),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        prepare_database(self.path)
        make_people(self.path)
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(self.db.close)
        freebusy.use(reader=BusyReader(People(make_fakes()).jmap()))
        self.addCleanup(freebusy.use)
        super().setUp()

    def get_app(self):
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {}), *rest) for pattern, handler, *rest in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def get(self, query: str, *, user: str | None = "ana"):
        headers = {"Accept": "application/json", **({"X-Test-User": user} if user else {})}
        response = self.fetch(f"/api/calendar/freebusy?{query}", headers=headers, raise_error=False)
        return response, json.loads(response.body) if response.body else None

    def test_the_answer(self):
        response, data = self.get(f"people=ana,cleo&from={FROM}&to={TO}")
        assert response.code == 200 and response.headers["Cache-Control"] == "no-store"
        FREE_BUSY(data)
        assert data["people"] == {"ana": {"status": "ok", "busy": ANA}, "cleo": {"status": "unavailable", "busy": []}}

    def test_who_may_ask(self):
        response, data = self.get(f"people=ana&from={FROM}&to={TO}", user=None)
        assert response.code == 401 and data == {"error": "auth_required"}
        response, data = self.get(f"people=ana&from={FROM}&to={TO}", user="cleo")
        assert response.code == 403 and data == {"error": "forbidden", "detail": "plugin_not_allowed"}
        self.flags_on.clear()
        response, data = self.get(f"people=ana&from={FROM}&to={TO}")
        assert response.code == 404 and data == {"error": "disabled"}

    def test_bad_input(self):
        response, data = self.get(f"people=ana&from={FROM}")
        assert response.code == 400 and data == {"error": "bad_request", "detail": "bad_to"}
        response, data = self.get("people=ana&from=2026-12-14T00:00:00Z&to=2027-02-14T00:00:00Z")
        assert response.code == 400 and data == {"error": "bad_request", "detail": "range_too_long"}
