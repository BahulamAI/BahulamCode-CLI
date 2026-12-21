"""Local retrieval and evidence delivery behind the Factory Code boundary."""

import json
import re
import subprocess
from pathlib import Path

from .ranking import Focused, LIMIT, Postings, hit
from .source import canonical, key


TS_VERSION = "5.8.3"
DEFAULT_COMPILER = Path(__file__).resolve().parent / "node_modules" / "typescript"
RUNTIME = "factory-code-demo-v1"
SEATS = {
    "CODE-S1": ("qualified_on_frozen_snapshot", "v2-typed"),
    "CODE-S2": ("provisional", "field-bm25"),
    "CODE-S3": ("provisional", "navigation"),
    "CODE-S4": ("vacant", None),
    "CODE-S5": ("provisional", "field-bm25"),
    "CODE-S6": ("provisional", "navigation"),
}


def compiler_path(compiler=None):
    path = Path(compiler).resolve() if compiler else DEFAULT_COMPILER
    if not (path / "package.json").is_file():
        raise ValueError("Install or configure the pinned TypeScript 5.8.3 compiler")
    return path


def compile_snapshot(snapshot, compiler=None, *, node="node"):
    script = Path(__file__).with_name("compiler.cjs")
    build = subprocess.run(
        [node, str(script), str(compiler_path(compiler))], input=canonical(snapshot.compiler_input()),
        capture_output=True, text=True, encoding="utf-8", timeout=120,
    )
    if build.returncode:
        raise ValueError("Pinned TypeScript analysis failed")
    result = json.loads(build.stdout)
    if snapshot.policy:
        from .generic_source import extend_symbols
        extend_symbols(snapshot, result)
    return result


def pack(groups, budget, required=(), typed=False):
    """Admit or drop a whole record, including every required source span."""
    if not 2 <= budget <= 100_000:
        raise ValueError("Evidence budget must be between 2 and 100000 UTF-8 bytes")
    output = []
    omitted = 0
    candidate_bytes = 2
    for group in groups:
        group_bytes = len(canonical(group).encode("utf-8"))
        additional = group_bytes + bool(output)
        if candidate_bytes + additional <= budget:
            output.append(group)
            candidate_bytes += additional
        else:
            omitted += 1
    delivered = json.loads(canonical(output))
    present = {role for group in delivered for role in group.get("roles", [])}
    missing = set(required) - present
    if omitted:
        status = "overflow"
    elif not delivered:
        status = "unavailable"
    elif missing or not typed:
        status = "partial"
    else:
        status = "complete"
    return {
        "status": status, "groups": delivered, "omitted_groups": omitted,
        "coverage": {"required": sorted(required), "present": sorted(present), "missing": sorted(missing),
                     "post_serialization_checked": True, "semantic_completeness_known": typed},
        "budget": {"unit": "canonical_json_utf8_bytes_for_groups", "limit": budget, "used": candidate_bytes},
    }


class Code:
    def __init__(self, snapshot, compiler_data, *, frozen=None):
        self.source, self.compiler = snapshot, compiler_data
        self.frozen_assets = frozen
        self.chunks = snapshot.chunks
        self.lexical = Postings(self.chunks, field=True)
        self.focused = Focused(self)
        self.by_name = {}
        for symbol in compiler_data["symbols"]:
            self.by_name.setdefault(symbol["name"], []).append(symbol)
        self.generation = key(RUNTIME, TS_VERSION, snapshot.fingerprint, compiler_data)

    def exact(self, symbol, kind, path):
        symbols = [row for row in self.by_name.get(symbol, ()) if not path or row["file"] == path]
        if len(symbols) != 1:
            return [], "ambiguous_or_missing_symbol"
        definition = symbols[0]
        file, line = definition["file"], definition["line"]
        evidence = self.source.cite(file, line, line)
        groups = [{"roles": ["definition"], "symbol": symbol, "citations": [evidence]}]
        if kind == "definition":
            return groups, None
        if definition.get("parser") == "python-ast":
            return groups, "python_static_definition_only"
        role = "resolved-call" if kind == "call" else "reference"
        for site in self.compiler["sites"]:
            if (site["kind"], site["target_file"], site["target_line"]) != (role, file, line):
                continue
            # The compiler extraction carries UTF-16 coordinates. Match the
            # declaration column to disambiguate same-line declarations.
            if site["target_column"] != definition["column"]:
                continue
            call = self.source.cite(site["file"], site["line"], site["line"])
            groups.append({"roles": [kind], "symbol": symbol, "citations": [call, evidence]})
        return groups, None

    def frozen(self, query):
        if self.frozen_assets is None:
            return None
        request = query["request"]
        if request.get("symbol") or request.get("path"):
            return self.frozen_assets.rank_navigation(self, query, LIMIT)
        return self.frozen_assets.rank_graph(self, query)

    def retrieve(self, text, strategy="auto", symbol=None, kind=None, path=None, budget=12_000):
        result = self.rank_candidates(text, strategy, symbol, kind, path)
        if strategy == "CODE-S4":
            return {"requested_strategy": strategy, "actual_strategy": None,
                    "fallback_reason": "deep_trace_vacant", **pack([], budget)}
        groups = result.pop("groups")
        result.pop("native_scores")
        required = (kind or "definition",) if symbol else ()
        return {**result, **pack(groups, budget, required, typed=bool(symbol))}

    def rank_candidates(self, text, strategy="auto", symbol=None, kind=None, path=None):
        """Collect the native ordered groups before byte-budget packing."""
        if not text.strip() or len(text) > 2000:
            raise ValueError("Use a query between 1 and 2000 characters")
        if kind and (not symbol or kind not in {"definition", "reference", "call"}):
            raise ValueError("Typed navigation requires a symbol and a supported role")
        if strategy not in {"auto", "field-bm25", "focused", "navigation", "v2-typed", *SEATS}:
            raise ValueError("Unsupported retrieval strategy")
        if strategy == "CODE-S4":
            return {"requested_strategy": strategy, "actual_strategy": None,
                    "fallback_reason": "deep_trace_vacant", "groups": [], "native_scores": []}
        actual = SEATS[strategy][1] if strategy in SEATS else strategy
        kind = kind or "definition"
        if actual == "auto":
            actual = "navigation" if symbol else "field-bm25"
        fallback = None
        groups = []
        scores = []
        request = {k: v for k, v in {"path": path, "symbol": symbol, "kind": kind}.items() if v}
        query = {"text": text, "request": request}
        if actual == "navigation" and symbol:
            frozen_results = self.frozen(query)
            if frozen_results is None:
                groups, fallback = self.exact(symbol, kind, path)
                if not fallback and self.frozen_assets:
                    fallback = "scip_not_prepared"
                if groups and any(row.get("parser") == "python-ast" for row in self.by_name.get(symbol, ())
                                  if not path or row["file"] == path):
                    actual = "python-ast"
                ranked = []
            else:
                actual, ranked = "scip+typescript", frozen_results
        elif actual == "v2-typed":
            ranked = self.frozen(query)
            if ranked is None:
                actual = "focused"
                fallback = "scip_not_prepared" if self.frozen_assets else "outside_qualified_snapshot"
                ranked = self.focused_hits(query)
        elif actual == "focused":
            ranked = self.focused_hits(query)
        else:
            if actual == "navigation":
                actual, fallback = "field-bm25", "no_structured_symbol"
            ranked = self.lexical.search(text, LIMIT, request)
        scores.extend((None, None) for _ in groups)
        for row in ranked:
            scores.append(row.get("native_score", (None, None)))
            chunk = self.chunks[row["chunk_id"]]
            group = {"roles": [], "reason": row["why"],
                     "citations": [self.source.cite(chunk.file, chunk.start_line, chunk.end_line)]}
            for site in row.get("sites", []):
                role, line = site["role"], site["line"]
                group["roles"].append(role)
                group["citations"].append(self.source.cite(chunk.file, line, line))
                if target := site.get("target"):
                    group["citations"].append(self.source.cite(target["file"], target["line"], target["line"]))
            # S1 uses typed adjacency for ranking. Deep path proof remains shadow-only.
            groups.append(group)
        return {
            "requested_strategy": strategy, "actual_strategy": actual, "fallback_reason": fallback,
            "repo": self.source.repo_id, "commit": self.source.commit, "index_generation": self.generation,
            "groups": groups, "native_scores": scores,
        }

    def focused_hits(self, query):
        request = query["request"]
        if request.get("symbol") or request.get("path"):
            return self.lexical.search(query["text"], LIMIT, request)
        return [hit(cid, "Focused lexical ranking", native_score=("focused-pool", score)) for score, cid in
                self.focused.diversify(self.focused.rank_pool(query))]
