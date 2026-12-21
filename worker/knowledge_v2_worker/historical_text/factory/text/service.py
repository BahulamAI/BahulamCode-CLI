"""Trusted internal service for scoped Project Context ingestion and retrieval."""
from collections.abc import Iterable
from pathlib import Path

from .configuration_context import is_configuration_namespace
from .configuration_context.discovery import reserved_path
from .contracts import (
    AccessScope, ExactSelector, IngestionResult, InvalidSelector, SearchRequest, SearchResult, SourceInput,
    validate_label, validate_revision,
)
from .evidence.verification import hydrate
from .parsing.markdown import chunk_project
from .project_context import bm25, exact, fts
from .sources.documents import verify_document, verify_path
from .storage.sqlite import SQLiteIndex


class TextService:
    """Bind a caller-authorized scope for the lifetime of a local index handle."""

    def __init__(self, database: str | Path, scope: AccessScope, *, read_only: bool = False):
        if not isinstance(scope, AccessScope):
            raise TypeError("A trusted internal AccessScope is required")
        if is_configuration_namespace(scope.namespace):
            raise PermissionError("Configuration inventory is unavailable to Project Context retrieval")
        self._scope = scope
        self._index = SQLiteIndex(database, read_only=read_only)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self) -> None:
        self._index.close()

    def ingest(self, sources: Iterable[SourceInput]) -> IngestionResult:
        """Verify and insert a batch atomically. Identical inputs are idempotent."""
        inserted = unchanged = 0
        with self._index.connection as transaction:
            transaction.execute("BEGIN IMMEDIATE")
            for source in sources:
                self._scope.require_repository(source.descriptor.repo)
                document = verify_document(source)
                descriptor = document.descriptor
                if reserved_path(descriptor.path):
                    raise PermissionError("Instruction sources are reserved for Configuration Context")
                repository_id = self._index.repository(self._scope.partition, descriptor.repo)
                if repository_id is None:
                    repository_id = self._index.create_repository(self._scope.partition, descriptor.repo)
                row = self._index.source_row(repository_id, descriptor.revision, descriptor.path)
                if row is not None:
                    if not self._index.describes(row, document):
                        raise ValueError("Conflicting duplicate source record")
                    unchanged += 1
                    continue
                units = tuple(chunk_project(document))
                self._index.insert(repository_id, document, units)
                fts.insert(self._index, repository_id, document, units)
                inserted += 1
        return IngestionResult(inserted, unchanged)

    def retrieve(self, request: SearchRequest, *, strategy: str = "fts-exact") -> SearchResult:
        self._scope.require_repository(request.repo)
        validate_revision(request.revision)
        if request.authority is not None:
            validate_label(request.authority, "authority filter")
        if not isinstance(request.text, str):
            raise TypeError("Query text must be a string")
        if type(request.limit) is not int or not 1 <= request.limit <= 2**63 - 1:
            raise ValueError("Limit must be a positive SQLite integer")
        if strategy not in ("bm25", "fts5", "fts-exact"):
            raise ValueError("Unknown retrieval strategy")
        selector = request.selector
        if selector is not None:
            if strategy != "fts-exact" or not isinstance(selector, ExactSelector):
                raise InvalidSelector("An exact selector requires the fts-exact strategy")
            try:
                verify_path(selector.path)
            except ValueError as error:
                raise InvalidSelector("Invalid selector path") from error
            if type(selector.line) is not int or not 1 <= selector.line <= 2**63 - 1:
                raise InvalidSelector("Selector line must be a positive SQLite integer")
        route = "exact" if selector is not None else "bm25" if strategy == "bm25" else "fts5"
        with self._index.connection as transaction:
            transaction.execute("BEGIN")
            repository_id = self._index.repository(self._scope.partition, request.repo)
            if repository_id is None:
                return SearchResult(route, "no_match", ())
            if selector is not None:
                ids = exact.lookup(self._index, repository_id, request, selector)
            elif strategy == "bm25":
                ids = bm25.rank(self._index, repository_id, request)
            else:
                ids = fts.rank(self._index, repository_id, request)
            evidence = hydrate(self._index, repository_id, self._scope, request, ids)
            if any(reserved_path(item.path) for item in evidence):
                raise PermissionError("Instruction sources are reserved for Configuration Context")
        return SearchResult(route, "matched" if evidence else "no_match", evidence)
