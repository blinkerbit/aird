"""The look of the server-rendered pages that stay: sign-in, password pages, errors.

``login``, ``admin_login``, ``mandatory_password``, ``reset_password``,
``token_verification`` and ``error`` are still rendered by their old handlers
(other clients rely on them: aird-cli scrapes ``/login``, the Android app signs
in through it). They look like the new web app: each template calls
:func:`head_tags` for the new app's stylesheet (themes, tokens and the
``auth-*`` classes from ``web/src/apps/profile/server-pages.css``) and
:func:`logo` for the mark. They load no script of the old UI, so they keep
working after it is deleted; what little script they need is inline, with the
page's CSP nonce.

Templates use them like this::

    {% from aird.next.account.pages import head_tags, logo, page_script %}
    {% raw head_tags(handler) %}        (in <head>)
    {% raw logo(handler) %}             (top of the card)
    {% raw page_script(handler) %}      (end of <body>)

:func:`page_script` gives every page the same small behaviours, switched on
with data attributes: ``data-reveal="<input id>"`` shows or hides a password,
``data-busy-form`` marks a sent form busy until the next page arrives,
``data-tabs="<sessionStorage key>"`` on a ``role=tablist`` switches the panels
its tabs name in ``aria-controls`` (remembering ``data-tab`` for the browser
tab, as the old pages did), ``data-paste="<field id>"`` pastes the clipboard
into a field, and ``data-same-as="<input id>"`` (with ``data-same-note``)
flags a repeated password that differs.
"""

from __future__ import annotations

import html
import logging
from typing import Any

logger = logging.getLogger(__name__)

#: Enough to keep a page readable when the new app's build is missing (a
#: checkout nobody built yet): one column, real buttons and fields.
FALLBACK_CSS = """
.auth-page{min-height:100vh;display:grid;place-items:center;padding:1.5rem;font-family:system-ui,sans-serif}
.auth-card{width:100%;max-width:26rem}
.auth-card input,.auth-card textarea,.auth-card button{font:inherit}
"""

WORDMARK_SVG = (
    '<svg class="auth-wordmark" viewBox="0 0 118 40" fill="none" aria-hidden="true" focusable="false">'
    '<text x="0" y="31" font-family="Nunito, \'Segoe UI\', system-ui, sans-serif" font-size="34" '
    'font-weight="700" letter-spacing="-0.03em" fill="currentColor">aird</text></svg>'
)


PAGE_JS = """
(function () {
  'use strict';
  var byId = function (id) { return document.getElementById(id); };
  document.querySelectorAll('[data-reveal]').forEach(function (button) {
    button.addEventListener('click', function () {
      var input = byId(button.getAttribute('data-reveal'));
      if (!input) return;
      var show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      button.textContent = show ? 'Hide' : 'Show';
      button.setAttribute('aria-pressed', show ? 'true' : 'false');
      input.focus();
    });
  });
  document.querySelectorAll('form[data-busy-form]').forEach(function (form) {
    form.addEventListener('submit', function () {
      var button = form.querySelector('button[type="submit"]');
      if (!button) return;
      setTimeout(function () { button.setAttribute('aria-busy', 'true'); button.disabled = true; }, 0);
    });
  });
  document.querySelectorAll('[data-tabs]').forEach(function (list) {
    var key = list.getAttribute('data-tabs');
    var tabs = Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));
    function choose(tab, focus, remember) {
      tabs.forEach(function (other) {
        var on = other === tab;
        other.setAttribute('aria-selected', on ? 'true' : 'false');
        other.tabIndex = on ? 0 : -1;
        var panel = byId(other.getAttribute('aria-controls'));
        if (panel) panel.hidden = !on;
      });
      if (remember) { try { sessionStorage.setItem(key, tab.getAttribute('data-tab')); } catch (e) { /* private mode */ } }
      if (focus) tab.focus();
    }
    tabs.forEach(function (tab, index) {
      tab.addEventListener('click', function () { choose(tab, false, true); });
      tab.addEventListener('keydown', function (event) {
        var step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        choose(tabs[(index + step + tabs.length) % tabs.length], true, true);
      });
    });
    var saved = null;
    try { saved = sessionStorage.getItem(key); } catch (e) { /* private mode */ }
    tabs.forEach(function (tab) { if (tab.getAttribute('data-tab') === saved) choose(tab, false, false); });
  });
  document.querySelectorAll('[data-paste]').forEach(function (button) {
    var field = byId(button.getAttribute('data-paste'));
    if (!field || !navigator.clipboard || !navigator.clipboard.readText) { button.hidden = true; return; }
    var label = button.textContent;
    button.addEventListener('click', function () {
      navigator.clipboard.readText().then(function (text) {
        field.value = (text || '').trim();
        button.textContent = 'Pasted';
        setTimeout(function () { button.textContent = label; }, 1500);
      }, function () {
        button.textContent = 'Paste it yourself';
        field.focus();
      });
    });
  });
  document.querySelectorAll('input[data-same-as]').forEach(function (again) {
    var first = byId(again.getAttribute('data-same-as'));
    var note = byId(again.getAttribute('data-same-note') || '');
    if (!first) return;
    function check() {
      var differs = !!again.value && first.value !== again.value;
      again.setCustomValidity(differs ? 'The two passwords are different.' : '');
      if (note) note.textContent = differs ? 'The two passwords are different.' : '';
      if (again.parentElement) again.parentElement.classList.toggle('auth-input-invalid', differs);
    }
    first.addEventListener('input', check);
    again.addEventListener('input', check);
  });
})();
"""


def _nonce(handler: Any) -> str:
    try:
        return html.escape(str(handler.get_csp_nonce()), quote=True)
    except Exception:
        return ""


def _stylesheet() -> str:
    try:
        from aird.next import shell

        build = shell.current_build()
    except Exception:
        logger.debug("no build for the server pages' stylesheet", exc_info=True)
        return ""
    if build is None or not build.app_css:
        return ""
    href = html.escape(shell.APP_URL + build.app_css, quote=True)
    return f'<link rel="stylesheet" href="{href}">'


def head_tags(handler: Any) -> str:
    """The stylesheet tags for one of these pages (call inside ``<head>``)."""
    nonce = _nonce(handler)
    nonce_attr = f' nonce="{nonce}"' if nonce else ""
    return f"{_stylesheet()}<style{nonce_attr}>{FALLBACK_CSS}</style>"


def page_script(handler: Any) -> str:
    """The pages' shared behaviours (see the module notes), as one inline script."""
    nonce = _nonce(handler)
    nonce_attr = f' nonce="{nonce}"' if nonce else ""
    return f"<script{nonce_attr}>{PAGE_JS}</script>"


def logo(handler: Any) -> str:
    """The Aird mark and wordmark (the PNG mark the PWA icons use, and the word as text)."""
    try:
        src = html.escape(handler.static_url("img/logo-icon.png"), quote=True)
    except Exception:
        src = "/static/img/logo-icon.png"
    return f'<span class="auth-brand" aria-label="Aird"><img class="auth-mark" src="{src}" alt="" aria-hidden="true">{WORDMARK_SVG}</span>'
