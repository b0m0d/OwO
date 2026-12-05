#!/usr/bin/env python3
"""Render the two scoped image locations into an existing OwO vhost."""
import json
import re
import sys
from pathlib import Path

source, output, policy = map(Path, sys.argv[1:])
size = json.loads(policy.read_text(encoding="utf-8"))["max_multimodal_request_bytes"]
mib, remainder = divmod(size, 1024 * 1024)
if remainder or not 1 <= mib <= 32:
    raise SystemExit("Expected a bounded whole-MiB hosted request limit")
original = source.read_text(encoding="utf-8")
pattern = r"(?m)^    location \^~ /account/api/ \{\n(?P<body>(?:        [^\n]*\n)+)    \}"
matches = list(re.finditer(pattern, original))
if len(matches) != 1:
    raise SystemExit("Expected one generic OwO account API location")
match = matches[0]
body = match.group("body")
if body.count("client_max_body_size 4k;") != 1 or "proxy_pass http://127.0.0.1:8790;" not in body:
    raise SystemExit("Generic account API configuration changed; re-audit")
blocks = []
for mode in ("chat", "work"):
    route = f"/account/api/hosted/{mode}/completions"
    if re.search(r"location\s+=\s+" + re.escape(route) + r"\s*\{", original):
        raise SystemExit(f"Duplicate exact location: {route}")
    blocks.append(
        f"    location = {route} {{\n"
        + body.replace("client_max_body_size 4k;", f"client_max_body_size {mib}m;")
        + "    }\n\n"
    )
with output.open("x", encoding="utf-8", newline="\n") as staged:
    staged.write(original[:match.start()] + "".join(blocks) + original[match.start():])
