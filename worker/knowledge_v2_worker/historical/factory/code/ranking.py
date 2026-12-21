"""Runtime ranking functions extracted from the frozen Code retrieval pilot."""
import json
import re
from collections import Counter, defaultdict
from math import log1p
from pathlib import Path

ACRONYM_BOUNDARY = re.compile(r"([A-Z])([A-Z][a-z])")
CAMEL_BOUNDARY = re.compile(r"([a-z0-9])([A-Z])")
TOKEN = re.compile(r"[^\W_]+")
K1 = 1.2
B = 0.75


def tokenize(text: str) -> list[str]:
    text = ACRONYM_BOUNDARY.sub(r"\1 \2", text)
    text = CAMEL_BOUNDARY.sub(r"\1 \2", text)
    return TOKEN.findall(text.casefold())


STOP = set("a an and are as at be by can code does find for from how in is it of on or that the this to what when where which who with".split())
IDENT = re.compile(r"[\w$]+", re.UNICODE)


def hit(cid, why, **evidence):
    return {"chunk_id": cid, "why": why, **evidence}


class Postings:
    def __init__(self, chunks, field=False):
        self.chunks = chunks
        self.field = field
        self.postings = defaultdict(list)
        self.ident = defaultdict(list)
        self.names = defaultdict(set)
        lengths = []
        for cid, c in chunks.items():
            doc = Counter(tokenize(c.source_text) + tokenize(c.file) + tokenize(c.symbol or ""))
            lengths.append(sum(doc.values()))
            for term, tf in doc.items():
                self.postings[term].append((cid, tf))
            if field:
                exact = set(IDENT.findall(c.source_text))
                path = set(tokenize(c.file))
                for term in exact:
                    self.names[term].add(cid)
                for term in path:
                    self.ident[term].append(cid)
        avg = sum(lengths) / len(lengths)
        self.norm = {cid: K1 * (1 - B + B * length / avg) for cid, length in zip(chunks, lengths)}
        self.idf = {term: log1p((len(chunks) - len(rows) + .5) / (len(rows) + .5))
                    for term, rows in self.postings.items()}

    def search(self, text, limit, request=None):
        terms = sorted(set(tokenize(text)))
        if self.field:
            terms = [t for t in terms if t not in STOP]
        allowed = None
        if self.field and request:
            if symbol := request.get("symbol"):
                allowed = self.names.get(symbol, set())
            if file := request.get("path"):
                within = {cid for cid, c in self.chunks.items() if c.file == file}
                allowed = within if allowed is None else within & allowed
        scores = defaultdict(float)
        for term in terms:
            for cid, tf in self.postings.get(term, ()):
                if allowed is None or cid in allowed:
                    scores[cid] += self.idf[term] * tf * (K1 + 1) / (tf + self.norm[cid])
            if self.field:
                for cid in self.ident.get(term, ()):
                    if allowed is None or cid in allowed:
                        scores[cid] += .18 * self.idf[term]
        if self.field:
            for symbol in sorted(set(IDENT.findall(text))):
                if symbol.casefold() != symbol or "_" in symbol:
                    ids = self.names.get(symbol, ())
                    if 0 < len(ids) <= 200:
                        for cid in ids:
                            if allowed is None or cid in allowed:
                                scores[cid] += 2 + log1p(len(self.chunks) / len(ids))
        ranked = sorted(scores, key=lambda cid: (-scores[cid], self.chunks[cid].file,
                                                 self.chunks[cid].start_line))[:limit]
        return [hit(cid, f"{'Field ' if self.field else ''}BM25 {scores[cid]:.6f}",
                    native_score=("field-bm25" if self.field else "bm25", scores[cid])) for cid in ranked]


def evidence(chunk, line):
    if not chunk.start_line <= line <= chunk.end_line:
        raise ValueError(f"Graph evidence outside chunk {chunk.id}: {line}")
    return {
        "chunk_id": chunk.id, "file": chunk.file, "line": line,
        "text": chunk.source_text.splitlines()[line - chunk.start_line],
    }



POOL = 120
SEEDS = 8
FANOUT = 16
LIMIT = 20
PLATFORMS = {
    "browser": ("apps/bahulam/", "packages/chat-render-web/"),
    "mobile": ("apps/bahulam-mobile/", "packages/chat-render-mobile/"),
    "desktop": ("apps/bahulam-desktop/",),
}
CLUES = {
    "browser": {"browser", "web", "next", "nextjs"},
    "mobile": {"mobile", "expo", "android", "ios", "react native"},
    "desktop": {"desktop", "electron"},
}
EDGE_WEIGHT = {"resolved-call": 1.0, "reference": .60, "import": .45,
               "package-export": 1.0, "ipc-channel": 1.0}


def facet_terms(text):
    return set(tokenize(text)) - STOP - {"show", "locate", "tell", "source", "implementation"}


class Focused:
    def __init__(self, base):
        self.base = base
        self.chunks = base.chunks
        self.features = {}
        for cid, chunk in self.chunks.items():
            lines = chunk.source_text.splitlines()
            windows = [set(tokenize("\n".join(lines[i:i+10]))) for i in range(0, len(lines), 5)]
            tags = {tag for tag, prefixes in PLATFORMS.items() if chunk.file.startswith(prefixes)}
            self.features[cid] = (windows, set(tokenize(Path(chunk.file).stem)), tags,
                                  bool(re.search(r"(^|/)(test|tests|__tests__)(/|$)|\.(test|spec)\.", chunk.file)),
                                  chunk.file.endswith(".mdx"))

    def negative_or_exact(self, query):
        request = query.get("request", {})
        if request.get("scope", "source") != "source" or request.get("symbol") or request.get("path"):
            return self.base.retrieve(query, LIMIT)
        return None

    def rank_pool(self, query):
        text = query["text"]
        words = facet_terms(text)
        clues = {tag for tag, terms in CLUES.items()
                 if any(re.search(r"(?<![\w-])" + clue + r"(?![\w-])", text.casefold()) for clue in terms)}
        wants_test = bool(words & {"test", "tests", "assertion", "smoke", "fixture"})
        wants_docs = bool(words & {"documentation", "docs", "guide", "mdx"})
        idf = {term: self.base.lexical.idf.get(term, 0) for term in words}
        lexical = self.base.lexical.search(text, POOL)
        if not lexical:
            return []
        raw_scores = [float(row["why"].split()[-1]) for row in lexical]
        scale = max(raw_scores[0], 1)
        feature_scale = max(sum(idf.values()), 1)
        results = []
        for row, raw in zip(lexical, raw_scores):
            cid = row["chunk_id"]
            windows, name, tags, is_test, is_doc = self.features[cid]
            local = max((sum(idf[t] for t in sorted(words & w)) for w in windows), default=0)
            filename = sum(idf[t] for t in sorted(words & name))
            score = .58 * raw / scale + .75 * local / feature_scale + .60 * filename / feature_scale
            if len(clues) == 1 and tags:
                score += .12 if clues & tags else -.12
            if is_test and not wants_test:
                score -= .10
            if is_doc and not wants_docs:
                score -= .22
            results.append((score, cid))
        return sorted(results, key=lambda pair: (-pair[0], pair[1]))

    def diversify(self, pool):
        # Penalize only intersecting source windows. Preserve other parts of a long file.
        picked = []
        by_file = defaultdict(list)
        pending = pool.copy()
        while pending and len(picked) < LIMIT:
            def order(pair):
                score, cid = pair
                c = self.chunks[cid]
                overlap = max((max(0, min(c.end_line, other.end_line) -
                                       max(c.start_line, other.start_line)+1)
                               for other in by_file[c.file]), default=0)
                return (-(score - (.12 if overlap else 0)), cid)
            best = min(pending, key=order)
            pending.remove(best)
            by_file[self.chunks[best[1]].file].append(self.chunks[best[1]])
            picked.append(best)
        return picked


def build_adjacency(chunks, old_edges):
    by_file = defaultdict(list)
    sources = defaultdict(dict)
    for c in chunks.values():
        by_file[c.file].append(c)
        for i, line in enumerate(c.source_text.splitlines(), c.start_line):
            sources[c.file][i] = line

    def covers(path, line):
        return [c.id for c in by_file[path] if c.start_line <= line <= c.end_line]

    # Reuse compiler-resolved imports, preserving the exact workspace export declaration as a separate edge.
    packages = {}
    for file, lines in sources.items():
        if not file.endswith("/package.json"):
            continue
        package = json.loads("\n".join(v for _, v in sorted(lines.items())).lstrip("\ufeff"))
        if isinstance(package.get("exports"), dict) and package.get("name"):
            packages[package["name"]] = file, package["exports"]
    extra = set()
    for e in old_edges:
        if e["kind"] != "import":
            continue
        source, target = chunks[e["from"]].file, chunks[e["to"]].file
        text = sources[source][e["sourceLine"]]
        for specifier in re.findall(r"""['"](@[^'"\s]+)['"]""", text):
            name, _, subpath = specifier[1:].partition("/")
            package, _, subpath = subpath.partition("/")
            workspace = packages.get(f"@{name}/{package}")
            if not workspace:
                continue
            manifest, exports = workspace
            key = "./" + subpath if subpath else "."
            value = exports.get(key)
            if isinstance(value, dict):
                value = next((value[k] for k in ("types", "import", "default", "require")
                              if isinstance(value.get(k), str)), None)
            if not isinstance(value, str) or not value.startswith("./"):
                continue
            if target != manifest.rsplit("/", 1)[0] + "/" + value[2:]:
                continue
            decl = next((i for i, line in sorted(sources[manifest].items())
                         if line.lstrip().startswith(json.dumps(key) + ":")), None)
            if decl:
                extra.add(("package-export", source, e["sourceLine"], manifest, decl))

    # Electron static channels require recognized imports and one matching in-app handler.
    invokes, handlers = defaultdict(set), defaultdict(set)
    for file, lines in sources.items():
        if not file.startswith("apps/bahulam-desktop/"):
            continue
        imports = "\n".join(line for _, line in sorted(lines.items()))
        imported = set()
        for names in re.findall(r"""import\s*\{([^}]+)\}\s*from\s*['"]electron['"]""", imports):
            imported.update(name.strip() for name in names.split(","))
        for line, source in sorted(lines.items()):
            for receiver, api, channel in re.findall(
                    r"""\b(ipcRenderer|ipcMain)\.(invoke|handle)\(\s*['"]([^'"]+)['"]""", source):
                if receiver in imported and (receiver, api) in {("ipcRenderer", "invoke"), ("ipcMain", "handle")}:
                    sites = invokes if api == "invoke" else handlers
                    sites[channel].add((file, line))
    for channel, sites in invokes.items():
        if len(handlers[channel]) == 1:
            dest_file, dest_line = next(iter(handlers[channel]))
            for file, line in sites:
                extra.add(("ipc-channel", file, line, dest_file, dest_line))

    occurrences = {(e["kind"], chunks[e["from"]].file, e["sourceLine"],
                    chunks[e["to"]].file, e["targetLine"]) for e in old_edges}
    adj = defaultdict(list)
    for kind, source, line, target, end in sorted(occurrences | extra):
        for a in covers(source, line):
            for b in covers(target, end):
                if a == b:
                    continue
                adj[a].append((kind, a, line, b, end, "forward"))
                adj[b].append((kind, b, end, a, line, "reverse"))
    return adj, extra


class Traverse:
    def __init__(self, focused, edges):
        self.focused = focused
        self.chunks = focused.chunks
        self.adj, self.extra = build_adjacency(self.chunks, edges)
        self.edges = frozenset(edge for edges in self.adj.values() for edge in edges)

    def search(self, text, pool):
        if not pool:
            return []
        weights = dict((cid, rank) for rank, cid in pool)
        seed_count = defaultdict(int)
        seeds = []
        for _, cid in self.focused.diversify(pool):
            file = self.chunks[cid].file
            if seed_count[file] < 2:
                seed_count[file] += 1
                seeds.append(cid)
            if len(seeds) == SEEDS:
                break

        def edge_rank(edge):
            kind, src, _, target, _, direction = edge
            cross = self.chunks[src].file != self.chunks[target].file
            return (.55 * weights.get(target, 0) + .16 * EDGE_WEIGHT[kind] +
                    .12 * cross + .025 * (direction == "forward"))

        def neighbors(cid):
            best = {}
            for edge in sorted(self.adj.get(cid, ()), key=lambda e: (-edge_rank(e), e)):
                best.setdefault(edge[3], edge)
                if len(best) == FANOUT:
                    break
            return best.values()

        scores = dict(weights)
        paths = {}
        for order, seed in enumerate(seeds):
            seed_score = weights[seed]
            for first in neighbors(seed):
                middle = first[3]
                one_score = .67 * seed_score + .25 * edge_rank(first) - .014 * order
                scores[middle] = max(scores.get(middle, 0), one_score)
                paths.setdefault(middle, (one_score, (first,)))
                for second in neighbors(middle):
                    tail = second[3]
                    if tail == seed or self.chunks[tail].file == self.chunks[seed].file:
                        continue
                    two_score = .50 * seed_score + .31 * edge_rank(second) + .15 * edge_rank(first) - .014 * order
                    scores[tail] = max(scores.get(tail, 0), two_score)
                    priority = two_score + .20 * (self.chunks[middle].file != self.chunks[tail].file)
                    old = paths.get(tail)
                    if old is None or priority > old[0]:
                        paths[tail] = (priority, (first, second))
        ranked = self.focused.diversify(sorted(((s, c) for c, s in scores.items()), key=lambda x: (-x[0], x[1])))
        hits = []
        for _, cid in ranked:
            path = self.cite(paths[cid][1]) if cid in paths else []
            hits.append(hit(cid, "Focused lexical ranking with typed dependency expansion", path=path))
        return hits

    def cite(self, edges):
        output = []
        for edge in edges:
            if edge not in self.edges:
                raise ValueError("Unknown edge in retrieval path")
            kind, a, line, b, end, direction = edge
            output.append({"kind": kind, "direction": direction,
                           "from": evidence(self.chunks[a], line), "to": evidence(self.chunks[b], end)})
        return output
