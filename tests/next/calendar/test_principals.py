"""Who a calendar can be shared with (aird/next/calendar/principals.py): Aird's people with a mailbox, no admin token."""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
import tempfile
from unittest import mock

import pytest
import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags
from aird.next.calendar import principals, routes
from aird.next.core.http import ApiError
from aird.plugins.access import PLUGIN_CALENDAR, set_assignment
from tests.next.calendar.fakes import check_wire, prepare_database

# username: (display name, mailbox address or None, principal id, active)
PEOPLE = {
    "ana": ("Ana Rao", "ana@aird.example", "c", True),
    "anand": ("", "anand@aird.example", "d", True),
    "ben": ("Ben Kumar (50%)", "b.kumar@aird.example", "e", True),
    "cleo": ("Cleo", "cleo@aird.example", "f", False),  # left: not active
    "dev": ("Dev", "dev@aird.example", "", True),  # the mail server has no account for this mailbox
    "eve": ("Eve Ana", None, "", True),  # no mailbox
}
ANA = {"id": "c", "username": "ana", "name": "Ana Rao", "address": "ana@aird.example"}
ANAND = {"id": "d", "username": "anand", "name": "anand", "address": "anand@aird.example"}
BEN = {"id": "e", "username": "ben", "name": "Ben Kumar (50%)", "address": "b.kumar@aird.example"}


def make_people(path: str, extra: int = 0) -> None:
    from aird.db.users import create_user, update_user
    from aird.mail.store import save_mailbox

    conn = sqlite3.connect(path)
    for name, (shown, address, principal, active) in PEOPLE.items():
        user = create_user(conn, name, f"pw-{name}-123456")
        update_user(conn, user["id"], display_name=shown, active=1 if active else 0)
        if address:
            save_mailbox(conn, name, address, principal)
    for n in range(1, extra + 1):
        create_user(conn, f"zed{n:02}", f"pw-zed{n:02}-123456")
        save_mailbox(conn, f"zed{n:02}", f"zed{n:02}@aird.example", f"z{n:02}")
    set_assignment(conn, PLUGIN_CALENDAR, "users", ["ana", "ben"])  # anand may not use the calendar
    conn.commit()
    conn.close()


@pytest.fixture(scope="module")
def people_db(tmp_path_factory):
    """One database for the module: these tests only read it (hashing 31 passwords per test is slow)."""
    path = str(tmp_path_factory.mktemp("principals") / "aird.sqlite3")
    prepare_database(path)
    make_people(path, extra=25)
    return path


@pytest.fixture
def people(people_db, monkeypatch):
    monkeypatch.setattr(constants, "DB_PATH", people_db)
    return people_db


def found(**ask) -> list[dict]:
    return check_wire("CalendarPrincipalList", principals.find(**ask))["principals"]


def test_search_matches_username_display_name_and_address(people):
    assert found(q="ana") == [ANA, ANAND]  # eve's display name matches too, but she has no mailbox
    assert found(q="Kumar") == [BEN]
    assert found(q="B.KUMAR@") == [BEN]
    assert [p["username"] for p in found(q="aird.example")][:4] == ["ana", "anand", "ben", "zed01"]


def test_only_active_people_whose_mailbox_is_on_the_mail_server(people):
    assert found(q="cleo") == []
    assert found(q="dev") == []
    assert found(q="eve") == []


def test_search_follows_the_directory_search_limits(people):
    assert found(q="a") == [] and found(q="  a  ") == []
    assert found(q="a" * 129) == []
    assert found(q="") == [] and found() == []
    zeds = found(q="zed")
    assert len(zeds) == principals.MAX_RESULTS == 20
    assert [p["username"] for p in zeds] == [f"zed{n:02}" for n in range(1, 21)]


def test_wildcards_are_text(people):
    assert found(q="0%") == [BEN]
    assert found(q="%a") == [] and found(q="_n") == [] and found(q="\\a") == []


def test_ids_name_active_people(people):
    assert found(ids="e,c,zz,f") == [ANA, BEN]  # zz is nobody; f has left
    assert found(ids=" c , c ,") == [ANA]
    assert found(ids="c", q="ben") == [ANA]
    assert found(ids=" , ") == []


@pytest.mark.parametrize(
    ("ids", "detail"),
    [("c/d", "bad_ids"), ("a b", "bad_ids"), ("x" * 256, "bad_ids"), (",".join(f"i{n}" for n in range(21)), "too_many_ids")],
)
def test_bad_ids(people, ids, detail):
    with pytest.raises(ApiError) as caught:
        principals.find(ids=ids)
    assert (caught.value.status_code, caught.value.code, caught.value.detail) == (400, "bad_request", detail)


def test_a_server_without_mail_has_nobody(tmp_path, monkeypatch):
    path = str(tmp_path / "aird.sqlite3")
    prepare_database(path)
    monkeypatch.setattr(constants, "DB_PATH", path)
    assert found(q="ana") == [] and found(ids="c") == []


def test_no_admin_token_and_no_mail_server_call(people, monkeypatch):
    import aird.mail.stalwart as stalwart

    monkeypatch.setattr(stalwart, "client_from_env", mock.Mock(side_effect=AssertionError("no admin API")))
    assert found(q="ana") == [ANA, ANAND]


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class PrincipalsHttpTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-principals-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.path = os.path.join(self.tmp, "aird.sqlite3")
        self.flags_on = {flags.CALENDAR}
        for patcher in (
            mock.patch.object(constants, "DB_PATH", self.path),
            mock.patch.object(flags, "enabled", lambda name: name in self.flags_on),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        prepare_database(self.path)
        make_people(self.path)
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(self.db.close)
        super().setUp()

    def get_app(self):
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {}), *rest) for pattern, handler, *rest in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def get(self, query: str, *, user: str | None = "ana"):
        headers = {"Accept": "application/json", **({"X-Test-User": user} if user else {})}
        response = self.fetch(f"/api/calendar/principals?{query}", headers=headers, raise_error=False)
        return response, json.loads(response.body) if response.body else None

    def test_search_and_lookup(self):
        response, data = self.get("q=an")
        assert response.code == 200 and response.headers["Cache-Control"] == "no-store"
        assert check_wire("CalendarPrincipalList", data) == {"principals": [ANA, ANAND]}
        response, data = self.get("ids=e,c")
        assert response.code == 200 and check_wire("CalendarPrincipalList", data) == {"principals": [ANA, BEN]}

    def test_who_may_ask(self):
        response, data = self.get("q=an", user=None)
        assert response.code == 401 and data == {"error": "auth_required"}
        response, data = self.get("q=an", user="anand")
        assert response.code == 403 and data == {"error": "forbidden", "detail": "plugin_not_allowed"}
        self.flags_on.clear()
        response, data = self.get("q=an")
        assert response.code == 404 and data == {"error": "disabled"}

    def test_bad_ids(self):
        response, data = self.get("ids=c%2Fd")
        assert response.code == 400 and data == {"error": "bad_request", "detail": "bad_ids"}
