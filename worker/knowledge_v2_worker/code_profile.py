"""Restricted Code adapter around the pinned Factory implementation."""

import base64
import ctypes
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from time import perf_counter

from tokenizers import Tokenizer, __version__ as TOKENIZERS_VERSION

HERE = Path(__file__).resolve().parent
HISTORICAL = HERE / "historical"
ASSET = "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"
ARTIFACT_LIMIT = 64 * 1024 * 1024


def sha(data):
    return hashlib.sha256(data).hexdigest()


def worker_memory():
    if sys.platform != "win32":
        return None
    class Counters(ctypes.Structure):
        _fields_ = [("cb", ctypes.c_ulong), ("faults", ctypes.c_ulong)] + [
            (name, ctypes.c_size_t) for name in (
                "peak", "rss", "peak_paged", "paged", "peak_nonpaged", "nonpaged", "pagefile", "peak_pagefile")]

    reading = Counters()
    reading.cb = ctypes.sizeof(reading)
    ctypes.windll.kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    handle = ctypes.windll.kernel32.GetCurrentProcess()
    if not ctypes.windll.psapi.GetProcessMemoryInfo(ctypes.c_void_p(handle), ctypes.byref(reading), reading.cb):
        return None
    return {"rssBytes": reading.rss, "peakRssBytes": reading.peak}


class CodeError(ValueError):
    pass


def CodeProfile(identity):
    if Path("text-profile.json").is_file():
        if Path("code-profile.json").exists():
            raise CodeError("INTEGRITY")
        from text_profile import TextProfile
        return TextProfile(identity)
    return _CodeProfile(identity)


class _CodeProfile:
    def __init__(self, identity):
        self.identity = identity
        self.config = json.loads(Path("code-profile.json").read_bytes())
        self.root = Path(self.config["projectRoot"]).resolve(strict=True)
        self.repo_id = self.config["repository"]
        self.projection = self.config.get("oracleProjection")
        self.revision = identity["revision"]
        self.code = None
        manifest = json.loads((HISTORICAL / "source-sha256.json").read_text(encoding="utf-8-sig"))
        for item in manifest:
            if sha((HISTORICAL / item["file"]).read_bytes()) != item["sha256"].lower():
                raise CodeError("INTEGRITY")
        self.build = sha((HISTORICAL / "source-sha256.json").read_bytes())
        asset = Path(self.config["tokenizer"]).read_bytes()
        if sys.version_info[:3] != (3, 12, 16) or TOKENIZERS_VERSION != "0.21.4" or sha(asset) != ASSET:
            raise CodeError("INTEGRITY")
        self.tokenizer = Tokenizer.from_str(asset.decode("utf-8"))
        self.tokenizer.no_padding()
        self.tokenizer.no_truncation()

    def git(self, repo, *args, data=None):
        if Path(repo) != self.root or args[0] not in {"cat-file", "ls-tree"}:
            raise CodeError("INTEGRITY")
        git_dir = self.root / ".git"
        objects = git_dir / "objects"
        if (git_dir.resolve() != git_dir or objects.resolve() != objects
                or (git_dir / "commondir").exists() or (objects / "info/alternates").exists()):
            raise CodeError("INTEGRITY")
        env = dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="", GIT_TERMINAL_PROMPT="0")
        result = subprocess.run([self.config["git"], "--no-replace-objects", f"--git-dir={git_dir}", *args],
                                input=data, capture_output=True, env=env, timeout=120, check=False)
        if result.returncode:
            raise CodeError("UNAVAILABLE")
        return result.stdout

    def prepare(self, operation):
        sys.path.insert(0, str(HISTORICAL))
        from factory.code import Code, Snapshot, compile_snapshot, source

        start = perf_counter()
        source.git = self.git
        prior_file = Path("restore.json" if operation == "restore" else "prior.json")
        prior = None
        previous_blobs = {}
        if prior_file.is_file():
            with prior_file.open("rb") as stream:
                data = stream.read(ARTIFACT_LIMIT + 1)
            if len(data) > ARTIFACT_LIMIT:
                raise CodeError("INTEGRITY")
            prior = json.loads(data)
            expected = {**self.identity, "revision": prior.get("identity", {}).get("revision")}
            if (prior.get("identity") != expected or prior.get("repository") != self.repo_id
                    or prior.get("build") != self.build):
                raise CodeError("INTEGRITY")
            previous_blobs = prior["blobs"]
        elif operation == "restore":
            raise CodeError("UNAVAILABLE")

        class BlobCache:
            def __init__(self):
                self.used = {}
                self.reused = 0
                self.fetched = 0

            def read(self, repo, oids):
                missing = []
                for oid in sorted(set(oids)):
                    if oid in previous_blobs:
                        data = base64.b64decode(previous_blobs[oid], validate=True)
                        algorithm = "sha1" if len(oid) == 40 else "sha256"
                        if hashlib.new(algorithm, f"blob {len(data)}\0".encode() + data).hexdigest() != oid:
                            raise CodeError("INTEGRITY")
                        self.reused += 1
                        yield oid, data
                    else:
                        missing.append(oid)
                self.fetched += len(missing)
                if missing:
                    for oid, data in source.read_blobs(repo, missing):
                        algorithm = "sha1" if len(oid) == 40 else "sha256"
                        if hashlib.new(algorithm, f"blob {len(data)}\0".encode() + data).hexdigest() != oid:
                            raise CodeError("INTEGRITY")
                        yield oid, data

            def store(self, oid, data):
                self.used[oid] = base64.b64encode(data).decode("ascii")

        # The admitted source policy and the indexing/ranking implementation
        # are the historical Factory choices. Only object access is adapted.
        cache = BlobCache()
        policy = None if (self.repo_id, self.revision) == (source.PILOT_REPO, source.PILOT_COMMIT) else "generic-v1"
        snapshot = Snapshot(self.repo_id, self.root, self.revision, policy, cache)
        if self.projection:
            # Historical benchmark common-corpus projection. Select only from
            # admitted Git blobs and verify the resulting sealed fingerprint.
            selected = set(self.projection["paths"])
            if len(selected) != len(self.projection["paths"]) or not selected <= snapshot.files.keys():
                raise CodeError("INTEGRITY")
            snapshot.excluded |= {file: "cli_native_admission" for file in snapshot.files.keys() - selected}
            snapshot.files = {file: entry for file, entry in snapshot.files.items() if file in selected}
            snapshot.lines = {file: lines for file, lines in snapshot.lines.items() if file in selected}
            snapshot.chunks = {key: chunk for key, chunk in snapshot.chunks.items() if chunk.file in selected}
            snapshot.manifest = {**snapshot.manifest, "files": snapshot.files, "excluded": snapshot.excluded}
            snapshot.fingerprint = source.key(snapshot.manifest)
            if snapshot.fingerprint != self.projection["fingerprint"]:
                raise CodeError("INTEGRITY")
        if operation == "restore":
            if prior["identity"] != self.identity or prior["fingerprint"] != snapshot.fingerprint:
                raise CodeError("INTEGRITY")
            compiler = prior["compiler"]
        else:
            compiler = compile_snapshot(snapshot, self.config["typescript"], node=self.config["node"])
        self.code = Code(snapshot, compiler)
        if operation == "restore":
            if prior["generation"] != self.code.generation:
                raise CodeError("INTEGRITY")
            artifact_hash = sha(data)
        else:
            artifact = source.canonical({
                "identity": self.identity, "repository": self.repo_id, "fingerprint": snapshot.fingerprint,
                "generation": self.code.generation, "compiler": compiler, "blobs": cache.used, "build": self.build,
                "projection": self.projection["fingerprint"] if self.projection else None,
            }).encode("ascii")
            if len(artifact) > ARTIFACT_LIMIT:
                raise CodeError("UNAVAILABLE")
            with Path("candidate.json").open("xb") as stream:
                stream.write(artifact)
                stream.flush()
                os.fsync(stream.fileno())
            artifact_hash = sha(artifact)
        return {"fingerprint": snapshot.fingerprint, "generation": self.code.generation,
                "artifactSha256": artifact_hash, "reusedBlobs": cache.reused,
                "newBlobs": cache.fetched, "engineMs": (perf_counter() - start) * 1000,
                "memory": worker_memory()}

    def retrieve(self, payload):
        from factory.code.source import canonical
        from factory.runtime.context import compact

        if self.code is None:
            raise CodeError("UNAVAILABLE")
        if (not isinstance(payload, dict) or not {"query", "strategy", "byteBudget"} <= payload.keys()
                or payload.keys() - {"query", "strategy", "byteBudget", "tokenBudget", "symbol", "kind", "path", "delivery"}
                or not isinstance(payload["query"], str)
                or payload["strategy"] not in ("field-bm25", "focused", "navigation")
                or type(payload["byteBudget"]) is not int
                or not 2 <= payload["byteBudget"] <= 100000
                or any(not isinstance(payload[k], str) or len(payload[k]) > 2000
                       for k in ("symbol", "kind", "path") if k in payload)
                or ("delivery" in payload and type(payload["delivery"]) is not bool)
                or ("tokenBudget" in payload and (type(payload["tokenBudget"]) is not int
                                                  or not 0 <= payload["tokenBudget"] <= 100000))):
            raise CodeError("INVALID")
        options = {k: payload[k] for k in ("strategy", "symbol", "kind", "path") if k in payload}
        start = perf_counter()
        result = self.code.retrieve(payload["query"], budget=payload["byteBudget"], **options)
        retrieved = perf_counter()
        packed = compact(result, self.code.source, payload["byteBudget"])
        compacted = perf_counter()
        tokens = len(self.tokenizer.encode(canonical(packed), add_special_tokens=False).ids)
        delivery = {}
        if payload.get("delivery") and "tokenBudget" in payload:
            from code_delivery import allocate_delivery

            allocated = allocate_delivery(
                packed, result["actual_strategy"], self.revision, payload["tokenBudget"],
                lambda text: len(self.tokenizer.encode(text, add_special_tokens=False).ids),
            )
            if allocated is None:
                raise CodeError("BUDGET")
            text, count, summary = allocated
            delivery = {"deliveryText": text, "deliveryTokens": count, "deliverySummary": summary}
        elif payload.get("delivery"):
            records = []
            for item in packed["compact_context"]:
                cite = packed["provenance_registry"][item["id"]]
                records.append({key: cite[key] for key in
                                ("path", "commit", "start_line", "end_line", "blob_oid", "sha256", "text")})
            text = "\n".join((
                "Knowledge Engine V2 committed evidence", "Revision " + self.revision,
                "Strategy " + result["actual_strategy"],
                "Disposition " + (result["fallback_reason"] or result["status"]), canonical(records),
            ))
            delivery = {"deliveryText": text,
                        "deliveryTokens": len(self.tokenizer.encode(text, add_special_tokens=False).ids)}
        counted = perf_counter()
        if "tokenBudget" in payload and delivery.get("deliveryTokens", tokens) > payload["tokenBudget"]:
            raise CodeError("BUDGET")
        return {"retrieval": result, "packed": packed, "packed_wire_tokens": tokens,
                "engineMs": (retrieved - start) * 1000, "packingMs": (counted - retrieved) * 1000,
                "compactionMs": (compacted - retrieved) * 1000, "tokenizationMs": (counted - compacted) * 1000,
                **delivery}

    def graph(self, payload):
        if self.code is None:
            raise CodeError("UNAVAILABLE")
        if (not isinstance(payload, dict) or payload.keys() != {"operation", "file", "offset"}
                or payload["operation"] not in ("imports", "importers") or not isinstance(payload["file"], str)
                or type(payload["offset"]) is not int or payload["offset"] < 0):
            raise CodeError("INVALID")
        snapshot = self.code.source
        if payload["file"] not in snapshot.files:
            raise CodeError("UNAVAILABLE")
        key = "file" if payload["operation"] == "imports" else "target_file"
        sites = [row for row in self.code.compiler["sites"]
                 if row["kind"] == "import" and row[key] == payload["file"]]
        offset = payload["offset"]
        results = [{"file": row["file"], "line": row["line"], "target": row["target_file"],
                    "edge_type": "import", "status": "resolved",
                    "citation": snapshot.cite(row["file"], row["line"], row["line"])}
                   for row in sites[offset:offset + 50]]
        return {"revision": self.revision, "total": len(sites), "results": results,
                "next_offset": offset + 50 if offset + 50 < len(sites) else None}
