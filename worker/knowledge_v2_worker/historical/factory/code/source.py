"""Read pinned Git objects without checking out or executing repository files."""

import hashlib
import json
import os
import re
import subprocess
from dataclasses import asdict, dataclass
from pathlib import Path, PurePosixPath


PILOT_REPO = "BahulamAI/bahulam-web"
PILOT_COMMIT = "c222606c28ff83b2c6bb83d440fa6e422b1d2d70"
FULL_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})\Z")
DECLARATION = re.compile(
    r"^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?"
    r"(?:function\*?|class|interface|enum|type|const|let|var)\s+([A-Za-z_$][\w$]*)"
)
SCRIPT = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"}
SOURCE = SCRIPT | {".css", ".html", ".mdx", ".sh", ".patch", ".webmanifest"}
GENERATED = {
    "apps/bahulam/src/lib/generated/connector-catalog.json",
    "packages/chat-render-mobile/src/workplane-chart-bundle.ts",
}


def canonical(value):
    return json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(",", ":"))


def digest(value):
    return hashlib.sha256(value).hexdigest()


def key(*values):
    return digest(canonical(values).encode("ascii"))


def git(repo, *args, data=None):
    env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    env.update(GIT_NO_LAZY_FETCH="1", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    result = subprocess.run(
        ["git", "--no-replace-objects", "-C", str(repo), *args],
        input=data, capture_output=True, env=env, timeout=180,
    )
    if result.returncode:
        raise ValueError(f"Git {args[0]} failed for the registered repository")
    return result.stdout


def admit(mode, file, policy=None):
    path = PurePosixPath(file)
    if mode not in {"100644", "100755"}:
        if policy:
            return {"160000": "submodule_not_fetched", "120000": "symlink_excluded"}.get(mode, "non_regular_git_entry")
        return "non_regular_git_entry"
    if any(part.startswith(".env") or part in {"node_modules", "vendor", ".git"}
           for part in path.parts):
        return "private_or_dependency_path"
    if policy == "generic-v1":
        from .generic_source import admit_generic
        return admit_generic(path)
    if file in GENERATED or file.startswith("apps/bahulam/src/content/"):
        return "generated_or_content"
    if (path.suffix in SOURCE or path.name in {
        "Dockerfile", "package.json", "tsconfig.json", "eas.json", "vercel.json",
    } or file in {"tsconfig.base.json", "app.json", "turbo.json", "pnpm-workspace.yaml"}
        or (file.startswith(".github/workflows/") and path.suffix in {".yaml", ".yml"})):
        return None
    return "unsupported_or_non_source"


def source_lines(blob):
    # Preserve LF/CRLF and every byte of the original line, including its delimiter.
    lines = blob.decode("utf-8").split("\n")
    return [line + "\n" for line in lines[:-1]] + ([lines[-1]] if lines[-1] else [])


def read_blobs(repo, oids):
    unique = sorted(set(oids))
    stream = git(repo, "cat-file", "--batch", data="".join(f"{oid}\n" for oid in unique).encode())
    position = 0
    for oid in unique:
        end = stream.index(b"\n", position)
        actual, kind, size = stream[position:end].decode("ascii").split()
        size = int(size)
        start = end + 1
        if (actual, kind) != (oid, "blob") or stream[start + size:start + size + 1] != b"\n":
            raise ValueError("Unexpected Git blob response")
        yield oid, stream[start:start + size]
        position = start + size + 1


@dataclass(frozen=True)
class Chunk:
    id: str
    repo: str
    commit: str
    file: str
    symbol: str | None
    start_line: int
    end_line: int
    source_text: str


class Snapshot:
    def __init__(self, repo_id, git_path, commit, policy=None, blob_store=None):
        self.policy = policy
        self.blob_store = blob_store
        self.repo_id, self.git_path, self.commit = repo_id, Path(git_path).resolve(), commit
        if not FULL_OID.fullmatch(commit) or git(self.git_path, "cat-file", "-t", commit) != b"commit\n":
            raise ValueError("Select the full object ID of a local Git commit")
        pending = {}
        self.lines, self.files, self.excluded, self.chunks = {}, {}, {}, {}
        total = 0
        options = "-rlz" if policy else "-rz"
        for record in filter(None, git(self.git_path, "ls-tree", options, "--full-tree", commit).split(b"\0")):
            meta, name = record.split(b"\t", 1)
            mode, _, oid, *size = meta.decode("ascii").split()
            file = name.decode("utf-8", errors="surrogateescape")
            unsafe = any(part in {"", ".", ".."} for part in file.split("/")) or "\\" in file
            reason = "unsafe_git_path" if unsafe or any(ord(c) < 32 or 0xD800 <= ord(c) <= 0xDFFF for c in file) else admit(mode, file, policy)
            if policy and not reason and size and int(size[0]) > 2_000_000:
                reason = "file_size_limit"
            if reason:
                self.excluded[file] = reason
            else:
                pending[file] = oid
                if policy:
                    total += int(size[0])
        if policy and (len(pending) > 4000 or total > 64_000_000):
            raise ValueError("Repository exceeds the source limit of 4,000 admitted files or 64 MB")
        blobs = dict(self.blobs(pending.values()))
        for file, oid in pending.items():
            blob = blobs[oid]
            try:
                if not blob or b"\0" in blob or len(blob) > 2_000_000:
                    raise ValueError("Binary, empty or above the source file limit")
                lines = source_lines(blob)
            except ValueError:
                self.excluded[file] = "binary_empty_oversize_or_non_utf8"
                continue
            if policy and blob.startswith(b"version https://git-lfs.github.com/spec/v1\n"):
                self.excluded[file] = "git_lfs_pointer"
                continue
            if self.blob_store is not None:
                self.blob_store.store(oid, blob)
            self.lines[file] = lines
            ids = self.chunk_file(file, lines)
            self.files[file] = {"oid": oid, "sha256": digest(blob), "lines": len(lines), "chunks": ids}
        if not self.chunks:
            raise ValueError("Commit has no eligible source")
        self.manifest = {
            "repo": repo_id, "commit": commit, "files": self.files, "excluded": self.excluded,
            "window": 60, "stride": 48,
        }
        if policy:
            self.manifest["source_policy"] = policy
        self.fingerprint = key(self.manifest)

    def blobs(self, oids):
        if self.blob_store is not None:
            return self.blob_store.read(self.git_path, oids)
        return read_blobs(self.git_path, oids)

    def chunk_file(self, file, lines):
        ids = []
        declared = PurePosixPath(file).suffix in SCRIPT
        for offset in range(0, len(lines), 48):
            window = lines[offset:offset + 60]
            start, end = offset + 1, offset + len(window)
            names = {m[1] for line in window if declared and (m := DECLARATION.match(line))}
            identity = json.dumps([1, self.repo_id, self.commit, file, start, end])
            cid = digest(identity.encode())
            self.chunks[cid] = Chunk(cid, self.repo_id, self.commit, file,
                                     next(iter(names)) if len(names) == 1 else None,
                                     start, end, "".join(window))
            ids.append(cid)
            if end == len(lines):
                break
        return ids

    def cite(self, file, start, end):
        if not 1 <= start <= end <= len(self.lines.get(file, ())):
            raise ValueError("Evidence span is outside the pinned snapshot")
        text = "".join(self.lines[file][start - 1:end])
        sha = digest(text.encode())
        oid = self.files[file]["oid"]
        return {
            "repo": self.repo_id, "commit": self.commit, "path": file, "blob_oid": oid,
            "start_line": start, "end_line": end, "sha256": sha,
            "id": key(self.repo_id, self.commit, file, oid, start, end, sha), "text": text,
            "display": f"{self.repo_id}@{self.commit}:{file}#L{start}-L{end}",
        }

    def validate(self, expected):
        return self.cite(expected["path"], expected["start_line"], expected["end_line"]) == expected

    def compiler_input(self):
        return [dict(asdict(c), lines=self.lines[c.file][c.start_line - 1:c.end_line])
                for c in self.chunks.values()]
