"""Trusted internal Project Context retrieval."""
from .contracts import (
    AccessScope, Authority, Citation, ExactSelector, IngestionResult, SearchRequest,
    SearchResult, SourceDescriptor, SourceInput,
)
from .service import TextService

__all__ = [
    "AccessScope", "Authority", "Citation", "ExactSelector", "IngestionResult",
    "SearchRequest", "SearchResult", "SourceDescriptor", "SourceInput", "TextService",
]
