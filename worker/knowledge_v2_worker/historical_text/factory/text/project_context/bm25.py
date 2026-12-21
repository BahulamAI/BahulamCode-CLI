"""Reference BM25 with repository-wide term statistics."""
from collections import Counter, defaultdict
import math

from ..contracts import SearchRequest
from ..parsing.tokenization import tokenize
from ..storage.sqlite import SQLiteIndex


def ordered(scores, limit: int) -> list[str]:
    return sorted(scores, key=lambda key: (-scores[key], key))[:limit]


def rank(index: SQLiteIndex, repository_id: int, request: SearchRequest) -> list[str]:
    terms = set(tokenize(request.text))
    if not terms:
        return []
    postings = defaultdict(list)
    total = count = 0
    for row in index.lexical_rows(repository_id):
        frequencies = Counter(tokenize(f"{row['path']}\n{row['heading']}\n{row['text']}"))
        size = sum(frequencies.values())
        eligible = (row["revision"] == request.revision and
                    (request.authority is None or row["authority"] == request.authority))
        total += size
        count += 1
        for term in terms.intersection(frequencies):
            postings[term].append((row["id"], frequencies[term], size, eligible))
    average = total / count if count else 1
    scores = defaultdict(float)
    for term in sorted(terms):
        posting = postings[term]
        idf = math.log1p((count - len(posting) + 0.5) / (len(posting) + 0.5))
        for item, frequency, size, eligible in posting:
            if eligible:
                norm = 1.2 * (0.25 + 0.75 * size / (average or 1))
                scores[item] += idf * 2.2 * frequency / (frequency + norm)
    return ordered(scores, request.limit)
