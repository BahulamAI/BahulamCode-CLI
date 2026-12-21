"""Acquire verified Text source bytes from an authorized local Git repository."""
from collections.abc import Mapping
from dataclasses import dataclass
import hashlib
from io import BytesIO
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile

from ..configuration_context import is_configuration_namespace
from ..configuration_context.discovery import reserved_path, source_kind, unsupported_format
from ..contracts import AccessScope, Authority, SourceDescriptor, SourceInput
from .documents import verify_document, verify_path


_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_EXTENSIONS = frozenset({".md", ".markdown", ".txt", ".text"})


class GitSourceError(ValueError):
    """The registered repository or pinned Git snapshot could not be read."""


@dataclass(frozen=True)
class GitRegistration:
    repo: str
    path: Path
    git_dir: Path
    common_dir: Path
    object_format: str
    project_context_paths: frozenset[str]


@dataclass(frozen=True)
class GitSourceIssue:
    path: str
    disposition: str
    reason: str


@dataclass(frozen=True)
class GitSnapshot:
    repo: str
    revision: str
    sources: tuple[SourceInput, ...]
    issues: tuple[GitSourceIssue, ...]


def _git(directory: Path, *args: str, input_bytes: bytes | None = None, accept: tuple[int, ...] = (0,)):
    environment = {name: value for name, value in os.environ.items() if not name.upper().startswith("GIT_")}
    environment.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT="0",
                       GIT_OPTIONAL_LOCKS="0", GIT_NO_REPLACE_OBJECTS="1", GIT_NO_LAZY_FETCH="1", GIT_TEMPLATE_DIR="")
    command = ["git", "-c", "credential.helper=", "-c", "protocol.allow=never", "-c", "protocol.file.allow=always",
               "-c", f"core.hooksPath={os.devnull}", "-c", "fetch.recurseSubmodules=false", *args]
    try:
        result = subprocess.run(command, check=False, cwd=directory, env=environment,
                                capture_output=True, input=input_bytes, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise GitSourceError(f"Could not execute Git {args[0]}") from error
    if result.returncode not in accept:
        raise GitSourceError(f"Git {args[0]} failed (exit {result.returncode})")
    return result


def _output_path(repository: Path, *args: str) -> Path:
    text = _git(repository, "rev-parse", *args).stdout.rstrip(b"\r\n")
    try:
        return Path(text.decode("utf-8", errors="strict"))
    except (OSError, ValueError) as error:
        raise GitSourceError("Git returned an unusable repository path") from error


def _revision(repository: Path, selection: str) -> str:
    if (not isinstance(selection, str) or not selection or selection != selection.strip()
            or any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in selection)):
        raise GitSourceError("Supply a branch, tag or full commit ID")
    if selection == "HEAD" or _OID.fullmatch(selection):
        selected = selection
    else:
        if selection.startswith("refs/") and not selection.startswith(("refs/heads/", "refs/tags/")):
            raise GitSourceError("Only branch and tag refs are supported")
        names = [selection] if selection.startswith("refs/") else [f"refs/heads/{selection}", f"refs/tags/{selection}"]
        matches = []
        for name in names:
            if _git(repository, "check-ref-format", name, accept=(0, 1)).returncode != 0:
                raise GitSourceError("Invalid Git branch or tag")
            if _git(repository, "show-ref", "--verify", "--quiet", "--", name, accept=(0, 1)).returncode == 0:
                matches.append(name)
        if len(matches) != 1:
            raise GitSourceError("Missing or ambiguous Git revision, use an explicit branch or tag ref")
        selected = matches[0]
    raw = _git(repository, "rev-parse", "--verify", "--end-of-options", selected + "^{commit}").stdout.strip()
    try:
        revision = raw.decode("ascii")
    except UnicodeError as error:
        raise GitSourceError("Git returned an invalid commit ID") from error
    if not _OID.fullmatch(revision):
        raise GitSourceError("Git returned an invalid commit ID")
    return revision


def _tree(cache: Path, revision: str, allowed_instructions: frozenset[str], *, configuration: bool, run_git=_git):
    eligible, issues = [], []
    listing = run_git(cache, "ls-tree", "-r", "-z", "--full-tree", revision).stdout
    for entry in listing.split(b"\0"):
        if not entry:
            continue
        metadata, path_bytes = entry.split(b"\t", 1)
        mode, kind, object_id = metadata.decode("ascii").split()
        try:
            path = verify_path(path_bytes.decode("utf-8", errors="strict"))
            if any(part.casefold() == ".git" for part in path.split("/")):
                raise ValueError("Git metadata paths are ineligible")
        except (UnicodeError, ValueError):
            issues.append(GitSourceIssue(path_bytes.decode("utf-8", errors="backslashreplace"),
                                         "invalid_path", "Path is not canonical UTF-8"))
            continue
        if configuration and source_kind(path) is None:
            if unsupported_format(path):
                issues.append(GitSourceIssue(path, "unsupported_format", "Instruction format is unsupported"))
            continue
        if kind != "blob" or mode not in {"100644", "100755"}:
            issues.append(GitSourceIssue(path, "unsupported", "Git entry is not a regular file"))
        elif not configuration and reserved_path(path) and path not in allowed_instructions:
            issues.append(GitSourceIssue(path, "excluded", "Reserved for Configuration Context"))
        elif PurePosixPath(path).suffix.casefold() not in _EXTENSIONS:
            issues.append(GitSourceIssue(path, "unsupported", "Expected a Markdown or plain-text extension"))
        else:
            if not _OID.fullmatch(object_id):
                raise GitSourceError("Git returned an invalid blob ID")
            eligible.append((path, object_id))
    return eligible, issues


def _blobs(cache: Path, entries, object_format: str, *, run_git=_git) -> dict[str, bytes]:
    ids = tuple(dict.fromkeys(oid for _, oid in entries))
    if not ids:
        return {}
    request = "".join(oid + "\n" for oid in ids).encode("ascii")
    records = BytesIO(run_git(cache, "cat-file", "--batch", input_bytes=request).stdout)
    blobs = {}
    for oid in ids:
        header = records.readline().rstrip(b"\n").split()
        if header == [oid.encode(), b"missing"]:
            continue
        if len(header) != 3 or header[:2] != [oid.encode(), b"blob"] or not header[2].isdigit():
            raise GitSourceError("Unexpected Git batch object header")
        size = int(header[2])
        content = records.read(size)
        if len(content) != size or records.read(1) != b"\n":
            raise GitSourceError("Git batch object was truncated")
        digest = hashlib.new(object_format, f"blob {size}\0".encode() + content).hexdigest()
        if digest != oid:
            raise GitSourceError("Git blob content does not match its tree identity")
        blobs[oid] = content
    if records.read(1):
        raise GitSourceError("Unexpected trailing Git batch output")
    return blobs


class GitSourceStore:
    """Register trusted local Git sources for one Stage A access scope."""

    def __init__(self, scope: AccessScope, *, workspace_root: str | Path, scratch: str | Path):
        if not isinstance(scope, AccessScope):
            raise TypeError("A trusted internal AccessScope is required")
        self._scope = scope
        self._root = Path(workspace_root).resolve(strict=True)
        if not self._root.is_dir():
            raise ValueError("Workspace root must be a directory")
        self._scratch = self._contained(scratch, strict=False)
        self._scratch.mkdir(parents=True, exist_ok=True)
        self._registrations: dict[str, GitRegistration] = {}

    def _contained(self, value: str | Path, *, strict: bool = True) -> Path:
        path = Path(value)
        if not path.is_absolute() or not Path(os.path.abspath(path)).is_relative_to(self._root):
            raise PermissionError("Git source or scratch path is outside the permitted workspace")
        resolved = path.resolve(strict=strict)
        if not resolved.is_relative_to(self._root):
            raise PermissionError("Git source or scratch path resolves outside the permitted workspace")
        return resolved

    def _registration(self, repo: str, path: str | Path, project_context_paths: frozenset[str]) -> GitRegistration:
        location = self._contained(path)
        if not location.is_dir():
            raise GitSourceError("Register a local Git repository directory")
        bare = _git(location, "rev-parse", "--is-bare-repository").stdout.strip()
        git_dir = self._contained(_output_path(location, "--absolute-git-dir"))
        common_dir = self._contained(_output_path(location, "--path-format=absolute", "--git-common-dir"))
        if bare == b"true":
            if location != git_dir:
                raise GitSourceError("Register the repository root")
        elif bare != b"false" or location != self._contained(_output_path(location, "--show-toplevel")):
            raise GitSourceError("Register the repository root")
        objects = self._contained(common_dir / "objects")
        if (objects / "info" / "alternates").exists():
            raise GitSourceError("Repositories with Git object alternates are unsupported")
        object_format = _git(location, "rev-parse", "--show-object-format").stdout.strip()
        if object_format not in {b"sha1", b"sha256"}:
            raise GitSourceError("Unsupported Git object format")
        return GitRegistration(repo, location, git_dir, common_dir, object_format.decode("ascii"), project_context_paths)

    def register(self, repo: str, path: str | Path, *, project_context_paths=()) -> GitRegistration:
        self._scope.require_repository(repo)
        explicit = frozenset(verify_path(item) for item in project_context_paths)
        record = self._registration(repo, path, explicit)
        if repo in self._registrations and self._registrations[repo] != record:
            raise GitSourceError("Repository identity is already registered with different source settings")
        self._registrations[repo] = record
        return record

    def acquire(self, repo: str, selection: str, *, authorities: Mapping[str, Authority] | None = None) -> GitSnapshot:
        """Resolve a local ref and acquire verified eligible documents from that commit."""
        self._scope.require_repository(repo)
        record = self._registrations.get(repo)
        if record is None:
            raise GitSourceError("Register the Git repository before acquiring a snapshot")
        if record != self._registration(repo, record.path, record.project_context_paths):
            raise GitSourceError("The registered Git repository changed")
        metadata = dict(authorities or {})
        for path, authority in metadata.items():
            verify_path(path)
            if not isinstance(authority, Authority):
                raise ValueError("Source authority must be verified or unknown")
        revision = _revision(record.path, selection)
        scratch = self._contained(self._scratch)
        with tempfile.TemporaryDirectory(prefix="git-snapshot-", dir=scratch) as directory:
            cache = Path(directory)
            _git(cache, "init", "--bare", "--quiet", f"--object-format={record.object_format}")
            _git(cache, "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
                 "--", str(record.path), revision)
            if _revision(cache, revision) != revision:
                raise GitSourceError("Acquired Git commit differs from the pinned revision")
            entries, issues = _tree(cache, revision, record.project_context_paths,
                                    configuration=is_configuration_namespace(self._scope.namespace))
            blobs = _blobs(cache, entries, record.object_format)
        sources = []
        for path, oid in entries:
            if oid not in blobs:
                issues.append(GitSourceIssue(path, "unreadable", "Pinned Git blob is missing"))
                continue
            content = blobs[oid]
            descriptor = SourceDescriptor(repo, revision, path, hashlib.sha256(content).hexdigest(), len(content),
                                          f"git:{repo}@{revision}:{path}", metadata.get(path, Authority()))
            source = SourceInput(descriptor, content)
            try:
                verify_document(source)
            except UnicodeDecodeError:
                issues.append(GitSourceIssue(path, "unreadable", "Pinned source is not strict UTF-8"))
            else:
                sources.append(source)
        return GitSnapshot(repo, revision, tuple(sources), tuple(sorted(issues, key=lambda issue: issue.path)))
