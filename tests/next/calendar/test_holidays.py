"""Public holidays (aird/next/calendar/holidays.py): lists shipped with Aird, each from an official source."""

from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import tempfile
from datetime import date
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

import pytest
import tornado.testing
import tornado.web

import aird.constants as constants
from aird.next import flags
from aird.next.calendar import holidays, routes
from aird.next.core.http import ApiError
from aird.plugins.access import PLUGIN_CALENDAR, set_assignment
from tests.next.calendar.fakes import check_wire, prepare_database

LISTS = sorted(holidays.DATA.glob("*/*/*.json"))
OFFICIAL = (".gov.in", ".nic.in")


def _tidy(name: str) -> bool:
    return name == name.strip() and "  " not in name and not re.search(r"\s/(?!\s)|(?<!\s)/\s|\S/\S", name)


# ---- the shipped lists ------------------------------------------------------


@pytest.mark.parametrize("path", LISTS, ids=lambda path: "/".join(path.parts[-3:]))
def test_every_list_names_an_official_source_and_holds_together(path):
    body = json.loads(path.read_text(encoding="utf-8"))
    country, year, name = path.parts[-3], int(path.parts[-2]), path.stem
    national = name == holidays.NATIONAL
    assert (body["country"], body["year"], body["region"]) == (country, year, "" if national else name)
    assert body["sources"], "a list without its official source stays out"
    for source in body["sources"]:
        assert source["title"] and source["issuer"] and source["reference"]
        url = urlsplit(source["url"])
        assert url.scheme == "https" and url.hostname.endswith(OFFICIAL), source["url"]
    assert all(isinstance(note, str) and note for note in body.get("notes", []))
    rows = body["holidays"]
    assert rows and [row["date"] for row in rows] == sorted(row["date"] for row in rows)
    assert len({(row["date"], row["name"]) for row in rows}) == len(rows)
    allowed = {"date", "name", "kind", "everywhere"} if national else {"date", "name", "kind", "local_name"}
    kinds = holidays.NATIONAL_KINDS if national else holidays.REGION_KINDS
    for row in rows:
        assert set(row) <= allowed and date.fromisoformat(row["date"]).year == year, row
        assert row["kind"] in kinds and row["name"] and _tidy(row["name"]), row
    if not national:
        codes = {item["code"] for item in json.loads((path.parents[1] / "regions.json").read_text(encoding="utf-8"))["regions"]}
        assert name in codes


def test_india_has_its_states_and_union_territories():
    body = json.loads((holidays.DATA / "IN" / "regions.json").read_text(encoding="utf-8"))
    regions = body["regions"]
    assert len(regions) == 36 and len({r["code"] for r in regions}) == 36 and len({r["name"] for r in regions}) == 36
    assert sum(r["type"] == "state" for r in regions) == 28 and sum(r["type"] == "union territory" for r in regions) == 8
    assert all(re.fullmatch(r"[A-Z]{2}", r["code"]) for r in regions)
    assert [r["name"] for r in regions] == sorted(r["name"] for r in regions)


@pytest.mark.parametrize(("year", "national", "optional"), [(2026, 18, 34), (2027, 17, 32)])
def test_the_central_government_lists(year, national, optional):
    holidays.use()
    found = check_wire("CalendarHolidayList", holidays.answer("IN", "", str(year)))["holidays"]
    assert (sum(h["kind"] == "national" for h in found), sum(h["kind"] == "optional" for h in found)) == (national, optional)
    assert {"date": f"{year}-01-26", "name": "Republic Day", "kind": "national"} in found


def test_the_central_list_follows_its_later_changes():
    holidays.use()
    found = holidays.answer("IN", "", "2026")["holidays"]
    bakrid = [h["date"] for h in found if h["name"].startswith("Id-ul-Zuha")]
    assert bakrid == ["2026-05-28"]  # moved from 27 May (PIB release 2264022)
    assert {"date": "2026-04-14", "name": "Dr. B.R. Ambedkar Jayanti", "kind": "national"} in found
    assert not [h for h in found if h["date"] == "2026-09-11"]  # the BRICS summit closure is not a holiday


# ---- choosing a list --------------------------------------------------------


def _write(root: Path, country: str, year: int, name: str, rows: list[dict]) -> None:
    path = root / country / str(year) / f"{name}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"country": country, "year": year, "region": "" if name == "national" else name, "holidays": rows}))


@pytest.fixture
def lists(tmp_path):
    (tmp_path / "IN").mkdir()
    (tmp_path / "IN" / "regions.json").write_text(json.dumps({"regions": [
        {"code": "KA", "name": "Karnataka"}, {"code": "KL", "name": "Kerala"}, {"code": "TN", "name": "Tamil Nadu"},
    ]}))  # fmt: skip
    _write(tmp_path, "IN", 2027, "national", [
        {"date": "2027-01-26", "name": "Republic Day", "kind": "national", "everywhere": True},
        {"date": "2027-03-23", "name": "Holi", "kind": "national"},
        {"date": "2027-08-15", "name": "Independence Day", "kind": "national", "everywhere": True},
        {"date": "2027-08-15", "name": "Milad-un-Nabi", "kind": "national"},
        {"date": "2027-10-02", "name": "Mahatma Gandhi's Birthday", "kind": "national", "everywhere": True},
        {"date": "2027-12-24", "name": "Christmas Eve", "kind": "optional"},
    ])  # fmt: skip
    _write(tmp_path, "IN", 2027, "KA", [
        {"date": "2027-01-26", "name": "Republic Day", "kind": "state"},
        {"date": "2027-04-07", "name": "Ugadi", "kind": "state"},
        {"date": "2027-10-02", "name": "Gandhi Jayanti", "kind": "state"},
        {"date": "2027-11-01", "name": "Kannada Rajyotsava", "kind": "state"},
        {"date": "2027-11-14", "name": "Some festival", "kind": "optional"},
    ])  # fmt: skip
    _write(tmp_path, "IN", 2026, "KL", [{"date": "2026-08-26", "name": "Thiruvonam", "kind": "state"}])
    holidays.use(tmp_path)
    yield tmp_path
    holidays.use()


REGIONS = [{"code": "KA", "name": "Karnataka"}, {"code": "KL", "name": "Kerala"}]  # Tamil Nadu has no list yet


def test_no_region_is_the_national_list(lists):
    reply = check_wire("CalendarHolidayList", holidays.answer("IN", "", "2027"))
    assert [(h["date"], h["kind"]) for h in reply["holidays"]] == [
        ("2027-01-26", "national"), ("2027-03-23", "national"), ("2027-08-15", "national"), ("2027-08-15", "national"),
        ("2027-10-02", "national"), ("2027-12-24", "optional"),
    ]  # fmt: skip
    assert reply["regions"] == REGIONS


def test_a_region_is_its_own_list_plus_a_national_day_it_leaves_out(lists):
    reply = check_wire("CalendarHolidayList", holidays.answer("IN", "KA", "2027"))
    assert reply["holidays"] == [
        {"date": "2027-01-26", "name": "Republic Day", "kind": "state"},
        {"date": "2027-04-07", "name": "Ugadi", "kind": "state"},
        {"date": "2027-08-15", "name": "Independence Day", "kind": "national"},  # on a Sunday; Karnataka's list leaves it out
        {"date": "2027-10-02", "name": "Gandhi Jayanti", "kind": "state"},
        {"date": "2027-11-01", "name": "Kannada Rajyotsava", "kind": "state"},
        {"date": "2027-11-14", "name": "Some festival", "kind": "optional"},
    ]  # no Holi, Milad-un-Nabi or Christmas Eve: the national list is not mixed in
    assert reply["regions"] == REGIONS


@pytest.mark.parametrize(
    ("country", "region", "year", "regions"),
    [("IN", "KL", "2027", REGIONS), ("IN", "TN", "2027", REGIONS), ("IN", "XX", "2027", REGIONS), ("IN", "", "2031", REGIONS),
     ("IN", "KA", "2026", REGIONS), ("US", "", "2027", []), ("US", "CA", "2027", [])],
)  # fmt: skip
def test_no_list_is_an_empty_list(lists, country, region, year, regions):
    assert check_wire("CalendarHolidayList", holidays.answer(country, region, year)) == {"holidays": [], "regions": regions}


def test_codes_are_not_case_sensitive(lists):
    assert holidays.answer(" in ", "ka", "2027") == holidays.answer("IN", "KA", "2027")


@pytest.mark.parametrize(
    ("country", "region", "year", "detail"),
    [(None, "", "2027", "bad_country"), ("IND", "", "2027", "bad_country"), ("../IN", "", "2027", "bad_country"),
     ("IN", "KAR1", "2027", "bad_region"), ("IN", "../", "2027", "bad_region"), ("IN", "K A", "2027", "bad_region"),
     ("IN", "", None, "bad_year"), ("IN", "", "27", "bad_year"), ("IN", "", "2027.0", "bad_year"), ("IN", "", "２０２７", "bad_year")],
)  # fmt: skip
def test_bad_questions(lists, country, region, year, detail):
    with pytest.raises(ApiError) as caught:
        holidays.answer(country, region, year)
    assert (caught.value.status_code, caught.value.code, caught.value.detail) == (400, "bad_request", detail)


# ---- over HTTP --------------------------------------------------------------


class _TestAuth:
    def get_current_user(self):
        name = self.request.headers.get("X-Test-User")
        return {"username": name, "role": "user", "must_change_password": False} if name else None


class HolidaysHttpTest(tornado.testing.AsyncHTTPTestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="aird-holidays-")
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
        conn = sqlite3.connect(self.path)
        set_assignment(conn, PLUGIN_CALENDAR, "users", ["ana"])
        conn.commit()
        conn.close()
        self.db = sqlite3.connect(self.path, check_same_thread=False)
        self.addCleanup(self.db.close)
        holidays.use()
        super().setUp()

    def get_app(self):
        table = [(pattern, type(handler.__name__, (_TestAuth, handler), {}), *rest) for pattern, handler, *rest in routes()]
        return tornado.web.Application(table, cookie_secret="test-secret", xsrf_cookies=True, db_conn=self.db)

    def get(self, query: str, *, user: str | None = "ana"):
        headers = {"Accept": "application/json", **({"X-Test-User": user} if user else {})}
        response = self.fetch(f"/api/calendar/holidays?{query}", headers=headers, raise_error=False)
        return response, json.loads(response.body) if response.body else None

    def test_the_national_list(self):
        response, data = self.get("country=IN&region=&year=2027")
        assert response.code == 200
        check_wire("CalendarHolidayList", data)
        assert {"date": "2027-08-15", "name": "Independence Day", "kind": "national"} in data["holidays"]

    def test_who_may_ask(self):
        response, data = self.get("country=IN&year=2027", user=None)
        assert response.code == 401 and data == {"error": "auth_required"}
        response, data = self.get("country=IN&year=2027", user="ben")
        assert response.code == 403 and data == {"error": "forbidden", "detail": "plugin_not_allowed"}
        self.flags_on.clear()
        response, data = self.get("country=IN&year=2027")
        assert response.code == 404 and data == {"error": "disabled"}

    def test_bad_year(self):
        response, data = self.get("country=IN&region=KA&year=next")
        assert response.code == 400 and data == {"error": "bad_request", "detail": "bad_year"}
