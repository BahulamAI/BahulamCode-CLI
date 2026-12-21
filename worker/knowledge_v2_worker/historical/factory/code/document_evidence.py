"""Section-aware evidence from pinned Git, independent of frozen retrieval indexes."""
import re
from pathlib import PurePosixPath
from urllib.parse import quote

from .generic_source import EXCLUDED
from .source import digest, git, key, read_blobs, source_lines


class Documents:
    def __init__(self, source):
        self.repo, self.commit, self.path = source.repo_id, source.commit, source.git_path
        self.source = source
        self.paths = {}
        self.loaded = {}
        listing = git(self.path, "ls-tree", "-rlz", "--full-tree", self.commit)
        for row in filter(None, listing.split(b"\0")):
            info, name = row.split(b"\t", 1)
            mode, _, oid, size = info.decode("ascii").split()
            try:
                file = name.decode("utf8")
            except UnicodeError:
                continue
            parts = PurePosixPath(file).parts
            if (mode not in {"100644", "100755"} or not size.isdecimal() or int(size) > 1_000_000
                    or "\\" in file or any(ord(c) < 32 for c in file)
                    or any(p.casefold() in EXCLUDED | {".", ".."} or p.casefold().startswith(".env") for p in parts)):
                continue
            if (file.lower().endswith((".md", ".mdx", ".rst", ".yaml", ".yml")) or
                    PurePosixPath(file).name.lower() in {"readme", "pyproject.toml", "requirements.txt"}
                    or file in {"src/ui/slash-commands.mjs", "src/skills/loader.mjs", "src/terminal/skills.mjs"}):
                self.paths[file] = oid

    def lines(self, file):
        if self.source and file in self.source.lines:
            return self.source.lines[file]
        if file not in self.loaded:
            oid = self.paths[file]
            blobs = self.source.blobs([oid]) if hasattr(self.source, 'blobs') else read_blobs(self.path, [oid])
            blob = dict(blobs)[oid]
            lines = source_lines(blob)
            if self.source and getattr(self.source, "blob_store", None) is not None:
                self.source.blob_store.store(oid, blob)
            self.loaded[file] = lines
        return self.loaded[file]

    def cite(self, file, first, last):
        if self.source and file in self.source.lines:
            return self.source.cite(file, first, last)
        lines = self.lines(file)
        if not 1 <= first <= last <= len(lines):
            raise ValueError("Document span is outside the pinned blob")
        text = "".join(lines[first - 1:last])
        oid, checksum = self.paths[file], digest(text.encode())
        return {"repo": self.repo, "commit": self.commit, "path": file,
                "blob_oid": oid, "start_line": first, "end_line": last,
                "sha256": checksum, "id": key(self.repo, self.commit, file, oid, first, last, checksum),
                "text": text, "display": f"{self.repo}@{self.commit}:{file}#L{first}-L{last}"}

    def sections(self, file):
        lines = self.lines(file)
        headings = []
        fence = None
        for number, line in enumerate(lines, 1):
            if marker := re.match(r"^\s*([~\x60]{3,})", line):
                token = marker[1]
                if fence is None:
                    fence = token
                elif token.startswith(fence):
                    fence = None
                continue
            heading = re.match(r"^(#{1,6})\s+(.+?)\s*$", line)
            if heading and fence is None:
                headings.append((number, len(heading[1]), heading[2]))
        parents = []
        for index, (start, level, title) in enumerate(headings):
            while parents and parents[-1][0] >= level:
                parents.pop()
            parents.append((level, title))
            end = next((later - 1 for later, depth, _ in headings[index + 1:] if depth <= level), len(lines))
            yield {"title": title, "hierarchy": [t for _, t in parents], "start": start, "end": end}

    def root_readme(self):
        return next((path for path in self.paths if "/" not in path and PurePosixPath(path).stem.casefold() == "readme"), None)

    def primary_sections(self, file, pattern):
        matches = [section for section in self.sections(file) if re.search(pattern, section["title"], re.I)]
        accepted = []
        for section in matches:
            if not any(item["start"] <= section["start"] <= item["end"] for item in accepted):
                accepted.append(section)
        return accepted


def linked_documents(repo, commit, path):
    # A declared, separate provenance boundary. No runtime code is imported.
    shell = type("GitPin", (), {"repo_id": repo, "commit": commit, "git_path": path, "lines": {}})()
    return Documents(shell)


def link(span):
    path = quote(span["path"], safe="/")
    return (f"https://github.com/{span['repo']}/blob/{span['commit']}/{path}"
            f"#L{span['start_line']}-L{span['end_line']}")
