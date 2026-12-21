"""Reference whole-span packing and bounded, tokenizer-certified count reuse."""
from collections import Counter, OrderedDict
from dataclasses import dataclass
from hashlib import sha256
from sys import getsizeof
from threading import Lock

from ..contracts import Citation
from .tokenizer import ExactTokenizer, LINE_SPANS_V1, SEPARATOR, certified_separator, count_tokens, require_tokenizer


@dataclass(frozen=True)
class PackingResult:
    context: str
    selected: tuple[str, ...]
    omitted: tuple[str, ...]
    tokens: int
    mode: str
    fallback: str | None = None


def header(citation: Citation) -> str:
    return f"[{citation.path}:{citation.start}-{citation.end}]\n"


def fragment(citation: Citation) -> str:
    return header(citation) + citation.text


def render(evidence: tuple[Citation, ...]) -> str:
    return SEPARATOR.join(map(fragment, evidence))


def _budget(budget: int) -> None:
    if type(budget) is not int or budget < 0:
        raise ValueError("Token budget must be a nonnegative integer")


def _result(evidence, chosen, context, tokens, mode, fallback=None):
    selected = tuple(evidence[position].id for position in chosen)
    retained = set(selected)
    return PackingResult(context, selected, tuple(item.id for item in evidence if item.id not in retained),
                         tokens, mode, fallback)


def _reference(evidence, parts, tokenizer, budget, fallback=None):
    if not parts:
        return _result(evidence, (), "", 0, "reference", fallback)
    whole = SEPARATOR.join(parts)
    total = count_tokens(tokenizer, whole)
    if total <= budget:
        return _result(evidence, range(len(parts)), whole, total, "reference", fallback)
    chosen, context, total = [], "", 0
    for position, part in enumerate(parts):
        candidate = context + (SEPARATOR if context else "") + part
        count = count_tokens(tokenizer, candidate)
        if count <= budget:
            context, total = candidate, count
            chosen.append(position)
    return _result(evidence, chosen, context, total, "reference", fallback)


def pack_reference(evidence: tuple[Citation, ...], tokenizer: ExactTokenizer, budget: int) -> PackingResult:
    _budget(budget)
    return _reference(evidence, tuple(map(fragment, evidence)), require_tokenizer(tokenizer), budget)


class CachedPacker:
    def __init__(self, capacity: int = 4096):
        if type(capacity) is not int or capacity < 1:
            raise ValueError("Cache capacity must be a positive integer")
        self.capacity = capacity
        self._memo = OrderedDict()
        self._counts = Counter()
        self._lock = Lock()

    def statistics(self) -> dict:
        with self._lock:
            return {"entries": len(self._memo), "capacity": self.capacity,
                    "hits": self._counts["hits"], "misses": self._counts["misses"],
                    "evictions": self._counts["evictions"], "fallbacks": self._counts["fallbacks"],
                    "fallback_reasons": {k[9:]: v for k, v in self._counts.items() if k.startswith("fallback:")}}

    def estimated_cache_bytes(self) -> int:
        seen = set()

        def estimate(item):
            if id(item) in seen:
                return 0
            seen.add(id(item))
            size = getsizeof(item)
            if isinstance(item, tuple):
                size += sum(map(estimate, item))
            if isinstance(item, dict):
                size += sum(estimate(k) + estimate(v) for k, v in item.items())
            if hasattr(item, "__dict__"):
                size += estimate(vars(item))
            return size

        with self._lock:
            return estimate(self._memo)

    def _count(self, key, part, tokenizer) -> int:
        with self._lock:
            if key in self._memo:
                self._counts["hits"] += 1
                self._memo.move_to_end(key)
                return self._memo[key]
            self._counts["misses"] += 1
            value = count_tokens(tokenizer, part)
            self._memo[key] = value
            if len(self._memo) > self.capacity:
                self._memo.popitem(last=False)
                self._counts["evictions"] += 1
            return value

    def _fallback(self, evidence, parts, tokenizer, budget, reason):
        with self._lock:
            self._counts["fallbacks"] += 1
            self._counts["fallback:" + reason] += 1
        return _reference(evidence, parts, tokenizer, budget, reason)

    def pack(self, evidence: tuple[Citation, ...], tokenizer: ExactTokenizer, budget: int, *,
             scope: tuple[str, str, str], generation: str) -> PackingResult:
        _budget(budget)
        tokenizer = require_tokenizer(tokenizer)
        parts = tuple(map(fragment, evidence))
        if not parts:
            return _result(evidence, (), "", 0, "cached")
        if not certified_separator(tokenizer):
            return self._fallback(evidence, parts, tokenizer, budget, "separator_not_certified")
        chosen, total = [], 0
        prefix = scope, generation, tokenizer.identity, LINE_SPANS_V1
        for position, (item, part) in enumerate(zip(evidence, parts)):
            key = (*prefix, item.id, sha256(part.encode("utf-8")).digest())
            length = self._count(key, part, tokenizer)
            if total + length <= budget:
                chosen.append(position)
                total += length
        context = SEPARATOR.join(parts[position] for position in chosen)
        exact = count_tokens(tokenizer, context)
        if exact != total or exact > budget:
            return self._fallback(evidence, parts, tokenizer, budget, "exact_count_mismatch")
        return _result(evidence, chosen, context, exact, "cached")
