"""What an IP address in a log line is, worked out here so that the model doesn't guess: it took a container's own
10.89.x address for an outside visitor (2026-12-29)."""
from __future__ import annotations

import ipaddress
import re

FOUND = re.compile(r"(?<![\w.:])(?:(?:\d{1,3}\.){3}\d{1,3}|(?=[0-9a-fA-F]*:[0-9a-fA-F]*:)[0-9a-fA-F:]{3,39})(?![\w:]|\.\d)")


def describe(text: str, networks: dict[str, str]) -> str:
    """One address → what it is, or "" when the text isn't one."""
    try:
        ip = ipaddress.ip_address(text)
    except ValueError:
        return ""
    if ip.is_loopback:
        return "this machine itself (loopback)"
    if ip.is_unspecified:
        return "no particular address (any)"
    best, label = -1, ""
    for cidr, name in networks.items():
        try:
            net = ipaddress.ip_network(cidr, strict=False)
        except ValueError:
            continue
        if ip.version == net.version and ip in net and net.prefixlen > best:
            best, label = net.prefixlen, name
    if label:
        return label
    if ip.is_link_local:
        return "link-local: the same network cable or Wi-Fi"
    if ip.is_multicast:
        return "multicast"
    if ip.is_global:
        return "a public internet address"
    return "a private (local network) address"


def in_texts(texts: list[str], networks: dict[str, str], most: int = 6) -> list[str]:
    out: dict[str, str] = {}
    for t in texts:
        for m in FOUND.finditer(t):
            if m.group(0) not in out and (what := describe(m.group(0), networks)):
                out[m.group(0)] = what
    return [f"{ip} is {what}" for ip, what in list(out.items())[:most]]
