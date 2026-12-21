"""Conservative admission and source observations for newly ingested repositories."""
import ast
import re
import tomllib
from pathlib import PurePosixPath

from .source import SCRIPT

LANGUAGES = {
    ".py": "Python", ".go": "Go", ".rs": "Rust", ".rb": "Ruby", ".java": "Java",
    ".kt": "Kotlin", ".cs": "C#", ".c": "C", ".cpp": "C++", ".h": "C/C++",
    ".php": "PHP", ".swift": "Swift", ".sql": "SQL", ".sh": "Shell",
    ".html": "HTML", ".css": "CSS", ".vue": "Vue", ".svelte": "Svelte",
}
LANGUAGES.update({ext: "TypeScript" if ext in {".ts", ".tsx", ".mts", ".cts"} else "JavaScript" for ext in SCRIPT})
MANIFESTS = {"package.json", "pyproject.toml", "requirements.txt", "go.mod", "Cargo.toml",
             "Gemfile", "pom.xml", "Dockerfile", "Procfile", "tsconfig.json",
             "pnpm-workspace.yaml", "deployment.yaml", "compose.yaml", "docker-compose.yml"}
EXCLUDED = {"dist", "build", "coverage", "node_modules", "vendor", ".venv", "__pycache__", ".git", "generated"}


def admit_generic(path):
    if EXCLUDED.intersection(part.casefold() for part in path.parts) or path.name.endswith((".min.js", ".map", ".generated.ts")):
        return "generated_or_dependency_path"
    if path.name in MANIFESTS or path.name.casefold() in {"readme", "readme.md", "readme.rst", "readme.txt"}:
        return None
    return None if path.suffix.casefold() in LANGUAGES else "unsupported_or_non_source"


def source_templates(file, lines):
    rows = []
    path = PurePosixPath(file)

    def add(predicate, value, line):
        rows.append({"subject": file, "predicate": predicate, "value": value, "anchors": [[file, line, line]]})

    if path.suffix in LANGUAGES and path.suffix not in SCRIPT:
        add("source-language", LANGUAGES[path.suffix], 1)
    if path.name.casefold().startswith("readme"):
        for number, line in enumerate(lines[:50], 1):
            line = line.strip().lstrip(">").strip()
            if len(line) >= 28 and line[0].isalnum() and "<" not in line and "http" not in line:
                add("readme-description", line[:460], number)
                break
    if path.name == "pyproject.toml":
        try:
            project = tomllib.loads("".join(lines)).get("project", {})
        except ValueError:
            project = {}
        description = project.get("description") if isinstance(project, dict) else None
        if isinstance(description, str) and description:
            for number, line in enumerate(lines, 1):
                if re.match(r"^\s*description\s*=", line) and description in line:
                    add("declared-component-purpose", description[:460], number)
                    break
    if path.name == "requirements.txt":
        for number, line in enumerate(lines, 1):
            if match := re.fullmatch(r"\s*([A-Za-z0-9_.-]+)((?:[=~<>!].*?)?)\s*", line):
                add("declares-dependencies", {"name": match[1], "value": match[2].strip() or "declared"}, number)
    if file.endswith(".py") and (path.name.startswith("test_") or path.name.endswith("_test.py")):
        add("test-file-by-convention", file, 1)
    return rows


def extend_symbols(snapshot, compiler):
    errors = 0
    count = 0
    for file, lines in snapshot.lines.items():
        if not file.endswith(".py"):
            continue
        try:
            parsed = ast.parse("".join(lines), filename=file)
        except (SyntaxError, RecursionError):
            errors += 1
            continue
        count += 1
        for node in ast.walk(parsed):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                compiler["symbols"].append({
                    "name": node.name, "file": file, "line": node.lineno, "column": node.col_offset + 1,
                    "kind": "ClassDeclaration" if isinstance(node, ast.ClassDef) else "FunctionDeclaration",
                    "exported": not node.name.startswith("_"), "parser": "python-ast",
                })
    compiler["python_ast"] = {"parsed": count, "skipped": errors, "roles": ["definition"]}
