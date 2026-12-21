"""Native FTS5 lexical ranking using historical hexadecimal token encoding."""
from ..contracts import Document, SearchRequest, Unit
from ..parsing.tokenization import tokenize
from ..storage.sqlite import SQLiteIndex, fts_table


def fts_term(term: str) -> str:
    return "z" + term.encode().hex()


def encode_unit(unit: Unit, path: str) -> str:
    return " ".join(map(fts_term, tokenize(unit.rendered(path))))


def insert_encoded(index: SQLiteIndex, repository_id: int, document: Document, spans) -> None:
    table = fts_table(repository_id)
    source = document.descriptor
    index.connection.executemany(
        f"INSERT INTO {table}(id, revision, authority, content) VALUES (?, ?, ?, ?)",
        ((item.id, source.revision, source.authority.value, content) for item, content in spans),
    )


def insert(index: SQLiteIndex, repository_id: int, document: Document, units: tuple[Unit, ...]) -> None:
    insert_encoded(index, repository_id, document, ((unit, encode_unit(unit, document.descriptor.path)) for unit in units))


def rank(index: SQLiteIndex, repository_id: int, request: SearchRequest) -> list[str]:
    search = " OR ".join(sorted({fts_term(term) for term in tokenize(request.text)})[:120])
    if not search:
        return []
    table = fts_table(repository_id)
    sql = f"SELECT id FROM {table} WHERE {table} MATCH ? AND revision = ?"
    params = [search, request.revision]
    if request.authority is not None:
        sql += " AND authority = ?"
        params.append(request.authority)
    sql += f" ORDER BY bm25({table}), id LIMIT ?"
    return [row["id"] for row in index.connection.execute(sql, (*params, request.limit))]
