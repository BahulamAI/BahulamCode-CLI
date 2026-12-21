"""Classify source paths in the pinned Git tree before reading any content."""
from pathlib import PurePosixPath


def source_kind(path: str) -> str | None:
    parts = PurePosixPath(path).parts
    name = parts[-1]
    if name == "AGENTS.md":
        return "agents"
    if name == "AGENTS.override.md":
        return "agents_override"
    if name == "CLAUDE.md":
        return "claude"
    if name == "copilot-instructions.md" and parts[-2:-1] == (".github",):
        return "workspace"
    if name.endswith(".instructions.md"):
        return "path_scoped"
    return None


def reserved_path(path: str) -> bool:
    return source_kind(path) is not None or unsupported_format(path)


def unsupported_format(path: str) -> bool:
    if source_kind(path) is not None:
        return False
    parts = PurePosixPath(path.casefold()).parts
    name = parts[-1]
    pairs = set(zip(parts, parts[1:]))
    return (name in {"agents.md", "agents.override.md", "claude.md", "claude.local.md", "skill.md",
                     ".cursorrules", ".windsurfrules", "gemini.md"}
            or name.endswith((".instructions.md", ".instructions.yaml", ".instructions.yml"))
            or any(part in {".agents", ".claude", ".codex"} for part in parts[:-1])
            or bool(pairs & {(".github", "agents"), (".github", "instructions"),
                              (".cursor", "rules"), (".windsurf", "rules")})
            or (name == "copilot-instructions.md" and parts[-2:-1] == (".github",)))
