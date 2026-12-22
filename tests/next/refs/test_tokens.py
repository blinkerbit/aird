"""The token parser against the fixture shared with the web (tests/fixtures/ref_tokens.json), and the name rules."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from aird.next.refs import kinds, tokens

FIXTURE = Path(__file__).resolve().parents[2] / "fixtures" / "ref_tokens.json"
CASES = json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_fixture_case(case):
    got = [{"kind": t.kind, "name": t.name, "raw": t.raw} for t in tokens.scan(case["text"])]
    assert got == case["tokens"]


def test_fixture_covers_every_kind_but_contact_and_the_plan_edge_cases():
    seen = {t["kind"] for c in CASES for t in c["tokens"]}
    # Contacts are written with @ and read as people; the resolver falls back to the contact.
    assert seen == set(kinds.KINDS) - {kinds.CONTACT}
    names = {c["name"] for c in CASES}
    for wanted in ("url with double slash", "email address", "inline code", "fenced block", "words ending in signs",
                   "plain-text quoted reply", "backslash keeps a sign as text", "sign alone", "at most 50 tokens",
                   "the same item twice gives two tokens (callers dedupe)", "old chat list sign reads as a tag",
                   "old chat poll sign reads as a list", "run of the same sign", "trailing punctuation"):
        assert wanted in names


def test_raw_is_the_text_at_the_tokens_place():
    for case in CASES:
        for token in tokens.scan(case["text"]):
            assert case["text"][token.start : token.end] == token.raw


def test_find_and_unique():
    text = "$$groceries @ben $$groceries #urgent @ben"
    assert tokens.find(text) == [("list", "groceries"), ("person", "ben"), ("list", "groceries"), ("tag", "urgent"), ("person", "ben")]
    assert tokens.unique(tokens.find(text)) == [("list", "groceries"), ("person", "ben"), ("tag", "urgent")]
    assert tokens.find(None) == [] and tokens.find("") == []  # type: ignore[arg-type]


def test_from_body_keeps_well_formed_tokens_only():
    body = [{"kind": "list", "name": "groceries"}, {"kind": "list", "name": "Bad Name"}, {"kind": "nope", "name": "x"},
            "junk", {"kind": "person", "name": "Dee"}, {"kind": "line", "name": "a/b"}, {"kind": "line", "name": "a"}]
    assert tokens.from_body(body) == [("list", "groceries"), ("person", "Dee"), ("line", "a/b")]
    assert tokens.from_body("nope") == []


@pytest.mark.parametrize(
    ("kind", "name", "ok"),
    [
        ("person", "ben", True), ("person", "Dee", True), ("person", "ben.", False), ("person", ".ben", False),
        ("tag", "urgent", True), ("tag", "Urgent", False), ("tag", "-x", False), ("tag", "q3-review", True),
        ("list", "groceries-nov7-ab12", True), ("list", "Groceries", False), ("list", "a" * 62, False),
        ("line", "list/line", True), ("line", "list", False), ("mail", "invoice-ab12", True), ("nope", "x", False),
    ],
)
def test_valid_name(kind, name, ok):
    assert kinds.valid_name(kind, name) is ok


def test_tag_names_from_display_names():
    assert kinds.tag_name("Q3 Review") == "q3-review"
    assert kinds.tag_name("  To   do ") == "to-do"
    assert kinds.tag_name("C++") == "c"
    assert kinds.tag_name("---") == ""
    assert kinds.tag_name("Café") == "café"


def test_signs_and_words_cover_every_kind():
    assert set(kinds.SIGNS) == set(kinds.KINDS) == set(kinds.WORDS) == set(kinds.ENTITY_KINDS) == set(kinds.LABELS)
    assert kinds.token("list", "groceries") == "$$groceries" and kinds.token("line", "a/b") == "$$a/b"
    assert all(label.startswith("An Aird ") for label in kinds.LABELS.values())
