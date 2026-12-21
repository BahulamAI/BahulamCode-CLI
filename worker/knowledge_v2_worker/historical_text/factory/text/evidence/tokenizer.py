"""Exact token counter contract and optional pinned benchmark adapter."""
from dataclasses import dataclass
import hashlib
from pathlib import Path
from typing import Protocol


LINE_SPANS_V1 = "pinned-line-span-v1"
SEPARATOR = "\n\n"
ASSET_SHA256 = "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66"
ASSET_BYTES = 711396
RUNTIME_VERSION = "0.21.4"


class UnsupportedTokenizer(ValueError):
    """There is no supported exact tokenizer for the requested context."""


@dataclass(frozen=True)
class TokenizerIdentity:
    name: str
    revision: str
    asset_sha256: str
    runtime_version: str
    serialization: str = LINE_SPANS_V1
    add_special_tokens: bool = False
    truncation: bool = False
    padding: bool = False


class ExactTokenizer(Protocol):
    @property
    def identity(self) -> TokenizerIdentity: ...

    def count(self, context: str) -> int: ...


_PINNED_IDENTITY = TokenizerIdentity("BAAI/bge-small-en-v1.5", "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a",
                                     ASSET_SHA256, RUNTIME_VERSION)


class PinnedWordPiece:
    """Offline BERT WordPiece with the pinned model's tokenizer JSON only."""

    identity = _PINNED_IDENTITY

    def __init__(self, path: str | Path):
        try:
            with Path(path).open("rb") as stream:
                asset = stream.read(ASSET_BYTES + 1)
        except OSError as error:
            raise UnsupportedTokenizer("Pinned tokenizer asset could not be read") from error
        if len(asset) != ASSET_BYTES or hashlib.sha256(asset).hexdigest() != ASSET_SHA256:
            raise UnsupportedTokenizer("Tokenizer asset is outside the supported pin")
        try:
            import tokenizers
        except (ImportError, OSError) as error:
            raise UnsupportedTokenizer("Tokenizers 0.21.4 is unavailable") from error
        if tokenizers.__version__ != RUNTIME_VERSION:
            raise UnsupportedTokenizer("Expected Tokenizers 0.21.4")
        self._backend = tokenizers.Tokenizer.from_str(asset.decode("utf-8"))
        self._backend.no_padding()
        self._backend.no_truncation()

    def count(self, context: str) -> int:
        return len(self._backend.encode(context, add_special_tokens=False).ids)


def require_tokenizer(tokenizer: ExactTokenizer | None) -> ExactTokenizer:
    if (not isinstance(getattr(tokenizer, "identity", None), TokenizerIdentity)
            or not callable(getattr(tokenizer, "count", None))):
        raise UnsupportedTokenizer("No exact tokenizer is configured")
    if tokenizer.identity.serialization != LINE_SPANS_V1:
        raise UnsupportedTokenizer("Tokenizer does not support this serialization")
    return tokenizer


def count_tokens(tokenizer: ExactTokenizer, text: str) -> int:
    value = tokenizer.count(text)
    if type(value) is not int or value < 0:
        raise UnsupportedTokenizer("Exact tokenizer returned an invalid count")
    return value


def certified_separator(tokenizer: ExactTokenizer) -> bool:
    # The pinned asset has BERT whitespace normalization and WordPiece pre-token boundaries.
    # Its literal added tokens contain no whitespace and neither consume nor strip neighbors.
    # Without a postprocessor, padding or truncation, two LF characters separate fragments.
    from .tokenizer_ipc import IsolatedWordPiece

    return type(tokenizer) in (PinnedWordPiece, IsolatedWordPiece) and tokenizer.identity == _PINNED_IDENTITY
