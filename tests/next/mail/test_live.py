"""The live bridge against a fake Stalwart event stream."""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timedelta, timezone

import pytest

from aird.next import flags
from aird.next import live as next_live
from aird.next.core import push as push_tokens
from aird.next.mail import accounts, creds, live
from tests.next.mail.conftest import add_person, check
from tests.next.mail.fake_stalwart import JmapWorld, session_for

LOGIN = "ana@mailserver.test"


async def until(predicate, timeout: float = 20.0, message: str = "condition") -> None:
    # Generous: on a busy shared machine the bridge's ~0.1 s of work can stretch past 5 s.
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"timed out waiting for {message}")


def _ago(seconds: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%SZ")


class Env:
    def __init__(self, conn, fake, monkeypatch, pushes):
        self.conn = conn
        self.fake = fake
        self.world = JmapWorld()
        fake.world = self.world
        self.world.add_mailbox("g", "inbox", "inbox", unread=3)
        self.world.add_mailbox("g", "junk", "junk")
        self.world.add_mailbox("g", "news", None, "Newsletters")
        self.world.add_mailbox("j", "teaminbox", "inbox")
        self.sent: list[tuple[str, dict]] = []
        self.pushes = pushes
        self.wanted = ["ana"]
        self.prefs: dict[str, dict] = {}
        next_live.set_transport(lambda username, payload: self.sent.append((username, payload)))
        monkeypatch.setattr(live, "BACKOFF_BASE_S", 0.05)
        monkeypatch.setattr(live, "WATCH_EVERY_S", 0.05)
        monkeypatch.setattr(live, "START_SPREAD_S", 0.0)
        self.bridge = live.Bridge(wanted=lambda: self.wanted, prefs=lambda u: self.prefs.get(u), rand=lambda: 0.0)

    def of_type(self, kind):
        return [p for _, p in self.sent if p["type"] == kind]

    async def open(self):
        await self.bridge.reconcile()
        await until(lambda: self.bridge.streams.get("ana") and self.bridge.streams["ana"].state == "open"
                    and LOGIN in self.fake.events, message="stream open")

    def close(self):
        self.bridge.stop_all()
        next_live.set_transport(None)


@pytest.fixture
async def env(conn, stalwart, flags_on, monkeypatch, pushes):
    add_person(conn, stalwart, "ana", account="g", shared={"j": "team"})
    found = Env(conn, stalwart, monkeypatch, pushes)
    yield found
    found.close()
    await asyncio.sleep(0)


async def test_state_changes_are_published_per_account(env):
    await env.open()
    assert accounts.can_reach(env.conn, "ana", "j")
    env.world.add_email("g", "M1", mailboxIds={"news": True}, keywords={"$seen": True})
    env.fake.push_state(LOGIN, "g", "Email", "Thread")
    await until(lambda: env.of_type("live_state"), message="live_state")
    state = check("LiveState", env.of_type("live_state")[0])
    assert state["topic"] == "mail:g" and state["accountId"] == "g"
    assert set(state["changed"]) == {"Email", "Thread"}
    # The same state again is not news.
    env.fake.push_state(LOGIN, "g", "Email", "Thread")
    await asyncio.sleep(0.1)
    assert len(env.of_type("live_state")) == 1
    assert live.load_states(env.conn, "ana", "g")["Email"] == env.world.state("g")


async def test_new_inbox_mail_is_notified_and_pushed(env):
    await env.open()
    env.world.add_email("g", "M2", mailboxIds={"inbox": True}, subject="Lunch?", preview="Are you free",
                        **{"from": [{"name": "Ben", "email": "ben@mailserver.test"}]})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery", "Mailbox", "Thread")
    await until(lambda: env.pushes, message="push")
    note = check("Notify", env.of_type("notify")[0])
    assert note["kind"] == "mail.new" and note["title"] == "Ben"
    assert note["body"].startswith("Lunch?") and note["entity"] == {
        "kind": "mail.email", "id": "M2", "accountId": "g", "title": "Lunch?"}
    (push,) = env.pushes
    assert push["username"] == "ana" and push["kind"] == "mail.new" and push["pushTtl"] == 86400
    payload = push["payload"]  # checked as a PushPayloadV2 by the fixture
    assert payload["notifyId"] == note["notifyId"] and payload["url"] == note["url"]
    assert payload["badge"] == 3
    assert [a["id"] for a in payload["actions"]] == ["archive", "read"]
    assert all(a["endpoint"] == "/api/mail/act" for a in payload["actions"])
    claim = push_tokens.redeem(env.conn, payload["actions"][0]["token"], "ana")
    assert claim.action == "mail.archive" and claim.data == {"accountId": "g", "emailId": "M2"}


@pytest.mark.parametrize("email, prefs", [
    ({"mailboxIds": {"inbox": True}, "keywords": {"$seen": True}}, {}),
    ({"mailboxIds": {"inbox": True}, "keywords": {"$draft": True}}, {}),
    ({"mailboxIds": {"junk": True}}, {}),
    ({"mailboxIds": {"news": True}}, {}),
    ({"mailboxIds": {"inbox": True}, "receivedAt": _ago(3600)}, {}),
    ({"mailboxIds": {"inbox": True}}, {"mutedAccounts": ["g"]}),
    ({"mailboxIds": {"inbox": True}}, {"mutedMailboxes": ["inbox"]}),
    ({"mailboxIds": {"inbox": True}}, {"mail": False}),
])
async def test_mail_that_is_not_notified(env, email, prefs):
    env.prefs["ana"] = prefs
    await env.open()
    env.world.add_email("g", "M3", **email)
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: env.of_type("live_state"), message="live_state")
    await asyncio.sleep(0.1)
    assert env.of_type("notify") == [] and env.pushes == []


async def test_inbox_only_can_be_turned_off(env):
    env.prefs["ana"] = {"inboxOnly": False}
    await env.open()
    env.world.add_email("g", "M4", mailboxIds={"news": True})
    env.world.add_email("g", "M5", mailboxIds={"junk": True})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: env.pushes, message="push")
    await asyncio.sleep(0.05)
    assert [p["payload"]["url"] for p in env.pushes] == [live.email_url("g", "M4")]


async def test_quiet_hours_keep_the_in_tab_notice_but_not_the_push(env):
    now = datetime.now(timezone.utc)
    env.prefs["ana"] = {"quietHours": {"start": (now - timedelta(hours=1)).strftime("%H:%M"),
                                       "end": (now + timedelta(hours=1)).strftime("%H:%M"), "timeZone": "UTC"}}
    await env.open()
    env.world.add_email("g", "M6", mailboxIds={"inbox": True})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: env.of_type("notify"), message="notify")
    await asyncio.sleep(0.05)
    assert env.pushes == []


async def test_the_foundations_settings_drive_the_bridge(env):
    """mail.notifications (MailNotifySettings) and notify.quiet_hours (QuietHours), as core.wiring maps them."""
    from aird.next.core import settings, wiring

    settings.ensure_schema(env.conn)  # the pushes fixture made env.conn Aird's shared connection
    now = datetime.now(timezone.utc)
    quiet = check("QuietHours", {"start": (now - timedelta(hours=1)).strftime("%H:%M"),
                                 "end": (now + timedelta(hours=1)).strftime("%H:%M"), "timeZone": "UTC"})
    settings.put_setting(env.conn, "ana", wiring.QUIET_HOURS_KEY, quiet, 0)
    env.bridge.prefs_source = wiring.mail_prefs
    await env.open()
    env.world.add_email("g", "Q1", mailboxIds={"inbox": True})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: env.of_type("notify"), message="notify")
    await asyncio.sleep(0.05)
    assert env.pushes == []  # quiet hours: in the tab only
    settings.put_setting(env.conn, "ana", wiring.MAIL_NOTIFY_KEY, check("MailNotifySettings", {"enabled": False}), 0)
    env.world.add_email("g", "Q2", mailboxIds={"inbox": True})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: len(env.of_type("live_state")) >= 2, message="second live_state")
    await asyncio.sleep(0.1)
    assert len(env.of_type("notify")) == 1 and env.pushes == []  # mail notices off


async def test_a_burst_becomes_one_notification(env):
    await env.open()
    for i in range(5):
        env.world.add_email("g", f"B{i}", mailboxIds={"inbox": True},
                            **{"from": [{"name": f"P{i}", "email": f"p{i}@example.com"}]})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: env.pushes, message="push")
    await asyncio.sleep(0.05)
    assert len(env.pushes) == 1 and len(env.of_type("notify")) == 1
    payload = env.pushes[0]["payload"]
    assert payload["title"] == "5 new messages" and "P0" in payload["body"] and "actions" not in payload


async def test_each_message_is_notified_once(env):
    await env.open()
    env.world.add_email("g", "M7", mailboxIds={"inbox": True})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: env.pushes, message="push")
    # Another delivery whose changes still include M7 (e.g. a state that was not saved).
    live.save_states(env.conn, "ana", "g", {"Email": "s1"})
    env.world.add_email("g", "M8", mailboxIds={"inbox": True})
    env.fake.push_state(LOGIN, "g", "Email", "EmailDelivery")
    await until(lambda: len(env.pushes) == 2, message="second push")
    await asyncio.sleep(0.05)
    assert [p["payload"]["url"] for p in env.pushes] == [live.email_url("g", "M7"), live.email_url("g", "M8")]


async def test_shared_account_mail_is_notified_too(env):
    await env.open()
    env.world.add_email("j", "T1", mailboxIds={"teaminbox": True})
    env.fake.push_state(LOGIN, "j", "Email", "EmailDelivery")
    await until(lambda: env.pushes, message="push")
    assert env.of_type("live_state")[0]["topic"] == "mail:j"


async def test_calendar_alerts_become_reminders(env):
    env.world.account("g")["events"]["E1"] = {"id": "E1", "title": "Standup", "start": "2026-12-09T09:30:00",
                                              "timeZone": "Asia/Kolkata", "showWithoutTime": False}
    await env.open()
    alert = {"@type": "CalendarAlert", "accountId": "g", "calendarEventId": "E1", "uid": "u1",
             "recurrenceId": None, "alertId": "a1"}
    env.fake.push(LOGIN, "calendarAlert", alert)
    await until(lambda: env.pushes, message="push")
    note = check("Notify", env.of_type("notify")[0])
    assert note["kind"] == "calendar.alert" and note["title"] == "Standup"
    assert note["body"] == "Starts 2026-12-09 09:30 (Asia/Kolkata)"
    assert env.pushes[0]["payload"]["notifyId"] == note["notifyId"] and env.pushes[0]["pushTtl"] == 3600
    env.fake.push(LOGIN, "calendarAlert", alert)  # the same alert twice is one reminder
    env.fake.push(LOGIN, "ping", {"interval": 60})
    await asyncio.sleep(0.1)
    assert len(env.pushes) == 1


async def test_a_reconnect_publishes_what_was_missed(env):
    await env.open()
    stored = live.load_states(env.conn, "ana", "g")
    assert stored["Email"] == env.world.state("g")  # known from the start
    env.bridge.stop_all()
    env.world.add_email("g", "M9", mailboxIds={"news": True})
    await env.open()
    await until(lambda: env.of_type("live_state"), message="resync")
    state = env.of_type("live_state")[0]
    assert state["topic"] == "mail:g" and state["changed"]["Email"] == env.world.state("g")


async def test_a_401_on_the_session_flags_and_never_retries(env):
    env.fake.users[LOGIN]["secret"] = "changed"
    await env.bridge.reconcile()
    await until(lambda: env.bridge.streams["ana"].state == "credential_rejected", message="rejected")
    assert creds.flag_of(env.conn, "ana")["source"] == "live"
    seen = len(env.fake.seen)
    for _ in range(3):
        await env.bridge.reconcile()
        await asyncio.sleep(0.05)
    assert len(env.fake.seen) == seen and env.fake.event_connections == 0


async def test_a_401_on_the_event_stream_flags_too(env):
    env.fake.fail_for["/jmap/eventsource/"] = 401
    await env.bridge.reconcile()
    await until(lambda: env.bridge.streams["ana"].state == "credential_rejected", message="rejected")
    assert creds.flag_of(env.conn, "ana") is not None
    seen = len(env.fake.seen)
    env.bridge.streams["ana"].next_try = 0  # even when the recheck time has come…
    await env.bridge.reconcile()
    await asyncio.sleep(0.1)
    assert len(env.fake.seen) == seen  # …a flagged password is not used again


async def test_failures_reconnect_with_growing_random_delays(env):
    env.fake.fail_for["/jmap/eventsource/"] = 503
    await env.bridge.reconcile()
    await until(lambda: env.bridge.streams["ana"].failures >= 3, message="three failures")
    st = env.bridge.streams["ana"]
    assert st.state in ("waiting", "starting") and "503" in st.last_error
    env.fake.fail_for.clear()
    await until(lambda: st.state == "open", message="reopen")


async def test_people_no_longer_wanted_are_stopped(env):
    await env.open()
    task = env.bridge.streams["ana"].task
    env.wanted = []
    await env.bridge.reconcile()
    await until(lambda: task.done(), message="stopped")
    assert env.bridge.streams == {}
    await until(lambda: env.fake.open_event_streams == 0, message="closed upstream")


async def test_turning_the_flag_off_closes_streams(env, flags_on):
    await env.open()
    task = env.bridge.streams["ana"].task
    flags_on.discard(flags.MAIL_LIVE)
    await until(lambda: task.done(), message="paused")
    assert env.bridge.streams["ana"].state == "paused"
    await env.bridge.reconcile()  # the job would not run, but if it did it stops everything
    assert env.bridge.streams == {}


async def test_staging_keeps_the_bridge_off_other_servers(env, monkeypatch):
    monkeypatch.setenv("AIRD_STAGING", "1")
    await env.bridge.reconcile()
    await asyncio.sleep(0.05)
    assert env.fake.seen == [] and env.bridge.streams == {}


async def test_people_without_a_mailbox_wait(env):
    env.wanted = ["nobody"]
    await env.bridge.reconcile()
    await until(lambda: env.bridge.streams["nobody"].state == "no_mailbox", message="no mailbox")
    assert env.fake.seen == []


async def test_status_snapshot(env):
    await env.open()
    env.bridge.save_status()
    from aird.next.mail import db as mail_db

    snapshot, _ = mail_db.load_status(env.conn, "live")
    assert snapshot["streams"] == {"open": 1}
    assert snapshot["people"][0]["username"] == "ana"


# -- pure parts -------------------------------------------------------------------


def test_sse_parser_handles_chunks_crlf_comments_and_multiline_data():
    parser = live.SseParser()
    assert parser.feed(b": hello\n\nevent: st") == []
    assert parser.feed(b"ate\r\ndata: {\"a\":\r") == []
    assert parser.feed(b"\ndata: 1}\r\n\r\nevent: ping\ndata: {}\n\n") == [("state", '{"a":\n1}'), ("ping", "{}")]
    with pytest.raises(ValueError):
        live.SseParser(max_bytes=10).feed(b"data: " + b"x" * 20)


@pytest.mark.parametrize("start, end, hour, expected", [
    ("22:00", "07:00", 23, True), ("22:00", "07:00", 6, True), ("22:00", "07:00", 12, False),
    ("09:00", "17:00", 12, True), ("09:00", "17:00", 17, False), ("bad", "07:00", 23, False),
])
def test_quiet_hours(start, end, hour, expected):
    now = datetime(2026, 12, 9, hour, 30, tzinfo=timezone.utc)
    prefs = {"quietHours": {"start": start, "end": end, "timeZone": "UTC"}}
    assert live.in_quiet_hours(prefs, now) is expected


def test_quiet_hours_use_the_time_zone():
    now = datetime(2026, 12, 9, 17, 0, tzinfo=timezone.utc)  # 22:30 in Kolkata
    prefs = {"quietHours": {"start": "22:00", "end": "07:00", "timeZone": "Asia/Kolkata"}}
    assert live.in_quiet_hours(prefs, now)
    assert not live.in_quiet_hours(None, now)


def test_topic_area_authorises_only_reachable_accounts(conn, flags_on, monkeypatch):
    add_person(conn, None, "ana", account="g")
    accounts.remember(conn, "ana", session_for(LOGIN, "g", shared={"j": "team"}))
    monkeypatch.setattr(next_live, "_areas", {})
    for area in live.live_areas():
        next_live.register_area(area)
    accepted = next_live.accept_topics("ana", ["mail:g", "mail:j", "mail:zz", "mail", "mail:"], conn)
    assert accepted == ["mail:g", "mail:j", "mail"]
    flags_on.discard(flags.MAIL_LIVE)
    assert next_live.accept_topics("ana", ["mail:g"], conn) == []


def test_job_definition():
    (job,) = live.jobs()
    assert job.name == "mail.live_bridge" and job.flag == flags.MAIL_LIVE and job.uses_stalwart
