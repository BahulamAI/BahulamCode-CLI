"""Pack ranked evidence groups with short IDs and a separate pinned registry."""
from factory.code.document_evidence import link
from factory.code.source import canonical


def size(value):
    return len(canonical(value).encode("ascii"))


def compact(result, source, budget):
    if not 2 <= budget <= 100_000:
        raise ValueError("Evidence budget must be between 2 and 100000 bytes")
    registry, lookup = {}, {}
    raw_groups = result["groups"]
    for row in raw_groups:
        for span in row.get("citations", ()):
            if ((span["repo"], span["commit"]) != (source.repo_id, source.commit)
                    or not source.validate(span)):
                raise ValueError("Citation failed pinned-source verification")
            if span["id"] not in lookup:
                label = f"E{len(registry) + 1:03}"
                lookup[span["id"]] = label
                registry[label] = {**span, "url": link(span)}

    records, included, packed = [], set(), []
    used = 2
    for row in raw_groups:
        ids = list(dict.fromkeys(lookup[span["id"]] for span in row.get("citations", ())))
        new = [{"id": label, "text": registry[label]["text"]} for label in ids if label not in included]
        extra = sum(size(item) for item in new) + max(0, len(new) - int(not records))
        if used + extra > budget:
            continue
        records.extend(new)
        included.update(ids)
        used += extra
        packed.append({**{name: value for name, value in row.items() if name != "citations"}, "evidence": ids})
    assert size(records) == used

    guides = []
    for row in result.get("relevant_memory", []):
        ids = [lookup.get(identity) for identity in row["source_citation_ids"]]
        if all(label in included for label in ids):
            guides.append({**{name: value for name, value in row.items() if name != "source_citation_ids"},
                           "evidence": ids})
    required = set(result["coverage"]["required"])
    present = {role for row in packed for role in row.get("roles", ())}
    omitted = len(raw_groups) - len(packed)
    return {
        **result, "groups": packed, "relevant_memory": guides,
        "status": "overflow" if omitted else result["status"],
        "coverage": {**result["coverage"], "present": sorted(present), "missing": sorted(required - present)},
        "compact_context": records, "provenance_registry": registry,
        "compact_budget": {"unit": "canonical_json_utf8_bytes", "used": used, "limit": budget},
        "omitted_compact_groups": omitted, "omitted_context_ids": [label for label in registry if label not in included],
    }


def retrieve(workspace, question, *, mode="auto", strategy="auto", symbol=None, kind=None, path=None, budget=12000):
    active = workspace.current()
    resolved = ("guided" if symbol or path else "semantic") if mode == "auto" else mode
    result = workspace.memory.ask(active["repo"], question, mode=resolved, strategy=strategy,
                                  symbol=symbol, kind=kind, path=path, budget=100_000)
    if result["generation"] != active["generation"] or result["commit"] != active["commit"]:
        raise ValueError("The published generation changed during retrieval. Switch to the repository again.")
    packed = compact(result, workspace.code.source, budget)
    return {**packed, "requested_mode": mode, "project": active["project"], "owner": active["owner"]}
