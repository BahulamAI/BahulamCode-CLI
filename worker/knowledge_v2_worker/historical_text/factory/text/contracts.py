"""Stable source, evidence and request contracts."""
from dataclasses import dataclass, field
import hashlib
import json
import re


_REVISION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,199}")
_MOVING_REFS = {"head", "main", "master", "latest", "working-tree", "worktree"}


def stable(*values):
    return hashlib.sha256(json.dumps(values, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def validate_label(value: str, name: str) -> None:
    if (not isinstance(value, str) or not value or value != value.strip()
            or any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in value)):
        raise ValueError(f"Invalid {name}")


def validate_revision(revision: str) -> None:
    if (not isinstance(revision, str) or not _REVISION.fullmatch(revision)
            or revision.casefold() in _MOVING_REFS):
        raise ValueError("A pinned source revision is required")


@dataclass(frozen=True)
class AccessScope:
    """Owner/project/namespace grant supplied by a trusted internal caller."""

    owner: str
    project: str
    namespace: str
    repositories: frozenset[str]

    def __post_init__(self):
        for name in ("owner", "project", "namespace"):
            validate_label(getattr(self, name), name)
        if isinstance(self.repositories, (str, bytes)):
            raise ValueError("Repositories must be a collection of repository identities")
        repositories = frozenset(self.repositories)
        for repo in repositories:
            validate_label(repo, "repository identity")
        object.__setattr__(self, "repositories", repositories)

    @property
    def partition(self) -> tuple[str, str, str]:
        return self.owner, self.project, self.namespace

    def require_repository(self, repo: str) -> None:
        validate_label(repo, "repository identity")
        if repo not in self.repositories:
            raise PermissionError("Repository is outside the authorized scope")


@dataclass(frozen=True)
class Authority:
    """Caller-verified authority and the evidence supporting that designation."""

    value: str = "unknown"
    provenance: str | None = None

    def __post_init__(self):
        validate_label(self.value, "authority")
        if self.provenance is not None:
            validate_label(self.provenance, "authority provenance")
        if self.value != "unknown" and self.provenance is None:
            raise ValueError("Known authority requires verified provenance")


@dataclass(frozen=True)
class SourceDescriptor:
    repo: str
    revision: str
    path: str
    sha256: str
    byte_length: int
    source: str
    authority: Authority = field(default_factory=Authority)


@dataclass(frozen=True)
class SourceInput:
    descriptor: SourceDescriptor
    content: bytes


@dataclass(frozen=True)
class Document:
    id: str
    descriptor: SourceDescriptor
    content: bytes
    lines: tuple[str, ...]


@dataclass(frozen=True)
class Unit:
    id: str
    document_id: str
    heading: str
    start: int
    end: int
    text: str

    def rendered(self, path: str) -> str:
        return f"{path}\n{self.heading}\n{self.text}"


class InvalidSelector(ValueError):
    """The exact source selector is malformed or incompatible with the strategy."""


@dataclass(frozen=True)
class ExactSelector:
    path: str
    line: int


@dataclass(frozen=True)
class SearchRequest:
    repo: str
    revision: str
    text: str = ""
    authority: str | None = None
    selector: ExactSelector | None = None
    limit: int = 10


@dataclass(frozen=True)
class Citation:
    id: str
    document_id: str
    repo: str
    revision: str
    path: str
    sha256: str
    byte_length: int
    source: str
    authority: Authority
    heading: str
    start: int
    end: int
    text: str


@dataclass(frozen=True)
class SearchResult:
    route: str
    disposition: str
    evidence: tuple[Citation, ...]


@dataclass(frozen=True)
class IngestionResult:
    inserted: int
    unchanged: int
