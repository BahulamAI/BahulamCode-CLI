"""Direct source lookup without lexical scoring or fallback."""
from ..contracts import ExactSelector, SearchRequest
from ..storage.sqlite import SQLiteIndex


def lookup(index: SQLiteIndex, repository_id: int, request: SearchRequest, selector: ExactSelector) -> list[str]:
    sql = """SELECT e.id FROM documents d
             JOIN evidence e ON e.repository_id = d.repository_id AND e.document_id = d.id
             WHERE d.repository_id = ? AND d.revision = ? AND d.path = ?
                   AND e.start <= ? AND e.end >= ?"""
    params = [repository_id, request.revision, selector.path, selector.line, selector.line]
    if request.authority is not None:
        sql += " AND d.authority = ?"
        params.append(request.authority)
    sql += " ORDER BY e.id LIMIT ?"
    return [row["id"] for row in index.connection.execute(sql, (*params, request.limit))]
