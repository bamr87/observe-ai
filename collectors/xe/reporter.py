"""One-way machine reports. No jobs advertised, no remote actions."""

from http.client import HTTPConnection
from pathlib import Path
import json
import os
import platform
import shutil
import time

from identity import ROOT


def resource(kind, name, used, total):
    pct = round(100 * used / total, 1)
    return dict(
        name=name,
        kind=kind,
        used=used,
        total=total,
        pct=pct,
        level=2 if pct >= 95 else 1 if pct >= 85 else 0,
    )


def snapshot():
    mem = {
        line.split(":")[0]: int(line.split()[1]) * 1024
        for line in Path("/proc/meminfo").read_text().splitlines()
    }
    disk = shutil.disk_usage(Path.home())
    return dict(
        version=1,
        machine="xe",
        every=30,
        sent_at=time.time(),
        facts=dict(
            os=platform.system(),
            kernel=platform.release(),
            cpus=os.cpu_count(),
            load=os.getloadavg(),
            uptime=float(Path("/proc/uptime").read_text().split()[0]),
        ),
        resources=[
            resource(
                "memory", "RAM", mem["MemTotal"] - mem["MemAvailable"], mem["MemTotal"]
            ),
            resource("disk", "Home", disk.used, disk.total),
        ],
    )


def report():
    token = (ROOT.parent / "xe-machine").read_text().strip()
    api = HTTPConnection("127.0.0.1", 4990, timeout=5)
    try:
        api.request(
            "POST",
            "/api/machines/report",
            json.dumps(snapshot()),
            {"Content-Type": "application/json", "Authorization": "Bearer " + token},
        )
        res = api.getresponse()
        res.read()
        if res.status != 200:
            raise RuntimeError(f"Machine report HTTP {res.status}")
    finally:
        api.close()


if __name__ == "__main__":
    while True:
        report()
        time.sleep(30)
