"""One fault, many journal lines: a kernel report is a header ("page allocation failure", "BUG:", a GPU page fault)
followed by registers, stack frames and memory tables, all logged within the same moment. Judged line by line, one
such report became 21 alerts about "unusual hex values" (2026-12-29). Here the lines after a header belong to it:
they are counted like any others and the rules still see each of them, but only the header is judged, with the first
lines of its report as context."""
from __future__ import annotations

import re
from collections import OrderedDict

CUT = re.compile(r"-+\[ cut here \]-+")
END = re.compile(r"---\[ end (?:trace|Kernel panic)")
HEADER = re.compile(
    r"page allocation failure|\bBUG:|\bOops\b|[Kk]ernel panic|general protection fault|WARNING: (?:CPU:|\S+ at )|"
    r"soft lockup|hard LOCKUP|self-detected stall|detected stalls|blocked for more than \d+ seconds|"
    r"invoked oom-killer|refcount_t:|\b(?:UBSAN|KASAN|KFENCE|KCSAN):|list_(?:add|del) corruption|"
    r"segfault at|^traps: |amdgpu.*(?:page fault|ring \S+ timeout|GPU reset begin)|"
    r"NVRM: Xid|i915.*GPU HANG")
GAP = 2.0      # seconds between two lines of one report
SPAN = 30.0    # a report longer than this is something else that keeps logging
KEEP = 40      # lines of a report shown to the model


class Reports:
    def __init__(self) -> None:
        self.fp = ""                 # the header's pattern while its report is open, else ""
        self.start = self.last = 0.0
        self.cut = False             # "cut here" announces a report; the next line is its header
        self.lines: OrderedDict[str, list[str]] = OrderedDict()   # header's pattern → its latest report

    def line(self, ev: dict) -> str:
        """The pattern of the report this line continues, or "" for a line that stands on its own."""
        if ev["ident"] != "kernel":
            return ""
        ts, msg = ev["ts"], ev["msg"]
        if self.fp and not (-GAP <= ts - self.last <= GAP and ts - self.start <= SPAN):
            self.fp = ""
        if CUT.search(msg):
            self.fp, self.cut, self.last = "", True, ts
            return "cut"             # says nothing by itself, and its header is not known yet
        announced, self.cut = self.cut and abs(ts - self.last) <= GAP, False
        if self.fp:
            head = self.fp
            self.last = max(self.last, ts)
            if ev["fp"] == head:
                return ""            # the same header again, still one report
            if len(self.lines[head]) < KEEP:
                self.lines[head].append(msg[:200])
            if END.search(msg):
                self.fp = ""
            return head
        if announced or HEADER.search(msg):
            self.fp, self.start, self.last = ev["fp"], ts, ts
            self.lines.pop(self.fp, None)
            self.lines[self.fp] = []
            while len(self.lines) > 50:
                self.lines.popitem(last=False)
        return ""

    def of(self, fp: str) -> list[str]:
        return list(self.lines.get(fp, ()))
