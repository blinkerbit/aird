"""Reading references out of text: the same rules as the web's ``findTokens`` (web/src/lib/refs/parse.ts).

Both sides are checked against one fixture, ``tests/fixtures/ref_tokens.json``;
when a rule changes, change the fixture first. The rules (docs/references-api.md §1):

* A token is a sign, then a name (see :mod:`aird.next.refs.kinds`). Word
  prefixes (``list:``) only open suggestions while typing; they are never
  tokens in stored text.
* A sign counts only at the start of a word: at the start of the text, or
  after whitespace (JavaScript's ``\\s``) or one of ``([{"'``. So signs inside
  words (``wow!!``, ``US$$``, ``100%%``, ``a@b.com``) and escaped signs
  (``\\$$``) are text.
* Never inside a URL (``scheme://…`` or ``www.…`` up to the next space), an
  inline ``code`` span (one line) or a fenced code block (to the closing fence,
  or the end of the text).
* A run of the same sign (``$$$``, ``@@@``, ``##``, ``>>>``) is text.
* The name follows the sign directly, so ``>> quoted`` and a sign alone are text.
  Trailing ``.,!?;:`` is not part of a name; the word must end there: a letter,
  digit, ``_``, or one of ``/@\\$%#~`` right after the name (``$$Groceries``,
  ``~/docs/a``, ``@ben@x.org``, ``$$a$$b``), or after its trailing punctuation
  (``~/report.pdf``), makes it text. ``$$<list>/<line>`` is a line.
* Names longer than a kind allows (61 for short names, 64 for usernames and
  tags) are text, never cut short.
* At most :data:`MAX_TOKENS` tokens per text; any after that stay text.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import NamedTuple

from aird.next.refs import kinds

MAX_TOKENS = 50
#: JavaScript's ``\s``, so both sides agree on what whitespace is.
WHITESPACE = frozenset("\t\n\v\f\r       　﻿" + "".join(chr(c) for c in range(0x2000, 0x200B)))
OPENERS = frozenset("([{\"'")
TRAILING = frozenset(".,!?;:")
#: Right after a name, these mean the word goes on (a path, an address, another sign), so it is no token.
CONTINUES = frozenset("/@\\$%#~")
_NOT_SPACE = "[^" + "".join(sorted(WHITESPACE)).replace("\\", "\\\\").replace("]", "\\]") + "]"
_URL_RE = re.compile(
    r"(?<![A-Za-z0-9+.\-])[A-Za-z][A-Za-z0-9+.\-]*://" + _NOT_SPACE + "*"
    r"|(?<![A-Za-z0-9.\-])[Ww][Ww][Ww]\." + _NOT_SPACE + "*"
)
_FENCE_RE = re.compile(r"```[\s\S]*?(?:```|\Z)")
_INLINE_RE = re.compile(r"`[^`\n]+`")
#: Signs, longest first, and the kind each one reads as.
_SIGNS: tuple[tuple[str, str], ...] = (
    ("@@", kinds.GROUP),
    ("$$", kinds.LIST),
    ("%%", kinds.POLL),
    ("//", kinds.MEET),
    (">>", kinds.MAIL),
    ("!!", kinds.EVENT),
    ("~/", kinds.FILE),
    ("@", kinds.PERSON),
    ("#", kinds.TAG),
)
_FIRST = frozenset(sign[0] for sign, _kind in _SIGNS)


class Token(NamedTuple):
    kind: str
    name: str
    #: Where the token is in the text (Python string indices) and its exact text.
    start: int
    end: int
    raw: str


def _excluded(text: str) -> list[tuple[int, int]]:
    """Spans no token may start in or overlap: code blocks, inline code, URLs."""
    spans: list[tuple[int, int]] = []
    rest = list(text)
    for match in _FENCE_RE.finditer(text):
        spans.append(match.span())
        for i in range(*match.span()):
            rest[i] = "\0"
    blanked = "".join(rest)
    for match in _INLINE_RE.finditer(blanked):
        spans.append(match.span())
        for i in range(*match.span()):
            rest[i] = "\0"
    blanked = "".join(rest)
    for match in _URL_RE.finditer(blanked):
        spans.append(match.span())
    return spans


def _overlaps(spans: list[tuple[int, int]], start: int, end: int) -> bool:
    return any(lo < end and start < hi for lo, hi in spans)


def _at_word_start(text: str, i: int) -> bool:
    return i == 0 or text[i - 1] in WHITESPACE or text[i - 1] in OPENERS


def _run(text: str, j: int, allowed) -> int:
    while j < len(text) and allowed(text[j]):
        j += 1
    return j


def _short_char(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("0" <= ch <= "9") or ch == "-"


def _person_char(ch: str) -> bool:
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z") or ("0" <= ch <= "9") or ch in "_.-"


def _short_name(text: str, j: int) -> int:
    """End of a short name starting at *j*, or -1."""
    end = _run(text, j, _short_char)
    if end == j or text[j] == "-" or end - j > kinds.SHORT_MAX:
        return -1
    return end


def _word_ends(text: str, k: int) -> bool:
    """Whether the word ends at *k* (after trailing ``.,!?;:``), so the name before it is a token."""
    if k < len(text) and (kinds.is_word_char(text[k]) or text[k] in CONTINUES):
        return False
    m = k
    while m < len(text) and text[m] in TRAILING:
        m += 1
    return not (m > k and m < len(text) and (kinds.is_word_char(text[m]) or text[m] in CONTINUES))


def _name(text: str, kind: str, j: int) -> tuple[str, str, int] | None:
    """(kind, name, end) of the name starting at *j*, or None when there is none."""
    if j >= len(text):
        return None
    if kind == kinds.PERSON:
        end = _run(text, j, _person_char)
        while end > j and text[end - 1] == ".":
            end -= 1
        name = text[j:end]
        if not name or name[0] in ".-" or len(name) > kinds.PERSON_MAX:
            return None
        return (kind, name, end) if _word_ends(text, end) else None
    if kind == kinds.TAG:
        end = _run(text, j, kinds.is_tag_char)
        name = text[j:end]
        if not name or name[0] == "-" or not kinds.is_word_char(name[0]) or len(name) > kinds.TAG_MAX:
            return None
        if kinds.tag_name(name) != name.lower():
            return None
        return (kind, name.lower(), end) if _word_ends(text, end) else None
    end = _short_name(text, j)
    if end < 0:
        return None
    if kind == kinds.LIST and end < len(text) and text[end] == "/":
        tail = _short_name(text, end + 1)
        if tail > 0 and _word_ends(text, tail):
            return (kinds.LINE, text[j:end] + "/" + text[end + 1 : tail], tail)
        return None
    return (kind, text[j:end], end) if _word_ends(text, end) else None


def scan(text: str, limit: int = MAX_TOKENS) -> list[Token]:
    """Every token in *text*, in order (repeats included), at most *limit*."""
    if not isinstance(text, str) or not text:
        return []
    spans = _excluded(text)
    found: list[Token] = []
    i = 0
    size = len(text)
    while i < size and len(found) < limit:
        ch = text[i]
        if ch not in _FIRST or not _at_word_start(text, i):
            i += 1
            continue
        sign, kind = next(((s, k) for s, k in _SIGNS if text.startswith(s, i)), ("", ""))
        if not sign:
            i += 1
            continue
        j = i + len(sign)
        if j < size and text[j] == sign[-1]:
            # A run of the same sign ($$$, @@@, ##): text. Skip the whole run.
            while j < size and text[j] == sign[-1]:
                j += 1
            i = j
            continue
        named = _name(text, kind, j)
        if named is None or _overlaps(spans, i, named[2]):
            i += 1
            continue
        kind, name, end = named
        found.append(Token(kind, name, i, end, text[i:end]))
        i = end
    return found


def find(text: str) -> list[tuple[str, str]]:
    """``[(kind, name)]`` of every token in *text*, in order, repeats included, at most 50."""
    return [(t.kind, t.name) for t in scan(text)]


def unique(tokens: Iterable[tuple[str, str]]) -> list[tuple[str, str]]:
    """*tokens* without repeats, in first-seen order."""
    return list(dict.fromkeys((str(k), str(n)) for k, n in tokens))


def from_body(raw: object, limit: int = 200) -> list[tuple[str, str]]:
    """Tokens from a request body (``[{kind, name}]``), keeping only well-formed ones; at most *limit*."""
    out: list[tuple[str, str]] = []
    if not isinstance(raw, list):
        return out
    for item in raw[:limit]:
        if not isinstance(item, dict):
            continue
        kind, name = item.get("kind"), item.get("name")
        if isinstance(kind, str) and isinstance(name, str) and kinds.valid_name(kind, name):
            out.append((kind, name))
    return out
