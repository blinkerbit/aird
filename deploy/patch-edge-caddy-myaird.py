#!/usr/bin/env python3
"""Add myaird.com to the edge Caddy site block (same routes as dx6si)."""
from pathlib import Path

p = Path("/opt/edge/caddy/Caddyfile")
text = p.read_text()
if "http://myaird.com:80" in text or "myaird.com:80" in text:
    print("myaird.com already in Caddy site block")
    raise SystemExit(0)

old = "http://dx6si.aiccloud.online:80 {"
new = "http://dx6si.aiccloud.online:80, http://myaird.com:80 {"
if old not in text:
    raise SystemExit("expected site block http://dx6si.aiccloud.online:80 { not found")
p.write_text(text.replace(old, new, 1))
print("added http://myaird.com:80 to Caddy site block")
