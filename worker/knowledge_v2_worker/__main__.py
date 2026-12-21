"""Stage 5 control protocol for a trusted, project-bound Code worker."""

import hashlib
import json
import os
import re
import sys
from pathlib import Path

VERSION = "1.0"
FRAME_LIMIT = 1024 * 1024
IDENTITY_KEYS = {"engine", "schema", "projectHash", "revision"}
REQUEST_KEYS = {"version", "id", "operation", "identity"}


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate field")
        result[key] = value
    return result


def valid_identity(identity):
    return (
        isinstance(identity, dict)
        and identity.keys() == IDENTITY_KEYS
        and identity["engine"] == "v2"
        and type(identity["schema"]) is int
        and identity["schema"] == 1
        and isinstance(identity["projectHash"], str)
        and re.fullmatch(r"[a-f0-9]{16}", identity["projectHash"]) is not None
        and isinstance(identity["revision"], str)
        and re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", identity["revision"]) is not None
    )


def main():
    code_profile = sys.argv[1:] == ["--code-profile"]
    if sys.argv[1:] and not code_profile:
        return 2
    if code_profile:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from windows_job import bind_worker_job
        bind_worker_job()
        from code_profile import CodeError, CodeProfile
    identity = None
    adapter = None
    seen = set()
    build = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    while True:
        raw = sys.stdin.buffer.readline(FRAME_LIMIT + 1)
        if not raw:
            if code_profile:
                os._exit(0)
            return 0
        if len(raw) > FRAME_LIMIT or not raw.endswith(b"\n"):
            return 2
        try:
            request = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object)
            if not isinstance(request, dict):
                return 2
            operation = request.get("operation")
            keys = REQUEST_KEYS | {"payload"} if code_profile and operation in ("retrieve", "graph") else REQUEST_KEYS
            if request.keys() != keys:
                return 2
            request_id = request["id"]
            scope = request["identity"]
            if (
                request["version"] != VERSION
                or not isinstance(request_id, str)
                or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", request_id)
                or request_id in seen
                or len(seen) >= 10_000
                or not valid_identity(scope)
            ):
                return 2
        except (ValueError, RecursionError):
            return 2
        seen.add(request_id)
        if identity is None:
            if operation != "hello":
                return 2
            identity = scope
            capabilities = ["inspect"]
            if code_profile:
                adapter = CodeProfile(identity)
                capabilities += ["index", "restore", "retrieve", "graph"]
            result = {"build": build, "capabilities": capabilities}
        else:
            if scope != identity:
                return 2
            if operation in ("inspect", "shutdown"):
                result = {"status": "ok"}
            elif adapter and operation in ("index", "restore", "retrieve", "graph"):
                try:
                    if operation == "retrieve":
                        result = adapter.retrieve(request["payload"])
                    elif operation == "graph":
                        result = adapter.graph(request["payload"])
                    else:
                        result = adapter.prepare(operation)
                except CodeError as error:
                    result = {"error": str(error)}
                except ValueError:
                    result = {"error": "INTEGRITY" if operation == "restore" else "INVALID"}
                except (OSError, KeyError, TypeError, RuntimeError):
                    result = {"error": "UNAVAILABLE"}
            else:
                return 2
        frame = {key: request[key] for key in REQUEST_KEYS}
        frame["result"] = result
        wire = json.dumps(frame, separators=(",", ":")).encode("utf-8") + b"\n"
        if len(wire) > FRAME_LIMIT:
            frame["result"] = {"error": "UNAVAILABLE"}
            wire = json.dumps(frame, separators=(",", ":")).encode("utf-8") + b"\n"
        sys.stdout.buffer.write(wire)
        sys.stdout.buffer.flush()
        if operation == "shutdown":
            # Operations are synchronous and release file/process handles before
            # acknowledging. Skip potentially long interpreter teardown of the
            # retained Code index, and let Windows release the job handle.
            if code_profile:
                os._exit(0)
            return 0


if __name__ == "__main__":
    raise SystemExit(main())
