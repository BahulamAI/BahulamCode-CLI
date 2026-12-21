"""Revision diffs and verified reuse for detached Stage A indexes."""
from collections import defaultdict
from dataclasses import asdict, dataclass
from pathlib import Path

from ..contracts import AccessScope, SourceDescriptor, SourceInput, Unit, stable
from ..parsing.markdown import chunk_project
from ..project_context import fts
from ..sources.documents import verify_document
from .sqlite import SQLiteIndex, fts_table


class GenerationIntegrityError(ValueError):
    """A source manifest or generation artifact failed validation."""


@dataclass(frozen=True)
class ChangeSet:
    added: tuple[str, ...]
    modified: tuple[str, ...]
    deleted: tuple[str, ...]
    renamed: tuple[tuple[str, str], ...]
    authority_changed: tuple[str, ...]


@dataclass(frozen=True)
class Reuse:
    documents: int = 0
    spans: int = 0
    encoded_spans: int = 0


@dataclass(frozen=True)
class IndexedSource:
    source: SourceInput
    spans: tuple[tuple[Unit, str], ...]


def changes(previous: dict[str, SourceDescriptor], current: dict[str, SourceDescriptor]) -> ChangeSet:
    removed = previous.keys() - current.keys()
    added = current.keys() - previous.keys()
    old_by_hash, new_by_hash = defaultdict(list), defaultdict(list)
    for path in removed:
        old_by_hash[previous[path].sha256].append(path)
    for path in added:
        new_by_hash[current[path].sha256].append(path)
    renamed = tuple(sorted((paths[0], new_by_hash[digest][0]) for digest, paths in old_by_hash.items()
                           if len(paths) == 1 and len(new_by_hash.get(digest, ())) == 1))
    pairs = [(path, path) for path in previous.keys() & current.keys()] + list(renamed)
    authority = sorted(new for old, new in pairs if previous[old].authority != current[new].authority)
    modified = sorted(path for path in previous.keys() & current.keys()
                      if previous[path].sha256 != current[path].sha256)
    return ChangeSet(tuple(sorted(added - {new for _, new in renamed})), tuple(modified),
                     tuple(sorted(removed - {old for old, _ in renamed})), renamed, tuple(authority))


def read_sources(path: Path, scope: AccessScope, repo: str) -> dict[str, IndexedSource]:
    with SQLiteIndex(path, read_only=True) as index:
        db = index.connection
        repo_id = index.repository(scope.partition, repo)
        if repo_id is None:
            raise GenerationIntegrityError("Generation index has no scoped repository")
        table = fts_table(repo_id)
        groups = defaultdict(list)
        for row in db.execute(
            f"""SELECT e.*, tokens.content AS encoded FROM evidence e JOIN {table} tokens ON tokens.id = e.id
                WHERE e.repository_id = ? ORDER BY e.start, e.end""", (repo_id,),
        ):
            unit = Unit(row["id"], row["document_id"], row["heading"], row["start"], row["end"], row["text"])
            groups[unit.document_id].append((unit, row["encoded"]))
        return {row["path"]: IndexedSource(SourceInput(*index.document_row(row, repo)), tuple(groups[row["id"]]))
                for row in db.execute("SELECT * FROM documents WHERE repository_id = ?", (repo_id,))}


def _verify_staged(index: SQLiteIndex, repo_id: int, repo: str, expected: dict[str, IndexedSource]) -> None:
    db = index.connection
    table = fts_table(repo_id)
    if (db.execute("PRAGMA integrity_check").fetchone()[0] != "ok"
            or db.execute("PRAGMA foreign_key_check").fetchone() is not None):
        raise GenerationIntegrityError("Staged index failed SQLite integrity checks")
    db.execute(f"INSERT INTO {table}({table}) VALUES ('integrity-check')")
    actual_docs = {row["path"]: (row["id"], SourceInput(*index.document_row(row, repo)))
                   for row in db.execute("SELECT * FROM documents WHERE repository_id = ?", (repo_id,))}
    expected_docs = {path: (stable("project", repo, row.source.descriptor.revision, path,
                                   row.source.descriptor.sha256), row.source) for path, row in expected.items()}
    actual_spans = [tuple(row) for row in db.execute(
        "SELECT id, document_id, heading, start, end, text FROM evidence WHERE repository_id = ? ORDER BY id",
        (repo_id,),
    )]
    actual_fts = [tuple(row) for row in db.execute(f"SELECT id, revision, authority, content FROM {table} ORDER BY id")]
    spans = sorted((unit.id, unit.document_id, unit.heading, unit.start, unit.end, unit.text)
                   for row in expected.values() for unit, _ in row.spans)
    encoded = sorted((unit.id, row.source.descriptor.revision, row.source.descriptor.authority.value, tokens)
                     for row in expected.values() for unit, tokens in row.spans)
    if actual_docs != expected_docs or actual_spans != spans or actual_fts != encoded:
        raise GenerationIntegrityError("Staged index differs from its verified source and evidence rows")


def build_index(path: Path, scope: AccessScope, repo: str, sources: dict[str, SourceInput],
                previous: dict[str, IndexedSource], *, source_only: bool = False) -> Reuse:
    by_digest = {row.source.descriptor.sha256: row for row in previous.values()}
    reused = spans_reused = encoded_reused = 0
    expected = {}
    with SQLiteIndex(path) as index, index.connection as transaction:
        transaction.execute("BEGIN IMMEDIATE")
        repo_id = index.create_repository(scope.partition, repo)
        for name, source in sorted(sources.items()):
            prior = by_digest.get(source.descriptor.sha256)
            same_path = previous.get(name)
            if same_path is not None and same_path.source.content == source.content:
                prior = same_path
            if prior is not None and prior.source.content != source.content:
                prior = None
            if prior is not None:
                source = SourceInput(source.descriptor, prior.source.content)
            document = verify_document(source)
            if source_only:
                reused += int(prior is not None)
                spans = ()
            elif prior is None:
                spans = tuple((unit, fts.encode_unit(unit, name)) for unit in chunk_project(document))
            else:
                reused += 1
                spans_reused += len(prior.spans)
                rebound = tuple((Unit(stable(document.id, unit.start, unit.end), document.id, unit.heading,
                                      unit.start, unit.end, unit.text), tokens) for unit, tokens in prior.spans)
                if name == prior.source.descriptor.path:
                    encoded_reused += len(rebound)
                    spans = rebound
                else:
                    spans = tuple((unit, fts.encode_unit(unit, name)) for unit, _ in rebound)
            index.insert(repo_id, document, tuple(unit for unit, _ in spans))
            fts.insert_encoded(index, repo_id, document, spans)
            expected[name] = IndexedSource(source, spans)
        _verify_staged(index, repo_id, repo, expected)
    return Reuse(reused, spans_reused, encoded_reused)


def manifest_sources(sources: dict[str, SourceInput]):
    return [asdict(source.descriptor) for _, source in sorted(sources.items())]
