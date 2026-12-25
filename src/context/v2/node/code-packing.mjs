// Ports of original runtime/context.py and code_delivery.py.
import { canonical, compare, fail } from './common.mjs';
const size = value => Buffer.byteLength(canonical(value));
const quote = text => encodeURIComponent(text).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
export function compact(result, source, budget) {
    const registry = {}, lookup = new Map();
    for (const group of result.groups)
        for (const span of group.citations ?? []) {
            if (span.repo !== source.repo_id || span.commit !== source.commit || !source.validate(span))
                throw fail('Citation failed pinned-source verification.', 'INTEGRITY');
            if (!lookup.has(span.id)) {
                const label = `E${String(lookup.size + 1).padStart(3, '0')}`;
                lookup.set(span.id, label);
                registry[label] = { ...span, url: `https://github.com/${span.repo}/blob/${span.commit}/${span.path.split('/').map(quote).join('/')}#L${span.start_line}-L${span.end_line}` };
            }
        }
    const records = [], included = new Set(), groups = [];
    let used = 2;
    for (const group of result.groups) {
        const ids = [...new Set((group.citations ?? []).map(span => lookup.get(span.id)))];
        const added = ids.filter(id => !included.has(id)).map(id => ({ id, text: registry[id].text }));
        const extra = added.reduce((n, item) => n + size(item), 0) + Math.max(0, added.length - (records.length ? 0 : 1));
        if (used + extra > budget)
            continue;
        records.push(...added);
        ids.forEach(id => included.add(id));
        used += extra;
        const { citations, ...rest } = group;
        groups.push({ ...rest, evidence: ids });
    }
    if (size(records) !== used)
        throw fail('Invalid compact evidence byte accounting.', 'INTEGRITY');
    const present = [...new Set(groups.flatMap(g => g.roles ?? []))].sort(compare), omitted = result.groups.length - groups.length;
    return { ...result, groups, relevant_memory: [], status: omitted ? 'overflow' : result.status,
        coverage: { ...result.coverage, present, missing: result.coverage.required.filter(r => !present.includes(r)).sort(compare) },
        compact_context: records, provenance_registry: registry, compact_budget: { unit: 'canonical_json_utf8_bytes', used, limit: budget },
        omitted_compact_groups: omitted, omitted_context_ids: Object.keys(registry).filter(id => !included.has(id)) };
}
export function allocateDelivery(packed, strategy, revision, limit, tokenizer) {
    const groups = packed.groups, registry = packed.provenance_registry, required = new Set(packed.coverage.required);
    const rolesBefore = new Set(groups.flatMap(g => g.roles ?? [])), prior = packed.omitted_groups + packed.omitted_compact_groups;
    function render(selection) {
        const labels = [...new Set(selection.flatMap(i => groups[i].evidence))];
        const records = labels.map(id => Object.fromEntries(['path', 'commit', 'start_line', 'end_line', 'blob_oid', 'sha256', 'text'].map(k => [k, registry[id][k]])));
        const byBlob = new Map();
        for (const row of records) {
            const k = canonical([row.path, row.blob_oid]);
            if (!byBlob.has(k))
                byBlob.set(k, []);
            byBlob.get(k).push(row);
        }
        for (const spans of byBlob.values()) {
            const maximal = [];
            for (const span of spans.sort((a, b) => a.start_line - b.start_line || b.end_line - a.end_line)) {
                const parent = maximal.find(row => row.end_line >= span.end_line);
                if (!parent)
                    maximal.push(span);
                else {
                    span.text_from = [parent.start_line, parent.end_line];
                    delete span.text;
                }
            }
        }
        const present = new Set(selection.flatMap(i => groups[i].roles ?? [])), missing = [...required].filter(r => !present.has(r));
        const tokenOmissions = groups.length - selection.length, omitted = prior + tokenOmissions, budgetLimited = omitted > 0;
        const status = (!selection.length && groups.length) || missing.some(r => rolesBefore.has(r)) ? 'budget_limited' : !selection.length ? (budgetLimited ? 'budget_limited' : 'empty') :
            missing.length || omitted || packed.status !== 'complete' || packed.fallback_reason ? 'partial' : 'complete';
        const summary = { status, selectedGroups: selection.length, omittedGroups: omitted, tokenOmittedGroups: tokenOmissions, missingRoles: missing.sort(compare), budgetLimited };
        const text = ['Knowledge Engine V2 committed evidence', 'Revision ' + revision, 'Strategy ' + strategy,
            'Disposition ' + canonical({ ...summary, reason: packed.fallback_reason }), canonical(records)].join('\n');
        return { deliveryText: text, deliveryTokens: tokenizer.count(text), deliverySummary: summary };
    }
    let selected = groups.map((_, i) => i), result = render(selected);
    if (result.deliveryTokens <= limit)
        return result;
    selected = [];
    result = render(selected);
    if (result.deliveryTokens > limit)
        throw fail('V2 evidence envelope exceeds the token budget.', 'BUDGET');
    const priority = groups.map((_, i) => i).sort((a, b) => Number(!groups[a].roles.some(r => required.has(r))) - Number(!groups[b].roles.some(r => required.has(r))));
    for (const i of priority) {
        const trial = [...selected, i].sort((a, b) => a - b), next = render(trial);
        if (next.deliveryTokens <= limit) {
            selected = trial;
            result = next;
        }
    }
    return result;
}
