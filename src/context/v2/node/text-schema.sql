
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
