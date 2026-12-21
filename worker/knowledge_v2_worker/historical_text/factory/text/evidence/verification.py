"""Revalidate scope, source bytes and returned evidence before delivery."""
from ..contracts import AccessScope, Citation, SearchRequest, SourceInput, stable
from ..parsing.markdown import chunk_project
from ..sources.documents import verify_document
from ..storage.sqlite import SQLiteIndex
from .provenance import citation


def hydrate(index: SQLiteIndex, repository_id: int, scope: AccessScope, request: SearchRequest, ids: list[str]) -> tuple[Citation, ...]:
    scope.require_repository(request.repo)
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate evidence identifiers")
    result = []
    verified_documents = {}
    for item in ids:
        row = index.evidence_row(repository_id, item)
        if row is None:
            raise ValueError("Missing evidence source")
        if (tuple(row[name] for name in ("owner", "project", "namespace")) != scope.partition
                or row["repo"] != request.repo or row["revision"] != request.revision
                or (request.authority is not None and row["authority"] != request.authority)):
            raise ValueError("Evidence does not match authorized request scope")
        source_id = row["document_id"]
        if source_id not in verified_documents:
            descriptor, content = index.document_row(row, request.repo)
            document = verify_document(SourceInput(descriptor, content))
            if document.id != source_id:
                raise ValueError("Document identity mismatch")
            verified_documents[source_id] = document, {unit.id: unit for unit in chunk_project(document)}
        document, units = verified_documents[source_id]
        start, end = row["start"], row["end"]
        if type(start) is not int or type(end) is not int or not 1 <= start <= end <= len(document.lines):
            raise ValueError("Evidence line range is invalid")
        if request.selector is not None and (document.descriptor.path != request.selector.path
                                             or not start <= request.selector.line <= end):
            raise ValueError("Evidence does not match exact selector")
        text = "\n".join(document.lines[start - 1:end])
        if text != row["text"] or row["evidence_id"] != item or item != stable(source_id, start, end):
            raise ValueError("Evidence text or identity is invalid")
        unit = units.get(item)
        if unit is None or unit.heading != row["heading"]:
            raise ValueError("Evidence heading or chunk boundary is invalid")
        result.append(citation(document, unit))
    return tuple(result)
