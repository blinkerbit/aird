"""The admin Users page: Name, Email, Recovery email and Mailbox for each person."""

from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

import pytest
import tornado.template

from aird.core import admin_people
from aird.core.admin_people import (
    directory_note,
    directory_people,
    people_from,
    people_rows,
)
from aird.core.authentik_directory import AuthentikClient, AuthentikError, save_directory
from aird.db import init_db
from aird.mail import store


@pytest.fixture(autouse=True)
def _fresh_directory():
    admin_people.forget()
    yield
    admin_people.forget()


@pytest.fixture
def conn():
    db = sqlite3.connect(":memory:")
    init_db(db)
    yield db
    db.close()


def _user(conn, username, *, authentik="", email=None, display=""):
    cur = conn.execute(
        "INSERT INTO users (username, password_hash, role, created_at, active, authentik_username, display_name, email) "
        "VALUES (?, 'x', 'user', '2026-12-01T00:00:00', 1, ?, ?, ?)",
        (username, authentik, display, email),
    )
    conn.commit()
    return {
        "id": cur.lastrowid,
        "username": username,
        "role": "user",
        "active": True,
        "created_at": "2026-12-01T00:00:00",
        "last_login": None,
        "must_change_password": False,
        "authentik_username": authentik,
        "display_name": display,
    }


def _enrolled_invite(conn, email, authentik):
    conn.execute(
        "INSERT INTO invites (email, authentik_username, status, created_at, updated_at, delivery) "
        "VALUES (?, ?, 'enrolled', '2026-12-01', '2026-12-01', 'aird')",
        (email, authentik),
    )
    conn.commit()


def _ok(people):
    return {"state": "ok", "people": people, "fetched_at": time.time()}


class FakeClient:
    def __init__(self, users=None, *, error=None, delay=0.0):
        self.users = users or []
        self.error = error
        self.delay = delay
        self.calls = 0

    def list_users(self):
        self.calls += 1
        if self.delay:
            time.sleep(self.delay)
        if self.error is not None:
            raise self.error
        return list(self.users)


# --- Authentik answer -> name and email -------------------------------------


def test_people_from_keeps_name_and_email_by_username():
    people = people_from(
        [
            {"pk": 6, "username": "vis", "name": " Vis P ", "email": "vis@example.org", "attributes": {}},
            {"pk": 7, "username": "usera", "name": "", "email": None},
            {"pk": 8, "username": ""},
            "junk",
        ]
    )
    assert people == {
        "vis": {"name": "Vis P", "email": "vis@example.org"},
        "usera": {"name": "", "email": ""},
    }


# --- One row per person -------------------------------------------------------


def test_rows_show_name_email_recovery_and_mailbox(conn):
    ada = _user(conn, "test", authentik="vis", email="ada.home@example.org")
    store.save_mailbox(conn, "test", "vis@aird.test", "acc-1")
    rows = people_rows(
        conn,
        [ada],
        _ok({"vis": {"name": "Ada Lovelace", "email": "ada.home@example.org"}}),
    )
    row = rows[0]
    assert row["username"] == "test"
    assert row["authentik_state"] == "ok"
    assert row["authentik_name"] == "Ada Lovelace"
    assert row["authentik_email"] == "ada.home@example.org"
    assert row["recovery_email"] == "ada.home@example.org"
    assert row["recovery_source"] == "aird"
    assert row["recovery_differs"] is False
    # The mailbox comes from the mailboxes row, not from the username.
    assert row["mailbox_address"] == "vis@aird.test"
    # The caller's dicts are left as they were.
    assert "mailbox_address" not in ada


def test_every_user_gets_every_column(conn):
    users = [
        _user(conn, "linked", authentik="linked", email="l@example.org"),
        _user(conn, "local"),
        _user(conn, "gone", authentik="gone-in-authentik"),
    ]
    store.save_mailbox(conn, "linked", "linked@aird.test", "acc-2")
    rows = people_rows(conn, users, _ok({"linked": {"name": "Lin", "email": ""}}))
    keys = {
        "authentik_state",
        "authentik_name",
        "authentik_email",
        "recovery_email",
        "recovery_source",
        "recovery_differs",
        "mailbox_address",
    }
    assert [r["username"] for r in rows] == ["linked", "local", "gone"]
    for row in rows:
        assert keys <= set(row)
    by_name = {r["username"]: r for r in rows}
    assert by_name["linked"]["authentik_state"] == "ok"
    # Authentik has no email, so Forgot password? cannot reach the recovery email.
    assert by_name["linked"]["recovery_differs"] is True
    assert by_name["local"]["authentik_state"] == "unlinked"
    assert by_name["local"]["mailbox_address"] == ""
    assert by_name["local"]["recovery_email"] == ""
    assert by_name["gone"]["authentik_state"] == "missing"


def test_recovery_email_falls_back_to_the_finished_invite(conn):
    ann = _user(conn, "ann", authentik="ann")
    _enrolled_invite(conn, "Ann@Example.org", "ann")
    row = people_rows(conn, [ann], _ok({"ann": {"name": "Ann", "email": "ann@example.org"}}))[0]
    assert row["recovery_email"] == "ann@example.org"
    assert row["recovery_source"] == "invite"
    assert row["recovery_differs"] is False


def test_user_row_email_wins_over_the_invite(conn):
    ann = _user(conn, "ann", authentik="ann", email="new@example.org")
    _enrolled_invite(conn, "old@example.org", "ann")
    row = people_rows(conn, [ann], _ok({"ann": {"name": "", "email": "old@example.org"}}))[0]
    assert row["recovery_email"] == "new@example.org"
    assert row["recovery_source"] == "aird"
    # Authentik still has the old address, which is where Forgot password? sends.
    assert row["recovery_differs"] is True


def test_unfinished_invites_are_not_recovery_emails(conn):
    sid = _user(conn, "sid", authentik="sid")
    conn.execute(
        "INSERT INTO invites (email, authentik_username, status, created_at, updated_at, delivery) "
        "VALUES ('sid@example.org', 'sid', 'opened', '2026-12-01', '2026-12-01', 'aird')"
    )
    conn.commit()
    row = people_rows(conn, [sid], _ok({"sid": {"name": "", "email": ""}}))[0]
    assert row["recovery_email"] == ""
    assert row["recovery_source"] == ""


def test_email_case_does_not_count_as_a_difference(conn):
    bo = _user(conn, "bo", authentik="bo", email="bo@example.org")
    row = people_rows(conn, [bo], _ok({"bo": {"name": "Bo", "email": "Bo@Example.org"}}))[0]
    assert row["recovery_differs"] is False


@pytest.mark.parametrize(
    "state, expected",
    [("stale", "ok"), ("unavailable", "unavailable"), ("off", "off")],
)
def test_rows_when_authentik_did_not_answer(conn, state, expected):
    cy = _user(conn, "cy", authentik="cy", email="cy@example.org")
    people = {"cy": {"name": "Cy", "email": "cy@example.org"}} if state == "stale" else {}
    row = people_rows(conn, [cy], {"state": state, "people": people, "fetched_at": 1.0})[0]
    assert row["authentik_state"] == expected
    # Aird's own columns still show.
    assert row["recovery_email"] == "cy@example.org"
    assert row["recovery_differs"] is False


def test_someone_missing_from_an_old_answer_is_not_called_missing(conn):
    new = _user(conn, "new", authentik="new")
    row = people_rows(conn, [new], {"state": "stale", "people": {}, "fetched_at": 1.0})[0]
    assert row["authentik_state"] == "unavailable"


def test_rows_survive_a_broken_mailbox_table(conn):
    dee = _user(conn, "dee", authentik="dee", email="dee@example.org")
    with patch.object(store, "list_mailboxes", side_effect=sqlite3.OperationalError("locked")):
        row = people_rows(conn, [dee], _ok({}))[0]
    assert row["mailbox_address"] == ""
    assert row["recovery_email"] == "dee@example.org"


def test_no_users_means_no_rows(conn):
    assert people_rows(conn, [], _ok({})) == []


# --- Reading Authentik --------------------------------------------------------


async def test_directory_reads_authentik_once_per_view(conn):
    client = FakeClient([{"username": "vis", "name": "Vis", "email": "vis@example.org"}])
    found = await directory_people(conn, client=client)
    assert found["state"] == "ok"
    assert found["people"] == {"vis": {"name": "Vis", "email": "vis@example.org"}}
    assert client.calls == 1
    # The next view asks again, so an edit shows up straight away.
    client.users = [{"username": "vis", "name": "Vis P", "email": "vis@example.org"}]
    again = await directory_people(conn, client=client)
    assert again["people"]["vis"]["name"] == "Vis P"
    assert client.calls == 2


async def test_directory_down_without_an_earlier_answer(conn):
    client = FakeClient(error=AuthentikError("Authentik could not be reached"))
    found = await directory_people(conn, client=client)
    assert found == {"state": "unavailable", "people": {}, "fetched_at": None}


async def test_directory_down_shows_the_last_answer(conn):
    client = FakeClient([{"username": "vis", "name": "Vis", "email": "v@example.org"}])
    await directory_people(conn, client=client, clock=lambda: 1000.0)
    client.error = AuthentikError("Authentik could not be reached")
    found = await directory_people(conn, client=client, clock=lambda: 1300.0)
    assert found["state"] == "stale"
    assert found["people"] == {"vis": {"name": "Vis", "email": "v@example.org"}}
    assert found["fetched_at"] == 1000.0


async def test_an_answer_is_kept_before_the_view_returns(conn):
    # asyncio on Python 3.14 often resumes the view before the call's own
    # done-callbacks run, so the view keeps the answer itself.
    for _ in range(50):
        admin_people.forget()
        client = FakeClient([{"username": "vis", "name": "Vis", "email": ""}])
        found = await directory_people(conn, client=client, clock=lambda: 1000.0)
        assert found["state"] == "ok"
        assert admin_people._last["people"] == {"vis": {"name": "Vis", "email": ""}}
        assert admin_people._last["at"] == 1000.0


def test_an_older_answer_does_not_replace_a_newer_one():
    admin_people._remember("k", 2, 2000.0, {"vis": {"name": "New", "email": ""}})
    admin_people._remember("k", 1, 3000.0, {"vis": {"name": "Old", "email": ""}})
    assert admin_people._last["people"] == {"vis": {"name": "New", "email": ""}}
    assert admin_people._last["at"] == 2000.0
    # Another Authentik (new settings) always replaces the old answer.
    admin_people._remember("other", 1, 4000.0, {})
    assert admin_people._last["key"] == "other"
    assert admin_people._last["people"] == {}


async def test_slow_directory_does_not_hold_the_page(conn):
    client = FakeClient([{"username": "vis", "name": "Vis", "email": ""}], delay=0.6)
    started = time.monotonic()
    found = await directory_people(conn, client=client, wait=0.05)
    assert time.monotonic() - started < 0.4
    assert found["state"] == "unavailable"
    # A second view while the call is still running joins it instead of asking again.
    await directory_people(conn, client=client, wait=0.05)
    assert client.calls == 1
    # The slow call still finishes and its answer is kept for the next view.
    await admin_people._running["future"]
    await asyncio.sleep(0)
    client.delay = 0.0
    client.error = AuthentikError("down")
    later = await directory_people(conn, client=client, wait=0.05)
    assert later["state"] == "stale"
    assert later["people"] == {"vis": {"name": "Vis", "email": ""}}


async def test_directory_off_without_authentik_settings(conn):
    found = await directory_people(conn)
    assert found == {"state": "off", "people": {}, "fetched_at": None}
    assert await directory_people(None) == {"state": "off", "people": {}, "fetched_at": None}


async def test_directory_uses_the_saved_authentik_settings(conn):
    save_directory(conn, {"enabled": True, "base_url": "http://authentik.test", "token": "secret-token"})
    with patch.object(
        AuthentikClient,
        "list_users",
        autospec=True,
        return_value=[{"username": "vis", "name": "Vis", "email": "vis@example.org"}],
    ) as listed:
        found = await directory_people(conn)
    assert found["state"] == "ok"
    assert found["people"]["vis"]["email"] == "vis@example.org"
    client = listed.call_args.args[0]
    assert client.base_url == "http://authentik.test"


def test_note_says_how_old_the_names_are():
    assert directory_note(_ok({})) is None
    assert directory_note({"state": "off"}) is None
    note = directory_note({"state": "stale", "people": {}, "fetched_at": 1000.0}, now=1000.0 + 5 * 60 + 10)
    assert note == {
        "state": "stale",
        "text": "Authentik did not answer in time, so Name and Email are from 5 minutes ago.",
    }
    assert "1 minute ago" in directory_note({"state": "stale", "fetched_at": 0.0}, now=61.0)["text"]
    assert "2 hours ago" in directory_note({"state": "stale", "fetched_at": 0.0}, now=7300.0)["text"]
    assert "less than a minute ago" in directory_note({"state": "stale", "fetched_at": 0.0}, now=5.0)["text"]
    assert directory_note({"state": "unavailable", "people": {}, "fetched_at": None}) == {
        "state": "unavailable",
        "text": "Authentik did not answer in time, so Name and Email are not shown.",
    }


# --- The Authentik client's list call ------------------------------------------


class _Response:
    def __init__(self, payload, status=200):
        self.status_code = status
        self.content = json.dumps(payload).encode()
        self._payload = payload

    def json(self):
        return self._payload


class _Pages:
    def __init__(self, pages):
        self.pages = pages
        self.calls = []

    def request(self, method, url, headers=None, json=None, timeout=None):
        self.calls.append({"method": method, "url": url, "timeout": timeout})
        page = int(parse_qs(urlparse(url).query)["page"][0])
        return _Response(self.pages[page - 1])


def test_list_users_reads_every_page_without_groups():
    pages = [
        {"pagination": {"next": 2}, "results": [{"username": "a"}, {"username": "b"}]},
        {"pagination": {"next": 0}, "results": [{"username": "c"}]},
    ]
    http = _Pages(pages)
    users = AuthentikClient("http://authentik.test", "t", session=http).list_users(timeout=3)
    assert [u["username"] for u in users] == ["a", "b", "c"]
    assert len(http.calls) == 2
    first = urlparse(http.calls[0]["url"])
    assert first.path == "/api/v3/core/users/"
    query = parse_qs(first.query)
    assert query["include_groups"] == ["false"]
    assert query["page"] == ["1"]
    assert parse_qs(urlparse(http.calls[1]["url"]).query)["page"] == ["2"]
    assert all(call["method"] == "GET" and call["timeout"] == 3 for call in http.calls)


def test_list_users_stops_at_the_page_cap():
    class Endless(_Pages):
        def request(self, method, url, headers=None, json=None, timeout=None):
            self.calls.append(url)
            page = int(parse_qs(urlparse(url).query)["page"][0])
            return _Response({"pagination": {"next": page + 1}, "results": [{"username": f"u{page}"}]})

    http = Endless([])
    users = AuthentikClient("http://authentik.test", "t", session=http).list_users()
    assert len(users) == len(http.calls) == 25


def test_list_users_raises_when_authentik_refuses():
    http = _Pages([{"detail": "Token invalid"}])
    http.request = lambda *a, **k: _Response({"detail": "Token invalid"}, status=403)
    with pytest.raises(AuthentikError):
        AuthentikClient("http://authentik.test", "t", session=http).list_users()


# --- The page ---------------------------------------------------------------------


def _render(**context):
    templates = Path(__file__).resolve().parents[1] / "aird" / "templates"
    loader = tornado.template.Loader(str(templates))
    source = (templates / "admin_users.html").read_text(encoding="utf-8")
    for include in ("{% include '_theme_early.html' %}", "{% include '_app_nav_header.html' %}"):
        source = source.replace(include, "")
    namespace = {
        "static_url": lambda path: "/static/" + path,
        "xsrf_form_html": lambda: '<input type="hidden" name="_xsrf" value="x">',
        "csp_nonce": "n",
        "ldap_enabled": False,
        "authentik_password_url": "https://auth.test/password",
        "aird_invites": [],
        "invite_error": None,
        "invite_notice": None,
        "reset_password_plain": None,
        "reset_for_username": None,
    }
    namespace.update(context)
    page = tornado.template.Template(source, name="admin_users.html", loader=loader)
    return page.generate(**namespace).decode()


def _cells(page, column):
    import re

    return [
        re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", cell)).strip()
        for cell in re.findall(r'<td[^>]*data-col="%s"[^>]*>(.*?)</td>' % column, page, re.S)
    ]


def test_page_shows_the_new_columns_for_every_user(conn):
    users = [
        _user(conn, "test", authentik="vis", email="o'brien&co@example.org"),
        _user(conn, "local"),
        _user(conn, "gone", authentik="gone"),
        _user(conn, "ann", authentik="ann"),
    ]
    store.save_mailbox(conn, "test", "vis@aird.test", "acc-1")
    _enrolled_invite(conn, "ann@example.org", "ann")
    rows = people_rows(
        conn,
        users,
        _ok(
            {
                "vis": {"name": "Tom & Jerry's", "email": "o'brien&co@example.org"},
                "ann": {"name": "", "email": "other@example.org"},
            }
        ),
    )
    page = _render(users=rows, people_note=None)
    for header in ("Name", "Email", "Recovery email", "Mailbox"):
        assert f">{header}</span></th>" in page
    assert _cells(page, "name") == ["Tom &amp; Jerry&#x27;s", "Not linked", "Not in Authentik", "—"]
    assert _cells(page, "email") == ["o&#x27;brien&amp;co@example.org", "—", "—", "other@example.org"]
    assert _cells(page, "recovery") == [
        "o&#x27;brien&amp;co@example.org",
        "Not set",
        "Not set",
        "ann@example.org Invite Differs",
    ]
    assert _cells(page, "mailbox") == ["vis@aird.test", "No mailbox", "No mailbox", "No mailbox"]
    # Escaped once, not twice.
    assert "&amp;amp;" not in page
    assert 'title="Authentik has other@example.org. Forgot password? sends there, not to this address."' in page
    assert "Authentik did not answer" not in page


def test_page_flags_an_authentik_account_without_email(conn):
    rows = people_rows(conn, [_user(conn, "bo", authentik="bo")], _ok({"bo": {"name": "Bo", "email": ""}}))
    page = _render(users=rows, people_note=None)
    assert _cells(page, "email") == ["Not set"]
    assert "Forgot password? cannot reach this person" in page


def test_page_says_when_authentik_did_not_answer(conn):
    rows = people_rows(conn, [_user(conn, "cy", authentik="cy")], {"state": "unavailable", "people": {}, "fetched_at": None})
    note = directory_note({"state": "unavailable"})
    page = _render(users=rows, people_note=note)
    assert "Authentik did not answer in time, so Name and Email are not shown." in page
    assert 'data-people-retry' in page and 'href="/admin/users"' in page
    assert _cells(page, "name") == ["Unavailable"]


def test_page_renders_without_the_new_context():
    """Other pages that render this template pass plain user rows and no note."""
    page = _render(users=[{"id": 1, "username": "alice", "role": "user", "active": True, "created_at": "", "last_login": None}])
    assert _cells(page, "name") == ["—"]
    assert _cells(page, "recovery") == ["Not set"]
    assert _cells(page, "mailbox") == ["No mailbox"]
