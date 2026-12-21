"""Heading-aware source spans with the historical fenced-block behavior."""
from collections.abc import Iterator
import re

from ..contracts import Document, Unit, stable


HEADING = re.compile(r"^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")


def unit(document: Document, start: int, end: int, heading: str) -> Unit:
    return Unit(stable(document.id, start, end), document.id, heading, start, end,
                "\n".join(document.lines[start - 1:end]))


def chunk_project(document: Document) -> Iterator[Unit]:
    heading = ""
    first, length, marker = 1, 0, None
    for number, line in enumerate(document.lines, 1):
        fence = FENCE.match(line)
        if fence:
            if marker is None:
                marker = fence[1][0]
            elif fence[1][0] == marker:
                marker = None
        hit = HEADING.match(line) if marker is None else None
        if number > first and (hit or (length + len(line) > 1300 and marker is None)):
            if any(value.strip() for value in document.lines[first - 1:number - 1]):
                yield unit(document, first, number - 1, heading)
            first, length = number, 0
        if hit:
            heading = hit[2]
        length += len(line) + 1
    if first <= len(document.lines) and any(value.strip() for value in document.lines[first - 1:]):
        yield unit(document, first, len(document.lines), heading)
