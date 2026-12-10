"""The wire schema and the gateway allowlist: the server's half of the contract."""

from __future__ import annotations

import pytest

from aird.next import contracts, live

fastjsonschema = pytest.importorskip("fastjsonschema")

_validators: dict[str, object] = {}


def validate(name: str, value: object) -> None:
    if name not in _validators:
        _validators[name] = fastjsonschema.compile(contracts.definition(name))
    _validators[name](value)  # raises JsonSchemaException


def test_every_definition_compiles():
    for name in contracts.wire_schema()["definitions"]:
        validate_fn = fastjsonschema.compile(contracts.definition(name))
        assert callable(validate_fn)


def test_unknown_definition_is_an_error():
    with pytest.raises(KeyError):
        contracts.definition("NoSuchThing")


REFUSED_PREFIXES = (
    "PushSubscription/",
    "x:Account/",
    "x:Domain/",
    "x:AppPassword/",
    "x:ApiKey/",
    "x:Passkey/",
    "x:OAuthGrant/",
    "x:PublicKey/",
    "x:SystemSettings/",
)


def test_allowlist_never_lets_account_control_through():
    allowed = contracts.allowed_jmap_methods()
    assert "Email/get" in allowed and "Core/echo" in allowed
    assert "Principal/set" not in allowed
    assert not [m for m in allowed if m.startswith(REFUSED_PREFIXES)]
    data = contracts.gateway_allowlist()
    overlap = set(data["allowed"]) & set(data["alwaysRefused"]["methods"])
    assert not overlap, f"allowed and refused at once: {sorted(overlap)}"


def test_allowlist_follows_the_day_one_checks():
    # Stalwart 1.2.2 answers unknownMethod for these (mail-server day-one check).
    unsupported = {"SieveScript/changes", "x:MailRule/changes", "x:BlockedSender/changes", "x:SafeSender/changes", "x:MaskedEmail/changes"}
    assert not unsupported & contracts.allowed_jmap_methods()
    # A client Sieve script and Aird's mail rules switch each other off.
    guard = contracts.gateway_allowlist()["argumentGuards"]["SieveScript/set"]
    assert "onSuccessActivateScript" in guard and "onSuccessDeactivateScript" in guard


def test_allowlist_entries_are_well_formed():
    import re

    shape = re.compile(r"^(x:)?[A-Z][A-Za-z]+/[a-z][A-Za-z]+$")
    data = contracts.gateway_allowlist()
    bad = [m for m in data["allowed"] if not shape.match(m)]
    assert not bad
    assert len(set(data["allowed"])) == len(data["allowed"]), "duplicate methods"


@pytest.fixture
def sent(monkeypatch):
    messages: list[tuple[str, dict]] = []
    monkeypatch.setattr(live, "_transport", lambda user, payload: messages.append((user, payload)))
    return messages


def test_live_messages_match_the_schema(sent):
    assert live.publish_state("ana", "mail:a1", {"Email": "s1", "Mailbox": "s2"}, account_id="a1")
    assert live.publish_presence(
        "ana", "mail:a1", user={"username": "ben", "name": "Ben"}, state="replying",
        ref={"kind": "mail.thread", "id": "T1"},
    )
    nid = live.notify("ana", kind="mail.new", title="Ben", body="Lunch?", url="/mail?thread=T1")
    assert [user for user, _ in sent] == ["ana", "ana", "ana"]
    validate("LiveState", sent[0][1])
    validate("LivePresence", sent[1][1])
    validate("Notify", sent[2][1])
    assert sent[2][1]["notifyId"] == nid


def test_samples_of_client_messages_match_the_schema():
    validate("LiveSubscribe", {"type": "live_subscribe", "topics": ["mail:a1", "settings"]})
    validate(
        "LivePresenceSend",
        {"type": "live_presence", "topic": "mail:a1", "state": "viewing"},
    )
    with pytest.raises(fastjsonschema.JsonSchemaException):
        validate("LiveSubscribe", {"type": "live_subscribe", "topics": ["Not A Topic"]})


def test_free_busy_carries_busy_blocks_only():
    validate(
        "FreeBusy",
        {
            "from": "2026-12-14T00:00:00Z",
            "to": "2026-12-21T00:00:00Z",
            "people": {
                "ben": {"status": "ok", "busy": [{"start": "2026-12-14T09:00:00Z", "end": "2026-12-14T10:30:00Z"}]},
                "cleo@example.test": {"status": "unavailable", "busy": []},
            },
        },
    )
    # Nothing about the events themselves may ride along.
    for extra in ({"title": "1:1 with HR"}, {"location": "Room 4"}, {"eventId": "e1"}):
        block = {"start": "2026-12-14T09:00:00Z", "end": "2026-12-14T10:30:00Z", **extra}
        with pytest.raises(fastjsonschema.JsonSchemaException):
            validate("FreeBusyBlock", block)
    with pytest.raises(fastjsonschema.JsonSchemaException):
        validate("FreeBusyPerson", {"status": "ok", "busy": [], "calendars": ["Work"]})
    with pytest.raises(fastjsonschema.JsonSchemaException):
        validate("FreeBusyBlock", {"start": "2026-12-14 09:00", "end": "2026-12-14T10:30:00Z"})


def test_calendar_subscriptions_keep_their_shape():
    subscription = {
        "id": "s1",
        "url": "https://example.test/team.ics",
        "name": "Team",
        "account": "a1",
        "calendarId": "c9",
        "refreshMinutes": 360,
        "color": "#1a2b3c",
        "state": "ok",
        "lastFetched": "2026-12-10T08:00:00Z",
        "lastError": None,
        "eventCount": 12,
        "skippedCount": 0,
        "createdCalendar": True,
    }
    validate("CalendarSubscriptionList", {"subscriptions": [subscription]})
    validate("CalendarSubscriptionCreate", {"url": "webcal://example.test/team.ics", "name": "Team", "color": "#1A2B3C"})
    validate("CalendarSubscriptionUpdate", {"refreshMinutes": 10080, "color": None})
    validate("CalendarImportUrlRequest", {"url": "https://example.test/once.ics"})
    validate("CalendarImportUrlResult", {"blobId": "b1", "type": "text/calendar", "size": 2048})
    validate("CalendarFeedRefreshPayload", {"subscriptionId": "s1"})
    # Stored colours are lower case; refreshes run at most hourly and at least weekly.
    for bad in ({"color": "#1A2B3C"}, {"refreshMinutes": 5}, {"state": "fetching"}, {"token": "x"}):
        with pytest.raises(fastjsonschema.JsonSchemaException):
            validate("CalendarSubscription", {**subscription, **bad})
    for name, value in (
        ("CalendarSubscriptionCreate", {"name": "No address"}),
        ("CalendarSubscriptionUpdate", {"url": "https://example.test/other.ics"}),
        ("CalendarImportUrlResult", {"blobId": "b1", "type": "text/html", "size": 1}),
    ):
        with pytest.raises(fastjsonschema.JsonSchemaException):
            validate(name, value)
    assert "calendar.feed_refresh" in contracts.wire_schema()["definitions"]["TimerKind"]["enum"]


def test_calendar_principals_and_holidays_keep_their_shape():
    principal = {"id": "b", "username": "ana", "name": "Ana Silva", "address": "ana@example.test"}
    validate("CalendarPrincipalList", {"principals": [principal, {"id": "c"}]})
    validate(
        "CalendarHolidayList",
        {
            "holidays": [
                {"date": "2026-01-26", "name": "Republic Day", "kind": "national"},
                {"date": "2026-04-14", "name": "Tamil New Year", "kind": "state"},
                {"date": "2026-03-04", "name": "Holi", "kind": "optional"},
            ],
            "regions": [{"code": "TN", "name": "Tamil Nadu"}],
        },
    )
    validate("CalendarHolidayList", {"holidays": [], "regions": []})  # no list for that year
    for name, value in (
        ("CalendarPrincipal", {"id": "a b"}),  # JMAP ids only
        ("CalendarPrincipal", {"id": "b", "secret": "x"}),
        ("CalendarPrincipalList", {"principals": [{"id": str(n)} for n in range(21)]}),
        ("CalendarHoliday", {"date": "26-01-2026", "name": "Republic Day", "kind": "national"}),
        ("CalendarHoliday", {"date": "2026-01-26", "name": "Republic Day", "kind": "bank"}),
        ("CalendarHolidayRegion", {"code": "tamil-nadu", "name": "Tamil Nadu"}),
        ("CalendarHolidayList", {"holidays": []}),
    ):
        with pytest.raises(fastjsonschema.JsonSchemaException):
            validate(name, value)
