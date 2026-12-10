"""Tags for the new web app: the reader's user tags, who is on them, and what they label.

Hooks for ``aird.next.register``:

``routes()``
    ``/api/next/tags`` and ``/api/next/tags/<id>[/items]`` (see
    :mod:`aird.next.tags.handlers`). Like the old Tags page they need no flag
    or plugin: anyone signed in has tags.

User tags live in :mod:`aird.db.user_tags` (``user_tags``,
``user_tag_members``, ``user_tag_links``); the old Tags page, Browse, the
poll, list and meeting dialogs and the shell's tag field all use the same
rows. Colours are stored as hex and named here by the theme's tag colours
(``TagColor`` in the wire contract; see :mod:`aird.next.tags.colors`).
"""

from __future__ import annotations

from typing import Any


def routes() -> list[Any]:
    from aird.next.tags.handlers import routes as tags_routes

    return tags_routes()
