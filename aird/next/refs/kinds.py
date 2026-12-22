"""The reference kinds: their signs, their words in ``/r/<word>/<name>``, and what a name may be.

See docs/references-api.md §1. A token is a sign followed by a name:

======== ====== ================= ==================================================
kind     sign   EntityKind        name
======== ====== ================= ==================================================
person   ``@``  person            Aird username (``[A-Za-z0-9_.-]``, trailing dots off)
group    ``@@`` group             registry short name
tag      ``#``  tags.tag          the tag's name, lower-cased, spaces as ``-``
list     ``$$`` lists.list        the list's slug
line     ``$$`` lists.item        ``<list slug>/<registry short name of the line>``
poll     ``%%`` polls.poll        the poll's slug
meet     ``//`` meet.room         the meeting's slug
mail     ``>>`` mail.email        registry short name
event    ``!!`` calendar.event    registry short name
file     ``~/`` files.path        registry short name
contact  ``@``  contacts.card     registry short name (``@`` tokens fall back to it)
======== ====== ================= ==================================================
"""

from __future__ import annotations

import re
import unicodedata

PERSON = "person"
GROUP = "group"
TAG = "tag"
LIST = "list"
LINE = "line"
POLL = "poll"
MEET = "meet"
MAIL = "mail"
EVENT = "event"
FILE = "file"
CONTACT = "contact"

KINDS: tuple[str, ...] = (PERSON, GROUP, TAG, LIST, LINE, POLL, MEET, MAIL, EVENT, FILE, CONTACT)

SIGNS: dict[str, str] = {
    PERSON: "@",
    GROUP: "@@",
    TAG: "#",
    LIST: "$$",
    LINE: "$$",
    POLL: "%%",
    MEET: "//",
    MAIL: ">>",
    EVENT: "!!",
    FILE: "~/",
    CONTACT: "@",
}

#: The word in ``/r/<word>/<name>`` (and the word prefix ``<word>:`` in text boxes) is the kind itself.
WORDS: dict[str, str] = {kind: kind for kind in KINDS}

ENTITY_KINDS: dict[str, str] = {
    PERSON: "person",
    GROUP: "group",
    TAG: "tags.tag",
    LIST: "lists.list",
    LINE: "lists.item",
    POLL: "polls.poll",
    MEET: "meet.room",
    MAIL: "mail.email",
    EVENT: "calendar.event",
    FILE: "files.path",
    CONTACT: "contacts.card",
}

#: Kinds whose names Aird mints in ``ref_names`` (the rest use slugs, usernames or tag names).
MINTED: frozenset[str] = frozenset({GROUP, LINE, MAIL, EVENT, FILE, CONTACT})
#: Someone's own item: only its owner opens it, others only through a share.
PERSONAL: frozenset[str] = frozenset({MAIL, EVENT, FILE, CONTACT})
#: Minted names everyone shares (whoever mints first); personal kinds are minted per owner.
SHARED_NAMES: frozenset[str] = frozenset({GROUP, LINE})

#: What the signed-out ``/r/`` page calls it ("An Aird list"); never the item's own title.
LABELS: dict[str, str] = {
    PERSON: "An Aird person",
    GROUP: "An Aird group",
    TAG: "An Aird tag",
    LIST: "An Aird list",
    LINE: "An Aird list item",
    POLL: "An Aird poll",
    MEET: "An Aird meeting",
    MAIL: "An Aird email",
    EVENT: "An Aird event",
    FILE: "An Aird file",
    CONTACT: "An Aird contact",
}

SHORT_MAX = 61
PERSON_MAX = 64
TAG_MAX = 64
SHORT_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,60}")
PERSON_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}")


def is_word_char(ch: str) -> bool:
    """A letter, mark or digit of any script, or ``_`` (JS: ``/[\\p{L}\\p{M}\\p{N}_]/u``)."""
    return ch == "_" or unicodedata.category(ch)[0] in "LMN"


def is_tag_char(ch: str) -> bool:
    return ch == "-" or is_word_char(ch)


def tag_name(display: str) -> str:
    """The token name of a tag called *display*: lower-cased, spaces as ``-``, other signs dropped.

    Empty when nothing of the name can be written in a token.
    """
    words = "-".join(str(display or "").lower().split())
    kept = "".join(ch for ch in words if is_tag_char(ch))
    while kept and (kept[0] == "-" or unicodedata.category(kept[0]).startswith("M")):
        kept = kept[1:]
    return kept[:TAG_MAX]


def valid_name(kind: str, name: str) -> bool:
    """Whether *name* can follow *kind*'s sign (what :mod:`aird.next.refs.tokens` would read)."""
    if not isinstance(name, str) or kind not in SIGNS:
        return False
    if kind == PERSON:
        return bool(PERSON_RE.fullmatch(name)) and not name.endswith(".")
    if kind == TAG:
        return 0 < len(name) <= TAG_MAX and tag_name(name) == name
    if kind == LINE:
        head, sep, tail = name.partition("/")
        return bool(sep) and bool(SHORT_RE.fullmatch(head)) and bool(SHORT_RE.fullmatch(tail))
    return bool(SHORT_RE.fullmatch(name))


def token(kind: str, name: str) -> str:
    """The text of a reference: ``$$groceries-nov7-ab12``."""
    return SIGNS[kind] + name
