"""The page's CSP with end-to-end encryption on (aird/core/csp.py)."""

from __future__ import annotations

from unittest import mock

from aird.core import csp


def _with(e2ee: bool, calls: bool):
    return (
        mock.patch("aird.next.keys.enabled", lambda: e2ee),
        mock.patch("aird.plugins.calls.is_calls_enabled", lambda: calls),
    )


def test_flag_off_and_calls_off_is_unchanged():
    a, b = _with(False, False)
    with a, b:
        assert csp.script_src("n") == "'self' 'nonce-n'"
        assert "blob:" not in csp.connect_src()


def test_e2ee_allows_webassembly_but_not_blob_scripts():
    a, b = _with(True, False)
    with a, b:
        src = csp.script_src("n")
    assert "'wasm-unsafe-eval'" in src
    assert "blob:" not in src


def test_e2ee_with_calls_keeps_the_calls_policy_once():
    a, b = _with(True, True)
    with a, b:
        src = csp.script_src("n")
    assert src == "'self' 'nonce-n' blob: 'wasm-unsafe-eval'"


def test_e2ee_lets_the_page_read_its_own_blob_urls():
    a, b = _with(True, False)
    with a, b:
        connect = csp.connect_src()
    assert connect.startswith("'self' blob:")


def test_a_broken_flag_lookup_counts_as_off():
    def boom():
        raise RuntimeError("no flags")

    with mock.patch("aird.next.keys.enabled", boom), mock.patch("aird.plugins.calls.is_calls_enabled", lambda: False):
        assert csp.script_src("n") == "'self' 'nonce-n'"
        assert "blob:" not in csp.connect_src()
