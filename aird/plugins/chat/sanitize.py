"""HTML sanitization for chat messages.

Bodies are plain text, or a small HTML subset the web composer writes: inline
strong, em, u, s, code and links, line breaks, lists and tables. Old and pasted
b, i, del and strike are kept as strong, em and s. No attributes but a link's
href, title and rel; links are http(s) or mailto only (bleach's default).
"""

from __future__ import annotations

import re

import bleach

_ALLOWED_TAGS = [
    "p",
    "br",
    "strong",
    "em",
    "u",
    "s",
    "a",
    "code",
    "ul",
    "ol",
    "li",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    # Read as their modern names below.
    "b",
    "i",
    "del",
    "strike",
]
_ALLOWED_ATTRS = {"a": ["href", "title", "rel"]}
_ALLOWED_PROTOCOLS = ["http", "https", "mailto"]
_MAX_BODY_CHARS = 32_000
_RENAMES = {"b": "strong", "i": "em", "del": "s", "strike": "s"}
_RENAME_RE = re.compile(r"<(/?)(b|i|del|strike)>")


def sanitize_chat_html(raw: str | None) -> str:
    if not raw:
        return ""
    text = str(raw)[:_MAX_BODY_CHARS]
    cleaned = bleach.clean(
        text,
        tags=_ALLOWED_TAGS,
        attributes=_ALLOWED_ATTRS,
        protocols=_ALLOWED_PROTOCOLS,
        strip=True,
    )
    # bleach writes the kept tags back without attributes, so a plain match is enough.
    cleaned = _RENAME_RE.sub(lambda m: f"<{m.group(1)}{_RENAMES[m.group(2)]}>", cleaned)
    return cleaned.strip()


_CELL_GAP_RE = re.compile(r"</t[dh]>\s*(?=<t[dh][\s>])", re.I)
_ITEM_RE = re.compile(r"<li\b[^>]*>", re.I)
_LINE_RE = re.compile(r"<br\s*/?>|</(?:p|div|li|tr)>|<(?:ul|ol|table)\b[^>]*>", re.I)


def plain_text(html: str) -> str:
    """A body as text: lines kept, list items as "• …", table cells between " | "."""
    text = _CELL_GAP_RE.sub(" | ", html or "")
    text = _ITEM_RE.sub("• ", text)
    text = _LINE_RE.sub("\n", text)
    # Escaped as before (&amp;, &lt;): readers unescape previews themselves.
    text = bleach.clean(text, tags=[], strip=True)
    lines = [" ".join(line.split()) for line in text.split("\n")]
    return "\n".join(line for line in lines if line)


def plain_preview(html: str, limit: int = 120) -> str:
    """One line for previews and notifications: lines, items and rows run on with spaces."""
    text = " ".join(plain_text(html).split())
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + "…"
