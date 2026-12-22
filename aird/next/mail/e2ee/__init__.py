""""Encrypt my stored mail": a per-person switch (flag ``e2ee``, off by default).

When a person turns it on (Profile → Mail), their browser makes an OpenPGP
key, seals the private half in their ``self:<user>`` space and sends the
public half here; Aird registers it on their Stalwart account and sets
``encryptionAtRest`` to it, so Stalwart stores new mail encrypted (PGP/MIME).
Aird Mail opens it in the browser. Other Aird people's browsers can look the
key up (signed by the owner's account keys) and encrypt to it before sending.

* :mod:`.store`: the switch and the keys (tables ``mail_e2ee``, ``mail_e2ee_keys``).
* :mod:`.checks`: what a browser's key must look like.
* :mod:`.atrest`: the Stalwart calls, through Aird's admin path.
* :mod:`.handlers`: the routes. :mod:`.push`: "Encrypted" in new-mail pushes.
"""

from __future__ import annotations


def routes() -> list[tuple[str, type]]:
    from aird.next.mail.e2ee.handlers import routes as _routes

    return _routes()
