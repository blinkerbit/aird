"""mail.snooze, mail.follow_up and mail.send_later, run by a stand-in for the foundation's queue."""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

import pytest

from aird.next import live as next_live
from aird.next.mail import creds, timers
from tests.next.mail.conftest import add_person, check
from tests.next.mail.fake_stalwart import JmapWorld


def iso(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def now() -> datetime:
    return datetime.now(timezone.utc)


class FakeQueue:
    """What the foundation's timer queue does with a handler's outcome."""

    def __init__(self) -> None:
        self.handlers = timers.timer_handlers()
        self.rows: dict[str, dict] = {}

    def add(self, kind: str, payload: dict, *, owner: str = "ana", due: datetime | None = None) -> dict:
        row = {"id": uuid.uuid4().hex[:16], "kind": kind, "owner": owner, "dueAt": iso(due or now()),
               "payload": timers.validate_payload(kind, payload), "state": "pending", "attempts": 0}
        self.rows[row["id"]] = check("Timer", row)
        return row

    async def run(self, row: dict) -> dict:
        row["state"] = "running"
        check("Timer", row)
        try:
            await self.handlers[row["kind"]](dict(row))
        except timers.TimerDefer as defer:
            row.update(state="pending", dueAt=defer.due_at_iso)
        except timers.TimerFailed as exc:
            row.update(state="failed", lastError=str(exc)[:1024])
        except Exception as exc:  # retried later
            row.update(state="pending", attempts=row["attempts"] + 1, lastError=str(exc)[:1024])
        else:
            row["state"] = "done"
        return check("Timer", row)


@pytest.fixture
async def world(conn, stalwart, flags_on, monkeypatch, pushes):
    add_person(conn, stalwart, "ana", account="g")
    found = JmapWorld()
    stalwart.world = found
    for box, role in (("inbox", "inbox"), ("snoozed", None), ("drafts", "drafts"), ("sent", "sent")):
        found.add_mailbox("g", box, role)
    found.account("g")["identities"]["I1"] = {"id": "I1", "email": "ana@mailserver.test"}
    found.notes = []
    found.pushes = pushes
    next_live.set_transport(lambda username, payload: found.notes.append(payload))
    found.fake = stalwart
    monkeypatch.setattr(timers, "_learned_hold_s", None)
    yield found
    next_live.set_transport(None)


# -- payloads -----------------------------------------------------------------------


@pytest.mark.parametrize("kind, payload", [
    ("mail.snooze", {"accountId": "g", "emailIds": []}),
    ("mail.snooze", {"accountId": "g", "emailIds": ["ok", "../x"]}),
    ("mail.snooze", {"accountId": "g", "emailIds": [str(i) for i in range(101)]}),
    ("mail.follow_up", {"accountId": "g"}),
    ("mail.follow_up", {"accountId": "g", "emailId": "M1", "since": "yesterday"}),
    ("mail.send_later", {"accountId": "g", "emailId": "M1", "identityId": "I1"}),
    ("mail.send_later", {"accountId": "g", "emailId": "M1", "identityId": "I1", "sendAt": "2026-12-09T10:00:00"}),
    ("mail.send_later", {"accountId": "g/x", "emailId": "M1", "identityId": "I1", "sendAt": "2026-12-09T10:00:00Z"}),
    ("mail.nope", {"accountId": "g"}),
    ("mail.snooze", ["not", "an", "object"]),
])
def test_bad_payloads_are_refused_at_creation(kind, payload):
    with pytest.raises(ValueError):
        timers.validate_payload(kind, payload)


def test_handlers_cover_the_mail_timer_kinds():
    from aird.next import contracts

    kinds = contracts.wire_schema()["definitions"]["TimerKind"]["enum"]
    assert set(timers.timer_handlers()) == set(timers.timer_validators()) == {k for k in kinds if k.startswith("mail.")}


def test_validators_check_the_payload_of_their_own_kind():
    validators = timers.timer_validators()
    assert validators["mail.follow_up"]({"accountId": "g", "emailId": "M1", "since": "2026-12-09T10:00:00+05:30"}) == {
        "accountId": "g", "emailId": "M1", "since": "2026-12-09T04:30:00Z"}
    with pytest.raises(ValueError):
        validators["mail.snooze"]({"accountId": "g", "emailId": "M1"})  # a follow-up payload


async def test_people_can_schedule_mail_timers_over_http(conn, flags_on, monkeypatch):
    """POST /api/timers takes the mail kinds now that the package lists validators."""
    import aird.next.mail as mail
    from aird.next import flags, register
    from aird.next.core import timers as queue
    from tests.next.mail.conftest import Server

    # The mail kinds belong to the Mail plugin, which is on here.
    monkeypatch.setattr("aird.utils.util.is_feature_enabled", lambda name, default=False: name == flags.MAIL_CLIENT or default)
    queue.ensure_schema(conn)
    monkeypatch.setattr(register, "_found", [mail])
    server = Server([(r"/api/timers", queue.TimersHandler)], conn)
    try:
        good = {"kind": "mail.send_later", "dueAt": "2027-01-01T09:00:00Z",
                "payload": {"accountId": "g", "emailId": "M1", "identityId": "I1", "sendAt": "2027-01-01T09:00:00Z"}}
        response, data = await server.call("/api/timers", "POST", good)
        assert response.code == 201, data
        assert check("Timer", data)["payload"]["sendAt"] == "2027-01-01T09:00:00Z"
        bad = {**good, "payload": {"accountId": "g", "emailId": "../M1", "identityId": "I1"}}
        response, data = await server.call("/api/timers", "POST", bad)
        assert response.code == 400 and data["error"] == "bad_request"
    finally:
        server.close()


# -- snooze -------------------------------------------------------------------------


async def test_snooze_brings_mail_back_unread(world):
    world.add_email("g", "M1", mailboxIds={"snoozed": True}, keywords={"$seen": True, "$snoozed": True},
                    subject="Invoice")
    world.add_email("g", "M2", mailboxIds={"news": True}, keywords={"$seen": True})  # moved meanwhile
    queue = FakeQueue()
    row = queue.add("mail.snooze", {"accountId": "g", "emailIds": ["M1", "M2", "GONE"],
                                    "snoozedMailboxId": "snoozed"})
    assert (await queue.run(row))["state"] == "done"
    emails = world.account("g")["emails"]
    assert emails["M1"]["mailboxIds"] == {"inbox": True} and emails["M1"]["keywords"] == {}
    assert emails["M2"]["mailboxIds"] == {"news": True}
    note = check("Notify", world.notes[0])
    assert note["kind"] == "mail.snooze" and note["body"] == "Invoice"
    assert world.pushes[0]["notifyId"] == note["notifyId"]  # one id for the tab and the push
    # Running it again changes nothing and says nothing.
    row["state"] = "pending"
    assert (await queue.run(row))["state"] == "done"
    assert len(world.notes) == 1


# -- follow up ----------------------------------------------------------------------


async def test_follow_up_reminds_when_nobody_answered(world):
    sent = world.add_email("g", "S1", mailboxIds={"sent": True}, threadId="T9", subject="Proposal",
                           sentAt=iso(now() - timedelta(days=3)), receivedAt=iso(now() - timedelta(days=3)))
    world.add_email("g", "S2", mailboxIds={"sent": True}, threadId="T9", receivedAt=iso(now() - timedelta(days=1)),
                    **{"from": [{"email": "ana@mailserver.test"}]})  # ana's own nudge is not an answer
    queue = FakeQueue()
    row = queue.add("mail.follow_up", {"accountId": "g", "emailId": sent["id"]})
    assert (await queue.run(row))["state"] == "done"
    note = check("Notify", world.notes[0])
    assert note["kind"] == "mail.follow_up" and note["title"] == "No reply yet" and note["body"] == "Proposal"


async def test_follow_up_stays_quiet_after_a_reply(world):
    world.add_email("g", "S1", mailboxIds={"sent": True}, threadId="T9", sentAt=iso(now() - timedelta(days=3)),
                    receivedAt=iso(now() - timedelta(days=3)))
    world.add_email("g", "R1", mailboxIds={"inbox": True}, threadId="T9", receivedAt=iso(now() - timedelta(days=1)),
                    **{"from": [{"email": "client@example.com"}]})
    queue = FakeQueue()
    assert (await queue.run(queue.add("mail.follow_up", {"accountId": "g", "emailId": "S1"})))["state"] == "done"
    assert world.notes == [] and world.pushes == []


# -- send later -----------------------------------------------------------------------


def _draft(world, **extra):
    return world.add_email("g", "D1", mailboxIds={"drafts": True}, keywords={"$draft": True, "$seen": True},
                           to=[{"email": "a@example.com"}], cc=[{"email": "b@example.com"}],
                           bcc=[{"email": "hidden@example.com"}], **extra)


async def test_send_later_defers_until_the_server_can_hold_it(world):
    _draft(world)
    send_at = now() + timedelta(days=45)
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                                         "sendAt": iso(send_at)}))
    assert row["state"] == "pending" and row["attempts"] == 0
    due = timers.parse_time(row["dueAt"])
    # The session says 30 days, but Stalwart's SMTP queue holds at most 7.
    expected = send_at - timedelta(seconds=timers.MAX_HOLD_S - timers.HOLD_SAFETY_S)
    assert abs((due - expected).total_seconds()) <= 1
    assert world.account("g")["submissions"] == {}


@pytest.mark.parametrize("refusal", [
    "Server rejected MAIL-FROM: 501 5.5.4 Requested release time exceeds maximum of {until}.",
    "Server rejected MAIL-FROM: 501 5.5.4 Requested hold time exceeds maximum of {seconds} seconds.",
])
async def test_send_later_learns_a_shorter_hold_limit(world, refusal):
    _draft(world)
    world.max_hold_s, world.hold_refusal = 2 * 86400, refusal
    send_at = now() + timedelta(days=5)
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                                         "sendAt": iso(send_at)}))
    assert row["state"] == "pending" and row["attempts"] == 0, row.get("lastError")
    assert world.account("g")["submissions"] == {}
    assert abs(timers._learned_hold_s - 2 * 86400) <= 2
    due = timers.parse_time(row["dueAt"])
    assert abs((due - (send_at - timedelta(seconds=2 * 86400 - timers.HOLD_SAFETY_S))).total_seconds()) <= 2
    # When it is due again, the hold fits.
    world.clock = lambda: due
    with mock.patch.object(timers, "_now", return_value=due):
        row = await queue.run(row)
    assert row["state"] == "done" and len(world.account("g")["submissions"]) == 1


async def test_a_forbidden_mail_from_that_is_not_about_time_fails(world):
    _draft(world)
    world.submission_refusal = {"type": "forbiddenMailFrom", "description": "not one of your addresses"}
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                                         "sendAt": iso(now() + timedelta(days=2))}))
    assert row["state"] == "failed" and "forbiddenMailFrom" in row["lastError"]
    assert timers._learned_hold_s is None


async def test_send_later_submits_with_holduntil_once(world):
    _draft(world)
    send_at = now() + timedelta(days=5)
    queue = FakeQueue()
    row = queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1", "sendAt": iso(send_at)})
    assert (await queue.run(row))["state"] == "done"
    (submission,) = world.account("g")["submissions"].values()
    envelope = submission["envelope"]
    assert envelope["mailFrom"] == {"email": "ana@mailserver.test", "parameters": {"HOLDUNTIL": iso(send_at)}}
    assert {r["email"] for r in envelope["rcptTo"]} == {"a@example.com", "b@example.com", "hidden@example.com"}
    draft = world.account("g")["emails"]["D1"]
    assert draft["mailboxIds"] == {"sent": True} and "$draft" not in draft["keywords"]
    row["state"] = "pending"
    assert (await queue.run(row))["state"] == "done"
    assert len(world.account("g")["submissions"]) == 1


async def test_send_later_at_or_after_the_time_sends_now(world):
    _draft(world)
    queue = FakeQueue()
    row = queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                        "sendAt": iso(now() - timedelta(minutes=5))})
    assert (await queue.run(row))["state"] == "done"
    (submission,) = world.account("g")["submissions"].values()
    assert "envelope" not in submission


async def test_send_later_without_futurerelease_waits_for_the_time(world, monkeypatch):
    _draft(world)
    from tests.next.mail import fake_stalwart

    original = fake_stalwart.session_for

    def no_hold(*args, **kwargs):
        data = original(*args, **kwargs)
        for account in data["accounts"].values():
            account["accountCapabilities"]["urn:ietf:params:jmap:submission"] = {"submissionExtensions": {}}
        return data

    monkeypatch.setattr(fake_stalwart, "session_for", no_hold)
    send_at = now() + timedelta(hours=2)
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                                         "sendAt": iso(send_at)}))
    assert row["state"] == "pending" and row["dueAt"] == iso(send_at)


@pytest.mark.parametrize("change, error", [
    (lambda w: w.account("g")["emails"].pop("D1"), "the draft is gone"),
    (lambda w: w.account("g")["emails"]["D1"]["keywords"].pop("$draft"), "no longer a draft"),
    (lambda w: w.account("g")["identities"].clear(), "identity is gone"),
    (lambda w: w.fail_methods.update({"EmailSubmission/set": {"type": "forbidden"}}), "forbidden"),
])
async def test_send_later_failures_that_retrying_cannot_fix(world, change, error):
    _draft(world)
    change(world)
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                                         "sendAt": iso(now())}))
    assert row["state"] == "failed" and error in row["lastError"]


async def test_mail_server_trouble_is_retried(world):
    _draft(world)
    world.fake.fail_for["/jmap/"] = 503
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                                         "sendAt": iso(now())}))
    assert row["state"] == "pending" and row["attempts"] == 1 and row["lastError"]


async def test_a_refused_password_defers_and_is_flagged(world):
    _draft(world)
    world.fake.users["ana@mailserver.test"]["secret"] = "changed"
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.send_later", {"accountId": "g", "emailId": "D1", "identityId": "I1",
                                                         "sendAt": iso(now())}))
    assert row["state"] == "pending" and row["attempts"] == 0
    assert creds.flag_of(creds.mail_db.conn(), "ana")["source"] == "timers"
    seen = len(world.fake.seen)
    row = await queue.run(row)  # flagged: not tried again
    assert row["state"] == "pending" and len(world.fake.seen) == seen


async def test_people_without_a_mailbox_fail(world):
    queue = FakeQueue()
    row = await queue.run(queue.add("mail.follow_up", {"accountId": "g", "emailId": "S1"}, owner="nobody"))
    assert row["state"] == "failed" and "no mailbox" in row["lastError"]
