"""Build the public evidence value from verified document and span metadata."""
from ..contracts import Citation, Document, Unit


def citation(document: Document, unit: Unit) -> Citation:
    source = document.descriptor
    return Citation(unit.id, document.id, source.repo, source.revision, source.path, source.sha256,
                    source.byte_length, source.source, source.authority, unit.heading, unit.start, unit.end, unit.text)
