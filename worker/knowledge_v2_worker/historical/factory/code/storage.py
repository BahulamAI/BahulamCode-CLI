"""Revision-scoped local Code storage, independent of the KG and workspace CLI."""
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from .source import FULL_OID, PILOT_COMMIT, PILOT_REPO, Snapshot, canonical, key, read_blobs


def long_path(path):
    """Keep Windows filesystem operations portable across deep revision roots."""
    if os.name != "nt":
        return path
    raw = str(path)
    if raw.startswith("\\\\?\\"):
        return path
    prefix = "\\\\?\\UNC\\" if raw.startswith("\\\\") else "\\\\?\\"
    return Path(prefix + (raw[2:] if raw.startswith("\\\\") else raw))


def write_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, prefix=".write-", delete=False) as stream:
        staged = Path(stream.name)
        try:
            stream.write(data)
            stream.close()
            staged.replace(path)
        finally:
            staged.unlink(missing_ok=True)


def write_json(path, value):
    write_atomic(path, canonical(value).encode("ascii"))


class Blobs:
    """Cache exact Git bytes. Reverify the Git object ID before every reuse."""
    def __init__(self, root):
        self.root = root

    @staticmethod
    def valid(oid, blob):
        hash_type = "sha1" if len(oid) == 40 else "sha256"
        header = f"blob {len(blob)}\0".encode("ascii")
        return hashlib.new(hash_type, header + blob).hexdigest() == oid

    def read(self, repo, oids):
        missing = []
        for oid in sorted(set(oids)):
            if not FULL_OID.fullmatch(oid):
                raise ValueError("Invalid Git blob object ID")
            path = self.root / oid
            if path.is_file():
                data = path.read_bytes()
                if self.valid(oid, data):
                    yield oid, data
                    continue
            missing.append(oid)
        if missing:
            for oid, data in read_blobs(repo, missing):
                if not self.valid(oid, data):
                    raise ValueError("Git returned a blob with a mismatching object ID")
                yield oid, data

    def store(self, oid, data):
        path = self.root / oid
        if not path.is_file() or path.read_bytes() != data:
            write_atomic(path, data)


class CodeRuntime:
    def __init__(self, data_root=None, compiler=None, node="node", scip_package=None):
        root = data_root or os.environ.get("FACTORY_CODE_DATA_ROOT")
        if not root:
            raise ValueError("Provide a Code data root or set FACTORY_CODE_DATA_ROOT")
        self.data_root = Path(root).resolve()
        self.compiler, self.node, self.scip_package = compiler, node, scip_package

    def revision_dir(self, repo_id, commit):
        if not isinstance(repo_id, str) or not repo_id.strip() or not FULL_OID.fullmatch(commit):
            raise ValueError("Provide a repository identity and full commit object ID")
        return long_path(self.data_root / "code" / "repositories" / key(repo_id) / "revisions" / commit)

    def open(self, repo_id, git_path, commit):
        """Load or build a revision and return the original Code retrieval interface."""
        from .frozen import FrozenAssets
        from .service import Code, TS_VERSION, compile_snapshot

        revision = self.revision_dir(repo_id, commit)
        policy = None if (repo_id, commit) == (PILOT_REPO, PILOT_COMMIT) else "generic-v1"
        source = Snapshot(repo_id, git_path, commit, policy=policy, blob_store=Blobs(revision / "blobs"))
        manifest = {"schema": "factory.code.sources/v1", "fingerprint": source.fingerprint,
                    **source.manifest}
        write_json(revision / "source.json", manifest)
        cache = revision / "compiler.json"
        compiler_files = ("compiler.cjs", "generic_source.py") if policy else ("compiler.cjs",)
        builders = [Path(__file__).with_name(name).read_text(encoding="utf-8") for name in compiler_files]
        cache_key = key(source.fingerprint, TS_VERSION, builders, "compiler-cache/v1")
        try:
            saved = json.loads(cache.read_bytes())
            compiler_data = saved["data"]
            if saved["key"] != cache_key or saved["sha256"] != key(compiler_data):
                raise ValueError("Compiler cache verification failed")
            if not all(isinstance(compiler_data[name], list) for name in ("edges", "sites", "symbols")):
                raise ValueError("Compiler cache schema mismatch")
        except (FileNotFoundError, KeyError, TypeError, ValueError):
            compiler_data = compile_snapshot(source, self.compiler, node=self.node)
            write_json(cache, {"key": cache_key, "sha256": key(compiler_data), "data": compiler_data})
        assets = FrozenAssets(source, revision / "indexes", self.data_root / "code", self.compiler,
                              self.node, self.scip_package)
        return Code(source, compiler_data, frozen=assets if assets.matches_pin else None)

    def documents(self, code):
        """Load the revision's document catalog and cache document blobs on demand."""
        from .document_evidence import Documents
        source = code.source
        catalog = Documents(source)
        path = self.revision_dir(source.repo_id, source.commit) / "documents.json"
        write_json(path, {"schema": "factory.code.documents/v1", "repo": source.repo_id,
                          "commit": source.commit, "files": catalog.paths})
        return catalog

    def prepare_scip(self, code):
        """Build and validate the provisional SCIP branch for the historical pin."""
        if code.frozen_assets is None:
            raise ValueError("SCIP preparation is scoped to the frozen snapshot")
        return code.frozen_assets.prepare_scip()
