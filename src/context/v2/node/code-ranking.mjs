// Port of the original V2 ranking.py and service.py. V1 indexing is not used.
import path from 'node:path';
import { casefold, compare, canonical, key, fail, splitLines } from './common.mjs';
export const LIMIT = 20;
const STOP = new Set('a an and are as at be by can code does find for from how in is it of on or that the this to what when where which who with'.split(' '));
export const codeTokens = text => casefold(text.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2')).match(/[\p{L}\p{N}]+/gu) ?? [];
const identifiers = text => text.match(/[\p{L}\p{N}_$]+/gu) ?? [];
const frequencies = tokens => { const counts = new Map(); for (const t of tokens)
    counts.set(t, (counts.get(t) ?? 0) + 1); return counts; };
export class Postings {
    constructor(chunks, field = false) {
        this.chunks = chunks;
        this.field = field;
        this.postings = new Map();
        this.ident = new Map();
        this.names = new Map();
        this.norm = new Map();
        this.idf = new Map();
        const lengths = [];
        for (const [id, c] of Object.entries(chunks)) {
            const doc = frequencies([...codeTokens(c.source_text), ...codeTokens(c.file), ...codeTokens(c.symbol ?? '')]);
            lengths.push([id, [...doc.values()].reduce((a, b) => a + b, 0)]);
            for (const [term, tf] of doc) {
                if (!this.postings.has(term))
                    this.postings.set(term, []);
                this.postings.get(term).push([id, tf]);
            }
            if (field) {
                for (const term of new Set(identifiers(c.source_text))) {
                    if (!this.names.has(term))
                        this.names.set(term, new Set());
                    this.names.get(term).add(id);
                }
                for (const term of new Set(codeTokens(c.file))) {
                    if (!this.ident.has(term))
                        this.ident.set(term, []);
                    this.ident.get(term).push(id);
                }
            }
        }
        const avg = lengths.reduce((sum, [, n]) => sum + n, 0) / (lengths.length || 1);
        for (const [id, n] of lengths)
            this.norm.set(id, 1.2 * (.25 + .75 * n / (avg || 1)));
        for (const [term, rows] of this.postings)
            this.idf.set(term, Math.log1p((lengths.length - rows.length + .5) / (rows.length + .5)));
    }
    search(text, limit = LIMIT, request = {}) {
        const terms = [...new Set(codeTokens(text))].sort(compare).filter(t => !this.field || !STOP.has(t));
        let allowed;
        if (this.field && request.symbol)
            allowed = this.names.get(request.symbol) ?? new Set();
        if (this.field && request.path)
            allowed = new Set(Object.entries(this.chunks).filter(([id, c]) => c.file === request.path && (!allowed || allowed.has(id))).map(([id]) => id));
        const scores = new Map(), add = (id, n) => { if (!allowed || allowed.has(id))
            scores.set(id, (scores.get(id) ?? 0) + n); };
        for (const t of terms) {
            for (const [id, tf] of this.postings.get(t) ?? [])
                add(id, this.idf.get(t) * tf * 2.2 / (tf + this.norm.get(id)));
            if (this.field)
                for (const id of this.ident.get(t) ?? [])
                    add(id, .18 * this.idf.get(t));
        }
        if (this.field)
            for (const symbol of [...new Set(identifiers(text))].sort(compare)) {
                if (casefold(symbol) === symbol && !symbol.includes('_'))
                    continue;
                const ids = this.names.get(symbol) ?? new Set();
                if (ids.size > 0 && ids.size <= 200)
                    for (const id of ids)
                        add(id, 2 + Math.log1p(Object.keys(this.chunks).length / ids.size));
            }
        return [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a) || compare(this.chunks[a].file, this.chunks[b].file) || this.chunks[a].start_line - this.chunks[b].start_line)
            .slice(0, limit).map(id => ({ chunk_id: id, why: `${this.field ? 'Field ' : ''}BM25 ${scores.get(id).toFixed(6)}`, native_score: [this.field ? 'field-bm25' : 'bm25', scores.get(id)] }));
    }
}
const PLATFORMS = { browser: ['apps/bahulam/', 'packages/chat-render-web/'], mobile: ['apps/bahulam-mobile/', 'packages/chat-render-mobile/'], desktop: ['apps/bahulam-desktop/'] };
const CLUES = { browser: ['browser', 'web', 'next', 'nextjs'], mobile: ['mobile', 'expo', 'android', 'ios', 'react native'], desktop: ['desktop', 'electron'] };
export class Focused {
    constructor(base) {
        this.base = base;
        this.chunks = base.chunks;
        this.features = new Map();
        for (const [id, c] of Object.entries(this.chunks)) {
            const lines = splitLines(c.source_text), windows = [];
            for (let i = 0; i < lines.length; i += 5)
                windows.push(new Set(codeTokens(lines.slice(i, i + 10).join('\n'))));
            const tags = Object.entries(PLATFORMS).filter(([, p]) => p.some(prefix => c.file.startsWith(prefix))).map(([tag]) => tag);
            this.features.set(id, { windows, name: new Set(codeTokens(path.posix.basename(c.file, path.posix.extname(c.file)))), tags,
                test: /(^|\/)(test|tests|__tests__)(\/|$)|\.(test|spec)\./.test(c.file), doc: c.file.endsWith('.mdx') });
        }
    }
    rankPool(text) {
        const words = new Set(codeTokens(text).filter(t => !STOP.has(t) && !['show', 'locate', 'tell', 'source', 'implementation'].includes(t)));
        const clues = Object.entries(CLUES).filter(([, terms]) => terms.some(t => new RegExp(`(?<![\\p{L}\\p{N}_-])${t}(?![\\p{L}\\p{N}_-])`, 'u').test(casefold(text)))).map(([k]) => k);
        const wantsTest = ['test', 'tests', 'assertion', 'smoke', 'fixture'].some(t => words.has(t));
        const wantsDocs = ['documentation', 'docs', 'guide', 'mdx'].some(t => words.has(t));
        const lexical = this.base.lexical.search(text, 120);
        if (!lexical.length)
            return [];
        const raw = lexical.map(row => Number(row.why.split(' ').at(-1))), scale = Math.max(raw[0], 1);
        const sum = terms => [...terms].filter(t => words.has(t)).sort(compare).reduce((n, t) => n + (this.base.lexical.idf.get(t) ?? 0), 0);
        const featureScale = Math.max([...words].reduce((n, t) => n + (this.base.lexical.idf.get(t) ?? 0), 0), 1);
        return lexical.map((row, i) => {
            const f = this.features.get(row.chunk_id), local = Math.max(0, ...f.windows.map(sum));
            let score = .58 * raw[i] / scale + .75 * local / featureScale + .60 * sum(f.name) / featureScale;
            if (clues.length === 1 && f.tags.length)
                score += f.tags.includes(clues[0]) ? .12 : -.12;
            if (f.test && !wantsTest)
                score -= .10;
            if (f.doc && !wantsDocs)
                score -= .22;
            return [score, row.chunk_id];
        }).sort((a, b) => b[0] - a[0] || compare(a[1], b[1]));
    }
    diversify(pool) {
        const picked = [], byFile = new Map(), pending = [...pool];
        const adjusted = ([score, id]) => { const c = this.chunks[id]; return score - ((byFile.get(c.file) ?? []).some(other => Math.min(c.end_line, other.end_line) >= Math.max(c.start_line, other.start_line)) ? .12 : 0); };
        while (pending.length && picked.length < LIMIT) {
            pending.sort((a, b) => adjusted(b) - adjusted(a) || compare(a[1], b[1]));
            const best = pending.shift(), c = this.chunks[best[1]];
            if (!byFile.has(c.file))
                byFile.set(c.file, []);
            byFile.get(c.file).push(c);
            picked.push(best);
        }
        return picked;
    }
}
export function packGroups(groups, budget, required = [], typed = false) {
    const output = [];
    let omitted = 0, used = 2;
    for (const group of groups) {
        const extra = Buffer.byteLength(canonical(group)) + (output.length ? 1 : 0);
        if (used + extra <= budget) {
            output.push(group);
            used += extra;
        }
        else
            omitted++;
    }
    const present = [...new Set(output.flatMap(g => g.roles ?? []))].sort(compare), missing = required.filter(r => !present.includes(r)).sort(compare);
    return { status: omitted ? 'overflow' : !output.length ? 'unavailable' : missing.length || !typed ? 'partial' : 'complete', groups: output, omitted_groups: omitted,
        coverage: { required: [...required].sort(compare), present, missing, post_serialization_checked: true, semantic_completeness_known: typed },
        budget: { unit: 'canonical_json_utf8_bytes_for_groups', limit: budget, used } };
}
export class Code {
    constructor(snapshot, compiler) {
        this.source = snapshot;
        this.compiler = compiler;
        this.chunks = snapshot.chunks;
        this.lexical = new Postings(this.chunks, true);
        this.focused = new Focused(this);
        this.byName = new Map();
        for (const row of compiler.symbols) {
            if (!this.byName.has(row.name))
                this.byName.set(row.name, []);
            this.byName.get(row.name).push(row);
        }
        this.generation = key('factory-code-demo-v1', '5.8.3', snapshot.fingerprint, compiler);
    }
    rankCandidates(text, strategy = 'auto', symbol, kind, file) {
        if (typeof text !== 'string' || !text.trim() || text.length > 2000)
            throw fail('Use a query between 1 and 2000 characters.');
        if (kind && (!symbol || !['definition', 'reference', 'call'].includes(kind)))
            throw fail('Typed navigation requires a symbol and a supported role.');
        const seats = { 'CODE-S1': 'v2-typed', 'CODE-S2': 'field-bm25', 'CODE-S3': 'navigation', 'CODE-S4': null, 'CODE-S5': 'field-bm25', 'CODE-S6': 'navigation' };
        if (!['auto', 'field-bm25', 'focused', 'navigation', 'v2-typed', ...Object.keys(seats)].includes(strategy))
            throw fail('Unsupported retrieval strategy.');
        if (strategy === 'CODE-S4')
            return { requested_strategy: strategy, actual_strategy: null, fallback_reason: 'deep_trace_vacant', groups: [], native_scores: [] };
        let actual = Object.hasOwn(seats, strategy) ? seats[strategy] : strategy;
        kind ??= 'definition';
        if (actual === 'auto')
            actual = symbol ? 'navigation' : 'field-bm25';
        let fallback = null, groups = [], scores = [], ranked = [];
        const request = { ...(symbol ? { symbol } : {}), ...(file ? { path: file } : {}), kind };
        if (actual === 'navigation' && symbol) {
            const symbols = (this.byName.get(symbol) ?? []).filter(s => !file || s.file === file);
            if (symbols.length !== 1)
                fallback = 'ambiguous_or_missing_symbol';
            else {
                const definition = symbols[0], evidence = this.source.cite(definition.file, definition.line, definition.line);
                groups.push({ roles: ['definition'], symbol, citations: [evidence] });
                if (definition.parser === 'python-ast') {
                    actual = 'python-ast';
                    if (kind !== 'definition')
                        fallback = 'python_static_definition_only';
                }
                else if (kind !== 'definition')
                    for (const site of this.compiler.sites) {
                        if (site.kind !== (kind === 'call' ? 'resolved-call' : 'reference') || site.target_file !== definition.file || site.target_line !== definition.line || site.target_column !== definition.column)
                            continue;
                        groups.push({ roles: [kind], symbol, citations: [this.source.cite(site.file, site.line, site.line), evidence] });
                    }
            }
        }
        else if (actual === 'focused' || actual === 'v2-typed') {
            if (actual === 'v2-typed') {
                actual = 'focused';
                fallback = 'outside_qualified_snapshot';
            }
            ranked = symbol || file ? this.lexical.search(text, LIMIT, request) : this.focused.diversify(this.focused.rankPool(text)).map(([score, id]) => ({ chunk_id: id, why: 'Focused lexical ranking', native_score: ['focused-pool', score] }));
        }
        else {
            if (actual === 'navigation') {
                actual = 'field-bm25';
                fallback = 'no_structured_symbol';
            }
            ranked = this.lexical.search(text, LIMIT, request);
        }
        scores = groups.map(() => [null, null]);
        for (const row of ranked) {
            const c = this.chunks[row.chunk_id];
            scores.push(row.native_score ?? [null, null]);
            groups.push({ roles: [], reason: row.why, citations: [this.source.cite(c.file, c.start_line, c.end_line)] });
        }
        return { requested_strategy: strategy, actual_strategy: actual, fallback_reason: fallback, repo: this.source.repo_id, commit: this.source.commit, index_generation: this.generation, groups, native_scores: scores };
    }
    retrieve(text, { strategy = 'auto', symbol, kind, path: file, budget = 12000 } = {}) {
        const result = this.rankCandidates(text, strategy, symbol, kind, file), { groups, native_scores, ...rest } = result;
        return { ...rest, ...packGroups(groups, budget, symbol ? [kind || 'definition'] : [], Boolean(symbol)) };
    }
}
