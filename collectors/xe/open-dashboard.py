#!/usr/bin/python3
"""Sign in to the local Observe AI review dashboard with viewer rights."""

import http.client, json, subprocess
from identity import ROOT as root

token = dict(line.split("=", 1) for line in (root / ".env").read_text().splitlines())[
    "VIEWER"
]
api = http.client.HTTPConnection("127.0.0.1", 4990, timeout=4)
api.request(
    "POST",
    "/api/auth/code",
    b"{}",
    {"Authorization": "Bearer " + token, "Content-Type": "application/json"},
)
res = api.getresponse()
if res.status != 200:
    raise SystemExit("Viewer sign-in failed (HTTP %s)" % res.status)
url = "http://127.0.0.1:4990/?conversation=1#code=" + json.load(res)["code"]
raise SystemExit(
    subprocess.call(
        ["xdg-open", url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
)
