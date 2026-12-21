"""Code-only adaptation of Factory unified_packing.allocate at fcad012."""

from factory.code.source import canonical


def allocate_delivery(packed, strategy, revision, limit, count):
    """Admit complete ranked groups with the exact serialized token cost."""
    groups = packed["groups"]
    registry = packed["provenance_registry"]
    required = set(packed["coverage"]["required"])
    roles_before = {role for group in groups for role in group.get("roles", ())}
    prior_omissions = packed["omitted_groups"] + packed["omitted_compact_groups"]
    fields = ("path", "commit", "start_line", "end_line", "blob_oid", "sha256", "text")

    def render(selection):
        # Code evidence has no runtime module dependencies. Every span ID in
        # each selected Factory group is a mandatory root of the closure.
        labels = tuple(dict.fromkeys(label for index in selection for label in groups[index]["evidence"]))
        records = []
        for label in labels:
            span = registry[label]
            records.append({key: span[key] for key in fields})
        # A strict containing span already carries the nested span's bytes.
        # Keep both verified locators and digests, with a source-range reference.
        by_blob = {}
        for record in records:
            by_blob.setdefault((record["path"], record["blob_oid"]), []).append(record)
        for spans in by_blob.values():
            maximal = []
            for span in sorted(spans, key=lambda row: (row["start_line"], -row["end_line"])):
                parent = next((candidate for candidate in maximal if candidate["end_line"] >= span["end_line"]), None)
                if parent is None:
                    maximal.append(span)
                    continue
                span["text_from"] = [parent["start_line"], parent["end_line"]]
                del span["text"]
        present = {role for index in selection for role in groups[index].get("roles", ())}
        missing = required - present
        token_omissions = len(groups) - len(selection)
        omitted = prior_omissions + token_omissions
        budget_limited = bool(omitted)
        if (not selection and groups) or missing & roles_before:
            status = "budget_limited"
        elif not selection:
            status = "budget_limited" if budget_limited else "empty"
        elif missing or omitted or packed["status"] != "complete" or packed["fallback_reason"]:
            status = "partial"
        else:
            status = "complete"
        summary = {"status": status, "selectedGroups": len(selection), "omittedGroups": omitted,
                   "tokenOmittedGroups": token_omissions, "missingRoles": sorted(missing),
                   "budgetLimited": budget_limited}
        text = "\n".join(("Knowledge Engine V2 committed evidence", "Revision " + revision,
                          "Strategy " + strategy,
                          "Disposition " + canonical({**summary, "reason": packed["fallback_reason"]}),
                          canonical(records)))
        return text, count(text), summary

    # Preserve the ranked order. As in Factory, required evidence gets the
    # first opportunity to consume the shared budget.
    selection = tuple(range(len(groups)))
    text, tokens, summary = render(selection)
    if tokens <= limit:
        return text, tokens, summary
    selection = ()
    text, tokens, summary = render(selection)
    if tokens > limit:
        return None
    priority = sorted(range(len(groups)), key=lambda i: not required.intersection(groups[i].get("roles", ())))
    for index in priority:
        trial = tuple(sorted((*selection, index)))
        wire, used, receipt = render(trial)
        if used <= limit:
            selection, text, tokens, summary = trial, wire, used, receipt
    return text, tokens, summary
