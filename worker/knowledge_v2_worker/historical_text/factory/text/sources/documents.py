"""Validate source identity and verify bytes before decoding."""
import hashlib
import re

from ..contracts import Authority, Document, SourceInput, stable, validate_label, validate_revision


def verify_path(path: str) -> str:
    if (not isinstance(path, str) or not path or "\\" in path or ":" in path
            or any(ord(c) < 32 or 0xD800 <= ord(c) <= 0xDFFF for c in path)
            or any(part in {"", ".", ".."} for part in path.split("/"))):
        raise ValueError("Invalid canonical repository-relative path")
    return path


def verify_document(source: SourceInput) -> Document:
    descriptor = source.descriptor
    validate_label(descriptor.repo, "repository identity")
    validate_revision(descriptor.revision)
    verify_path(descriptor.path)
    validate_label(descriptor.source, "source locator")
    if not isinstance(descriptor.authority, Authority):
        raise ValueError("Authority must be explicitly verified or unknown")
    if not isinstance(source.content, bytes):
        raise TypeError("Source content must be original bytes")
    if type(descriptor.byte_length) is not int or len(source.content) != descriptor.byte_length:
        raise ValueError("Source byte length mismatch")
    if not isinstance(descriptor.sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", descriptor.sha256):
        raise ValueError("Expected a canonical SHA-256 digest")
    if hashlib.sha256(source.content).hexdigest() != descriptor.sha256:
        raise ValueError("Source SHA-256 mismatch")
    lines = tuple(source.content.decode("utf-8-sig", errors="strict").splitlines())
    identifier = stable("project", descriptor.repo, descriptor.revision, descriptor.path, descriptor.sha256)
    return Document(identifier, descriptor, source.content, lines)
