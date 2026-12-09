"""Live topics: who may follow what, and the shape of what is sent."""

from __future__ import annotations

import pytest

from aird.next import flags, live


@pytest.fixture
def area_registry(monkeypatch):
    monkeypatch.setattr(live, "_areas", {})
    monkeypatch.setattr(live, "_transport", None)
    on: set[str] = {"mail_client"}
    monkeypatch.setattr(flags, "enabled", lambda name: name in on)
    return on


def test_accepts_only_allowed_topics(area_registry):
    seen = []
    live.register_area(
        live.TopicArea(
            "mail",
            authorize=lambda user, scope: scope == f"acct-{user}",
            flag="mail_client",
            on_subscribe=lambda user, scopes: seen.append((user, scopes)),
        )
    )
    live.register_area(live.TopicArea("drive", authorize=lambda u, s: True, plugin="onedrive"))
    topics = ["mail:acct-ana", "mail:acct-ben", "Mail:x", "nope:1", 42, "mail:acct-ana", "drive"]
    assert live.accept_topics("ana", topics) == ["mail:acct-ana"]
    assert seen == [("ana", frozenset({"acct-ana"}))]


def test_flag_off_drops_the_area(area_registry):
    live.register_area(live.TopicArea("mail", authorize=lambda u, s: True, flag="mail_client"))
    area_registry.clear()
    assert live.accept_topics("ana", ["mail:acct-ana"]) == []


def test_a_failing_authorize_refuses(area_registry):
    def broken(user, scope):
        raise RuntimeError("x")

    live.register_area(live.TopicArea("mail", authorize=broken))
    assert live.accept_topics("ana", ["mail"]) == []


def test_topic_count_is_capped(area_registry):
    live.register_area(live.TopicArea("t", authorize=lambda u, s: True))
    topics = [f"t:{i}" for i in range(live.MAX_TOPICS + 10)]
    assert len(live.accept_topics("ana", topics)) == live.MAX_TOPICS


def test_area_names_are_unique(area_registry):
    first = live.TopicArea("mail", authorize=lambda u, s: True)
    live.register_area(first)
    live.register_area(first)  # same object again is fine
    with pytest.raises(ValueError):
        live.register_area(live.TopicArea("mail", authorize=lambda u, s: False))
    with pytest.raises(ValueError):
        live.register_area(live.TopicArea("Bad-Name", authorize=lambda u, s: True))


def test_publishing_without_transport_is_a_no_op(area_registry):
    assert live.publish_state("ana", "mail:a1", {"Email": "s1"}) is False
    assert live.notify("ana", kind="mail.new", title="Hi")


def test_bad_messages_are_refused(area_registry):
    with pytest.raises(ValueError):
        live.publish_state("ana", "Mail Topic", {})
    with pytest.raises(ValueError):
        live.publish_presence("ana", "mail:a1", user={"username": "ben"}, state="typing")
    with pytest.raises(ValueError):
        live.notify("ana", kind="Mail", title="x")
    with pytest.raises(ValueError):
        live.notify("ana", kind="mail.new", title="x", url="https://evil.example")
    with pytest.raises(ValueError):
        live.notify("ana", kind="mail.new", title="x", url="//evil.example")


def test_a_failing_transport_does_not_raise(area_registry, monkeypatch):
    def broken(user, payload):
        raise ConnectionError("gone")

    monkeypatch.setattr(live, "_transport", broken)
    assert live.publish_state("ana", "mail:a1", {"Email": "s1"}) is False
