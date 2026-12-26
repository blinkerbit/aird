"""The sign-in pages' brand label must be allowed on its element (axe: aria-prohibited-attr)."""

import re

from aird.next.account.pages import logo


class _Handler:
    def static_url(self, path):
        raise RuntimeError("no static path in tests")


def test_brand_label_span_has_img_role():
    markup = logo(_Handler())
    span = re.match(r'<span class="auth-brand"([^>]*)>', markup)
    assert span is not None, f"expected an auth-brand span, got: {markup[:120]}"
    attrs = span.group(1)
    assert 'aria-label="Aird"' in attrs, f"expected aria-label on span, got attrs: {attrs!r}"
    assert 'role="img"' in attrs, f"expected role=\"img\" on the labelled span, got attrs: {attrs!r}"
