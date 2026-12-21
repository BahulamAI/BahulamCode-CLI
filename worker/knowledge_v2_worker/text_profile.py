"""Trusted Git-only Project Context profile over the pinned Text product."""
from dataclasses import asdict
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys
from time import perf_counter
from types import SimpleNamespace

from code_profile import ARTIFACT_LIMIT, CodeError, HERE, _CodeProfile, sha, worker_memory

VENDOR = HERE / "historical_text"
MODULE = "text-project-context"
RETRIEVAL = "stage-a-bm25-fts5-exact-v1"
CHUNKING = "project-markdown-v1"
GIT_INPUT_LIMIT = 48 * 1024 * 1024
WIRE_LIMIT = 100_000
PIN = "3b7c4df6099d3d7b2a55a6ab2808c61774dc48e0"


def wire(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False)


def literal_metadata(raw):
    """Retain literal preamble declarations, independently of authority."""
    lines = raw.decode("utf-8-sig").splitlines()[:64]
    if lines and lines[0] == "---" and "---" in lines[1:]:
        lines = lines[1:lines[1:].index("---") + 1]
    else:
        preamble = []
        for line in lines:
            if re.match(r"^#{2,}\s", line):
                break
            preamble.append(line)
        lines = preamble
    fields = {}
    repeated = set()
    for line in lines:
        match = re.fullmatch(r"(?:[-*] )?(?:\*\*)?(status|version)(?:\*\*)?:(?:\*\*)?"
                             r"[ \t]+([^\x00-\x1f]{1,160})", line, re.IGNORECASE)
        if match:
            field, value = match[1].lower(), match[2].strip()
            if field in fields:
                repeated.add(field)
            fields[field] = value
    return {field: value for field, value in fields.items() if field not in repeated}


def citations_wire(citations):
    return wire([{"id": f"E{number:03}", "text": cite.text} for number, cite in enumerate(citations, 1)])


class TextProfile:
    git = _CodeProfile.git

    def __init__(self, identity):
        self.identity = identity
        self.config = json.loads(Path("text-profile.json").read_bytes())
        self.root = Path(self.config["projectRoot"]).resolve(strict=True)
        self.repo_id = self.config["repository"]
        self.revision = identity["revision"]
        pinned = json.loads((VENDOR / "source-sha256.json").read_bytes())
        if (pinned["commit"] != PIN or sys.version_info[:3] != (3, 12, 16)
                or sha((VENDOR / "factory/__init__.py").read_bytes()) != pinned["packageSha256"]):
            raise CodeError("INTEGRITY")
        for entry in pinned["files"]:
            if sha((VENDOR / "factory/text" / entry["file"]).read_bytes()) != entry["sha256"]:
                raise CodeError("INTEGRITY")
        sys.path.insert(0, str(VENDOR))
        from factory.text import AccessScope
        from factory.text.evidence.tokenizer import PinnedWordPiece

        self.scope = AccessScope("local-v2", identity["projectHash"], MODULE, {self.repo_id})
        self.tokenizer = PinnedWordPiece(self.config["tokenizer"])
        self.database = None
        self.metadata = None

    def _run_git(self, location, *args, input_bytes=None):
        return SimpleNamespace(stdout=self.git(location, *args, data=input_bytes))

    def _tree(self, revision):
        from factory.text.sources.git import _tree
        return _tree(self.root, revision, frozenset(), configuration=False, run_git=self._run_git)

    def _collect(self):
        from factory.text import SourceDescriptor, SourceInput
        from factory.text.sources.git import _blobs

        entries, issues = self._tree(self.revision)
        ids = tuple(dict.fromkeys(oid for _, oid in entries))
        if ids:
            checks = self.git(self.root, "cat-file", "--batch-check",
                              data=("".join(oid + "\n" for oid in ids)).encode("ascii")).splitlines()
            sizes = []
            for oid, check in zip(ids, checks, strict=True):
                fields = check.split()
                if len(fields) != 3 or fields[:2] != [oid.encode("ascii"), b"blob"] or not fields[2].isdigit():
                    raise CodeError("UNAVAILABLE")
                sizes.append(int(fields[2]))
            if sum(sizes) > GIT_INPUT_LIMIT:
                raise CodeError("BUDGET")
        object_format = "sha1" if len(self.revision) == 40 else "sha256"
        blobs = _blobs(self.root, entries, object_format, run_git=self._run_git)
        sources, inventory = {}, {}
        excluded = len(issues)
        for path, oid in entries:
            raw = blobs[oid]
            try:
                metadata = literal_metadata(raw)
            except UnicodeDecodeError:
                excluded += 1
                continue
            descriptor = SourceDescriptor(self.repo_id, self.revision, path, sha(raw), len(raw),
                                          f"git:{self.repo_id}@{self.revision}:{path}")
            sources[path] = SourceInput(descriptor, raw)
            inventory[path] = {"oid": oid, "sha256": descriptor.sha256, "declared": metadata}
        return sources, inventory, excluded

    def _read_index(self, database, metadata):
        from factory.text.storage.updates import read_sources
        from factory.text.storage.sqlite import SQLiteIndex

        revision = metadata["identity"]["revision"]
        expected = {**self.identity, "revision": revision}
        if (metadata["identity"] != expected or metadata["repository"] != self.repo_id
                or metadata["module"] != MODULE or metadata["retrieval"] != RETRIEVAL
                or metadata["chunking"] != CHUNKING
                or metadata["fingerprint"] != sha(wire({k: v for k, v in metadata.items()
                                                        if k != "fingerprint"}).encode("ascii"))):
            raise CodeError("INTEGRITY")
        if any(Path(str(database) + suffix).exists() for suffix in ("-wal", "-shm", "-journal")):
            raise CodeError("INTEGRITY")
        with SQLiteIndex(database, read_only=True) as index:
            db = index.connection
            partitions = db.execute("SELECT owner, project, namespace, repo FROM repositories").fetchall()
            if ([tuple(row) for row in partitions] != [(*self.scope.partition, self.repo_id)]
                    or db.execute("PRAGMA quick_check").fetchone()[0] != "ok"
                    or db.execute("PRAGMA foreign_key_check").fetchone() is not None):
                raise CodeError("INTEGRITY")
        sources = read_sources(database, self.scope, self.repo_id)
        entries, _ = self._tree(revision)
        tree = dict(entries)
        if sources.keys() != metadata["documents"].keys():
            raise CodeError("INTEGRITY")
        for name, indexed in sources.items():
            descriptor, raw = indexed.source.descriptor, indexed.source.content
            entry = metadata["documents"][name]
            oid = hashlib.new("sha1" if len(revision) == 40 else "sha256",
                              f"blob {len(raw)}\0".encode() + raw).hexdigest()
            if (descriptor.revision != revision or descriptor.authority.value != "unknown"
                    or descriptor.source != f"git:{self.repo_id}@{revision}:{name}"
                    or descriptor.byte_length != len(raw)
                    or descriptor.sha256 != sha(raw) or descriptor.sha256 != entry["sha256"]
                    or literal_metadata(raw) != entry["declared"] or oid != tree.get(name) or oid != entry["oid"]):
                raise CodeError("INTEGRITY")
        return sources

    def prepare(self, operation):
        from factory.text.storage.updates import Reuse, build_index, changes

        started = perf_counter()
        reuse = Reuse()
        if operation == "restore":
            database, manifest = Path("restore.sqlite3"), Path("restore-text.json")
            metadata = json.loads(manifest.read_bytes())
            if metadata["identity"] != self.identity:
                raise CodeError("INTEGRITY")
            existing = self._read_index(database, metadata)
            diff = changes({name: row.source.descriptor for name, row in existing.items()},
                           {name: row.source.descriptor for name, row in existing.items()})
        else:
            database, manifest = Path("candidate.sqlite3"), Path("candidate-text.json")
            sources, inventory, excluded = self._collect()
            previous = {}
            if Path("prior-text.json").is_file():
                previous = self._read_index(Path("prior.sqlite3"), json.loads(Path("prior-text.json").read_bytes()))
            diff = changes({name: row.source.descriptor for name, row in previous.items()},
                           {name: source.descriptor for name, source in sources.items()})
            reuse = build_index(database, self.scope, self.repo_id, sources, previous)
            metadata = {"module": MODULE, "identity": self.identity, "repository": self.repo_id,
                        "retrieval": RETRIEVAL, "chunking": CHUNKING, "documents": inventory, "excluded": excluded}
            metadata["fingerprint"] = sha(wire(metadata).encode("ascii"))
            with manifest.open("x", encoding="ascii") as output:
                output.write(wire(metadata))
        if database.stat().st_size > ARTIFACT_LIMIT or manifest.stat().st_size > ARTIFACT_LIMIT:
            raise CodeError("BUDGET")
        self.database, self.metadata = database, metadata
        return {"module": MODULE, "fingerprint": metadata["fingerprint"], "databaseSha256": sha(database.read_bytes()),
                "metadataSha256": sha(manifest.read_bytes()), "documents": len(metadata["documents"]),
                "engineMs": (perf_counter() - started) * 1000, "memory": worker_memory(),
                "reuse": asdict(reuse), "changes": asdict(diff), "excluded": metadata["excluded"]}

    def retrieve(self, payload):
        from factory.text import ExactSelector, SearchRequest, TextService

        if self.database is None:
            raise CodeError("UNAVAILABLE")
        if (not isinstance(payload, dict) or payload.keys() - {"query", "strategy", "selector", "authority", "limit", "tokenBudget", "application"}
                or type(payload.get("application", False)) is not bool
                or not isinstance(payload.get("query", ""), str) or len(payload.get("query", "")) > 2000
                or payload.get("strategy") not in ("bm25", "fts5", "fts-exact")
                or type(payload.get("limit")) is not int or not 1 <= payload["limit"] <= 20
                or type(payload.get("tokenBudget")) is not int or not 0 <= payload["tokenBudget"] <= 4096):
            raise CodeError("INVALID")
        selector = payload.get("selector")
        if selector is not None and (not isinstance(selector, dict) or selector.keys() != {"path", "line"}):
            raise CodeError("INVALID")
        if selector is None and not payload.get("query", "").strip():
            raise CodeError("INVALID")
        started = perf_counter()
        request = SearchRequest(self.repo_id, self.revision, payload.get("query", ""), payload.get("authority"),
                                selector=ExactSelector(**selector) if selector is not None else None,
                                limit=payload["limit"])
        with TextService(self.database, self.scope, read_only=True) as service:
            observed = service.retrieve(request, strategy=payload["strategy"])
        for cite in observed.evidence:
            if cite.sha256 != self.metadata["documents"][cite.path]["sha256"]:
                raise CodeError("INTEGRITY")
        retrieved = perf_counter()
        selected, omitted = [], []
        application = payload.get("application", False)
        format_ms = count_ms = 0

        def prepare(citations):
            nonlocal format_ms, count_ms
            start = perf_counter()
            if application:
                records = [
                    {"id": f"E{number:03}", "path": cite.path, "section": cite.heading,
                     "lines": [cite.start, cite.end], "text": cite.text,
                     **({"declared": declared} if (declared := self.metadata["documents"][cite.path]["declared"]) else {})}
                    for number, cite in enumerate(citations, 1)
                ]
                context = wire({"module": MODULE, "revision": self.revision, "evidence": records})
            else:
                context = citations_wire(citations)
            formatted = perf_counter()
            tokens = self.tokenizer.count(context)
            format_ms += (formatted - start) * 1000
            count_ms += (perf_counter() - formatted) * 1000
            return context, tokens

        context, tokens = prepare([])
        if tokens > payload["tokenBudget"]:
            raise CodeError("BUDGET")
        for cite in observed.evidence:
            trial, used = prepare([*selected, cite])
            if len(trial) <= WIRE_LIMIT and used <= payload["tokenBudget"]:
                selected.append(cite)
                context, tokens = trial, used
            else:
                omitted.append(cite.id)
        candidates = [{"id": cite.id, "path": cite.path, "start": cite.start, "end": cite.end}
                      for cite in observed.evidence]
        citations = [{**asdict(cite), "declared": self.metadata["documents"][cite.path]["declared"]}
                     for cite in selected]
        status = ("partial" if selected else "budget_limited") if omitted else ("delivered" if selected else "empty")
        return {"module": MODULE, "revision": self.revision, "fingerprint": self.metadata["fingerprint"],
                "route": observed.route, "status": status, "candidates": candidates, "citations": citations,
                "omitted": omitted, "context": context, "tokens": tokens, "engineMs": (retrieved - started) * 1000,
                "packingMs": (perf_counter() - retrieved) * 1000,
                **({"formatMs": format_ms, "countMs": count_ms} if application else {})}

    def graph(self, _payload):
        raise CodeError("INVALID")
