"""Scoped SQLite document, span and repository index storage."""
from pathlib import Path
import sqlite3

from ..contracts import Authority, Document, SourceDescriptor, Unit


SCHEMA = """
CREATE TABLE repositories (
    id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL,
    project TEXT NOT NULL,
    namespace TEXT NOT NULL,
    repo TEXT NOT NULL,
    UNIQUE(owner, project, namespace, repo)
);
CREATE TABLE documents (
    repository_id INTEGER NOT NULL REFERENCES repositories(id),
    id TEXT NOT NULL,
    revision TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    byte_length INTEGER NOT NULL,
    source TEXT NOT NULL,
    authority TEXT NOT NULL,
    authority_provenance TEXT,
    content BLOB NOT NULL,
    PRIMARY KEY(repository_id, id),
    UNIQUE(repository_id, revision, path)
);
CREATE TABLE evidence (
    repository_id INTEGER NOT NULL,
    id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    heading TEXT NOT NULL,
    start INTEGER NOT NULL CHECK(start >= 1),
    end INTEGER NOT NULL CHECK(end >= start),
    text TEXT NOT NULL,
    PRIMARY KEY(repository_id, id),
    FOREIGN KEY(repository_id, document_id) REFERENCES documents(repository_id, id)
);
CREATE INDEX evidence_by_document ON evidence(repository_id, document_id, start, end);
"""


def fts_table(repository_id: int) -> str:
    if type(repository_id) is not int or repository_id < 1:
        raise ValueError("Invalid internal repository index key")
    return f"documents_fts_{repository_id}"


class SQLiteIndex:
    def __init__(self, path: str | Path, *, read_only: bool = False):
        location = Path(path).resolve().as_uri() + "?mode=ro" if read_only else path
        self.connection = sqlite3.connect(location, uri=read_only)
        self.connection.row_factory = sqlite3.Row
        try:
            self.connection.execute("PRAGMA foreign_keys = ON")
            with self.connection:
                self.connection.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
                version = self.connection.execute("PRAGMA user_version").fetchone()[0]
                if version == 0 and not read_only:
                    if self.connection.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone():
                        raise ValueError("Database is not a Text Stage A index")
                    for statement in SCHEMA.strip().split(";"):
                        if statement.strip():
                            self.connection.execute(statement)
                    self.connection.execute("PRAGMA user_version = 1")
                elif version != 1 or not self.connection.execute(
                    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'repositories'"
                ).fetchone():
                    raise ValueError("Unsupported Text Stage A index")
        except BaseException:
            self.connection.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self) -> None:
        self.connection.close()

    def repository(self, partition: tuple[str, str, str], repo: str) -> int | None:
        row = self.connection.execute(
            "SELECT id FROM repositories WHERE owner = ? AND project = ? AND namespace = ? AND repo = ?",
            (*partition, repo),
        ).fetchone()
        return row["id"] if row is not None else None

    def create_repository(self, partition: tuple[str, str, str], repo: str) -> int:
        identifier = self.connection.execute(
            "INSERT INTO repositories(owner, project, namespace, repo) VALUES (?, ?, ?, ?)",
            (*partition, repo),
        ).lastrowid
        table = fts_table(identifier)
        self.connection.execute(
            f"CREATE VIRTUAL TABLE {table} USING fts5(id UNINDEXED, revision UNINDEXED, authority UNINDEXED, content)"
        )
        return identifier

    def source_row(self, repository_id: int, revision: str, path: str) -> sqlite3.Row | None:
        return self.connection.execute(
            "SELECT * FROM documents WHERE repository_id = ? AND revision = ? AND path = ?",
            (repository_id, revision, path),
        ).fetchone()

    @staticmethod
    def describes(row: sqlite3.Row, document: Document) -> bool:
        return (row["id"] == document.id
                and SQLiteIndex.document_row(row, document.descriptor.repo) == (document.descriptor, document.content))

    @staticmethod
    def document_row(row: sqlite3.Row, repo: str) -> tuple[SourceDescriptor, bytes]:
        authority = Authority(row["authority"], row["authority_provenance"])
        return SourceDescriptor(repo, row["revision"], row["path"], row["sha256"],
                                row["byte_length"], row["source"], authority), row["content"]

    def insert(self, repository_id: int, document: Document, units: tuple[Unit, ...]) -> None:
        source = document.descriptor
        self.connection.execute(
            """INSERT INTO documents(repository_id, id, revision, path, sha256, byte_length, source,
                                      authority, authority_provenance, content)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (repository_id, document.id, source.revision, source.path, source.sha256, source.byte_length,
             source.source, source.authority.value, source.authority.provenance, document.content),
        )
        self.connection.executemany(
            "INSERT INTO evidence(repository_id, id, document_id, heading, start, end, text) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ((repository_id, item.id, item.document_id, item.heading, item.start, item.end, item.text) for item in units),
        )

    def lexical_rows(self, repository_id: int):
        return self.connection.execute(
            """SELECT e.id, e.heading, e.text, d.path, d.revision, d.authority FROM evidence e
               JOIN documents d ON d.repository_id = e.repository_id AND d.id = e.document_id
               WHERE e.repository_id = ?""",
            (repository_id,),
        )

    def evidence_row(self, repository_id: int, item: str) -> sqlite3.Row | None:
        return self.connection.execute(
            """SELECT e.id AS evidence_id, e.document_id, e.heading, e.start, e.end, e.text,
                      d.*, r.owner, r.project, r.namespace, r.repo
               FROM evidence e
               JOIN documents d ON d.repository_id = e.repository_id AND d.id = e.document_id
               JOIN repositories r ON r.id = d.repository_id
               WHERE e.repository_id = ? AND e.id = ?""",
            (repository_id, item),
        ).fetchone()
