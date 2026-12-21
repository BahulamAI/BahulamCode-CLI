"""Lexical tokenization shared by BM25 and SQLite FTS5."""
import re


WORD = re.compile(r"[^\W_]+(?:[-._/][^\W_]+)*", re.UNICODE)


def tokenize(text: str) -> list[str]:
    tokens = []
    for word in WORD.findall(text):
        whole = word.casefold()
        tokens.append(whole)
        split = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", word)
        parts = re.findall(r"[^\W_]+", split.casefold())
        if parts != [whole]:
            tokens.extend(parts)
    return tokens
