// Original V2 Text tokenization, heading chunks, BM25, FTS5 and exact lookup.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonical, casefold, compare, fail, sha, splitLines, stable, strictText, safePath } from './common.mjs';
import { tree, blobs, verifyBlob } from './source.mjs';
export function textTokens(text) {
    const tokens = [];
    for (const word of text.match(/[\p{L}\p{N}]+(?:[-._/][\p{L}\p{N}]+)*/gu) ?? []) {
        const whole = casefold(word);
        tokens.push(whole);
        const parts = casefold(word.replace(/([a-z0-9])([A-Z])/g, '$1 $2')).match(/[\p{L}\p{N}]+/gu) ?? [];
        if (parts.length !== 1 || parts[0] !== whole)
            tokens.push(...parts);
    }
    return tokens;
}
export const ftsTerm = term => 'z' + Buffer.from(term).toString('hex');
export const encodeUnit = (unit, file) => textTokens(`${file}\n${unit.heading}\n${unit.text}`).map(ftsTerm).join(' ');
export function reservedPath(file) {
    const parts = casefold(file).split('/'), name = parts.at(-1), pairs = parts.slice(1).map((p, i) => parts[i] + '/' + p);
    return ['agents.md', 'agents.override.md', 'claude.md', 'claude.local.md', 'skill.md', '.cursorrules', '.windsurfrules', 'gemini.md'].includes(name)
        || /\.instructions\.(?:md|yaml|yml)$/.test(name) || parts.slice(0, -1).some(p => ['.agents', '.claude', '.codex'].includes(p))
        || pairs.some(p => ['.github/agents', '.github/instructions', '.cursor/rules', '.windsurf/rules'].includes(p))
        || (name === 'copilot-instructions.md' && parts.at(-2) === '.github');
}
export function literalMetadata(text) {
    let lines = splitLines(text).slice(0, 64);
    if (lines[0] === '---' && lines.slice(1).includes('---'))
        lines = lines.slice(1, lines.indexOf('---', 1));
    else {
        const end = lines.findIndex(line => /^#{2,}\s/.test(line));
        if (end >= 0)
            lines = lines.slice(0, end);
    }
    const fields = {}, repeated = new Set();
    for (const line of lines) {
        const match = /^(?:[-*] )?(?:\*\*)?(status|version)(?:\*\*)?:(?:\*\*)?[ \t]+([^\x00-\x1f]{1,160})$/i.exec(line);
        if (match) {
            const field = match[1].toLowerCase();
            if (Object.hasOwn(fields, field))
                repeated.add(field);
            fields[field] = match[2].trim();
        }
    }
    return Object.fromEntries(Object.entries(fields).filter(([field]) => !repeated.has(field)));
}
export function document(repo, revision, file, bytes) {
    if (!safePath(file))
        throw fail('Invalid Text source path.');
    const text = strictText(bytes).replace(/^\uFEFF/, ''), checksum = sha(bytes);
    return { id: stable('project', repo, revision, file, checksum), descriptor: { repo, revision, path: file, sha256: checksum, byte_length: bytes.length,
            source: `git:${repo}@${revision}:${file}`, authority: { value: 'unknown', provenance: null } }, content: bytes, lines: splitLines(text) };
}
export function chunkText(doc) {
    let heading = '', first = 1, length = 0, marker = null;
    const units = [];
    const add = (start, end) => { if (doc.lines.slice(start - 1, end).some(line => line.trim()))
        units.push({ id: stable(doc.id, start, end), document_id: doc.id, heading, start, end, text: doc.lines.slice(start - 1, end).join('\n') }); };
    for (let i = 0; i < doc.lines.length; i++) {
        const line = doc.lines[i], number = i + 1, fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
        if (fence) {
            if (marker === null)
                marker = fence[1][0];
            else if (fence[1][0] === marker)
                marker = null;
        }
        const hit = marker === null ? /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null;
        if (number > first && (hit || (length + Array.from(line).length > 1300 && marker === null))) {
            add(first, number - 1);
            first = number;
            length = 0;
        }
        if (hit)
            heading = hit[2];
        length += Array.from(line).length + 1;
    }
    if (first <= doc.lines.length)
        add(first, doc.lines.length);
    return units;
}
export function textTree(root, revision) {
    const entries = [], issues = [];
    for (const row of tree(root, revision)) {
        let reason;
        if (!safePath(row.file) || row.file.split('/').some(p => casefold(p) === '.git'))
            reason = 'invalid_path';
        else if (row.kind !== 'blob' || !['100644', '100755'].includes(row.mode))
            reason = 'unsupported';
        else if (reservedPath(row.file))
            reason = 'excluded';
        else if (!['.md', '.markdown', '.txt', '.text'].includes(casefold(path.posix.extname(row.file))))
            reason = 'unsupported';
        if (reason)
            issues.push({ path: row.file, reason });
        else
            entries.push(row);
    }
    return { entries, issues };
}
export function collectText(root, revision, repository) {
    const { entries, issues } = textTree(root, revision);
    const sizes = new Map(entries.map(e => [e.oid, e.size]));
    if ([...sizes.values()].reduce((a, b) => a + b, 0) > 48 * 1024 * 1024)
        throw fail('Text Git input exceeds 48 MiB.', 'BUDGET');
    const contents = blobs(root, entries).output, sources = new Map(), inventory = {};
    let excluded = issues.length;
    for (const row of entries) {
        const raw = contents[row.oid];
        let doc;
        try {
            doc = document(repository, revision, row.file, raw);
        }
        catch (error) {
            if (error instanceof TypeError) {
                excluded++;
                continue;
            }
            throw error;
        }
        sources.set(row.file, doc);
        inventory[row.file] = { oid: row.oid, sha256: doc.descriptor.sha256, declared: literalMetadata(strictText(raw)) };
    }
    return { sources, inventory, excluded };
}
export function changes(previous, current) {
    const old = new Set(previous.keys()), now = new Set(current.keys()), removed = [...old].filter(p => !now.has(p)), added = [...now].filter(p => !old.has(p));
    const renamed = [];
    for (const p of removed) {
        const hash = previous.get(p).descriptor.sha256;
        const a = removed.filter(x => previous.get(x).descriptor.sha256 === hash), b = added.filter(x => current.get(x).descriptor.sha256 === hash);
        if (a.length === 1 && b.length === 1)
            renamed.push([p, b[0]]);
    }
    renamed.sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
    return { added: added.filter(p => !renamed.some(([, b]) => p === b)).sort(compare), modified: [...old].filter(p => now.has(p) && previous.get(p).descriptor.sha256 !== current.get(p).descriptor.sha256).sort(compare),
        deleted: removed.filter(p => !renamed.some(([a]) => p === a)).sort(compare), renamed, authority_changed: [] };
}
const rowsSQL = 'SELECT e.id,e.heading,e.text,d.path,d.revision,d.authority,e.start,e.end,e.document_id FROM evidence e JOIN documents d ON d.repository_id=e.repository_id AND d.id=e.document_id WHERE e.repository_id = ?';
export class TextIndex {
    constructor(location, partition, repository, { readOnly = false } = {}) {
        this.db = new DatabaseSync(location, { readOnly });
        this.partition = partition;
        this.repository = repository;
        try {
            this.db.exec('PRAGMA foreign_keys = ON');
            const version = this.db.prepare('PRAGMA user_version').get().user_version;
            if (version === 0 && !readOnly) {
                if (this.db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
                    throw fail('Database is not a Text Stage A index.', 'INTEGRITY');
                this.db.exec(fs.readFileSync(new URL('./text-schema.sql', import.meta.url), 'utf8') + '; PRAGMA user_version = 1');
            }
            else if (version !== 1)
                throw fail('Unsupported Text Stage A index.', 'INTEGRITY');
            this.repoId = this.db.prepare('SELECT id FROM repositories WHERE owner=? AND project=? AND namespace=? AND repo=?').get(...partition, repository)?.id;
        }
        catch (error) {
            this.db.close();
            throw error;
        }
    }
    build(sources, previous = new Map()) {
        const reuse = { documents: 0, spans: 0, encoded_spans: 0 };
        const byHash = new Map([...previous.values()].map(row => [row.descriptor.sha256, row]));
        this.db.exec('BEGIN IMMEDIATE');
        try {
            this.repoId = Number(this.db.prepare('INSERT INTO repositories(owner,project,namespace,repo) VALUES(?,?,?,?)').run(...this.partition, this.repository).lastInsertRowid);
            this.db.exec(`CREATE VIRTUAL TABLE documents_fts_${this.repoId} USING fts5(id UNINDEXED,revision UNINDEXED,authority UNINDEXED,content)`);
            const docStmt = this.db.prepare('INSERT INTO documents(repository_id,id,revision,path,sha256,byte_length,source,authority,authority_provenance,content) VALUES(?,?,?,?,?,?,?,?,?,?)');
            const spanStmt = this.db.prepare('INSERT INTO evidence(repository_id,id,document_id,heading,start,end,text) VALUES(?,?,?,?,?,?,?)');
            const ftsStmt = this.db.prepare(`INSERT INTO documents_fts_${this.repoId}(id,revision,authority,content) VALUES(?,?,?,?)`);
            for (const [name, doc] of [...sources].sort(([a], [b]) => compare(a, b))) {
                const d = doc.descriptor;
                let prior = byHash.get(d.sha256);
                if (previous.get(name)?.content.equals(doc.content))
                    prior = previous.get(name);
                if (prior && !prior.content.equals(doc.content))
                    prior = undefined;
                let spans;
                if (prior) {
                    reuse.documents++;
                    reuse.spans += prior.spans.length;
                    spans = prior.spans.map(s => ({ ...s, id: stable(doc.id, s.start, s.end), document_id: doc.id }));
                    if (name === prior.descriptor.path)
                        reuse.encoded_spans += spans.length;
                    else
                        spans = spans.map(s => ({ ...s, encoded: encodeUnit(s, name) }));
                }
                else
                    spans = chunkText(doc).map(s => ({ ...s, encoded: encodeUnit(s, name) }));
                docStmt.run(this.repoId, doc.id, d.revision, name, d.sha256, d.byte_length, d.source, d.authority.value, d.authority.provenance, doc.content);
                for (const s of spans) {
                    spanStmt.run(this.repoId, s.id, s.document_id, s.heading, s.start, s.end, s.text);
                    ftsStmt.run(s.id, d.revision, d.authority.value, s.encoded);
                }
            }
            this.db.exec(`INSERT INTO documents_fts_${this.repoId}(documents_fts_${this.repoId}) VALUES('integrity-check')`);
            this.db.exec('COMMIT');
            return reuse;
        }
        catch (error) {
            this.db.exec('ROLLBACK');
            throw error;
        }
    }
    verifySources(root, revision, metadata) {
        const expectedPartition = this.db.prepare('SELECT owner,project,namespace,repo FROM repositories').all();
        if (canonical(expectedPartition) !== canonical([{ owner: this.partition[0], project: this.partition[1], namespace: this.partition[2], repo: this.repository }])
            || this.db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' || this.db.prepare('PRAGMA foreign_key_check').get())
            throw fail('Text database scope or integrity mismatch.', 'INTEGRITY');
        const eligible = new Map(textTree(root, revision).entries.map(e => [e.file, e.oid])), sources = new Map();
        const docRows = this.db.prepare('SELECT * FROM documents WHERE repository_id=?').all(this.repoId);
        for (const row of docRows) {
            const raw = Buffer.from(row.content), doc = document(this.repository, revision, row.path, raw), entry = metadata.documents[row.path];
            if (!entry || row.id !== doc.id || row.revision !== revision || row.authority !== 'unknown' || row.authority_provenance !== null
                || row.source !== doc.descriptor.source || row.byte_length !== raw.length || row.sha256 !== sha(raw) || row.sha256 !== entry.sha256
                || eligible.get(row.path) !== entry.oid || canonical(literalMetadata(strictText(raw))) !== canonical(entry.declared))
                throw fail('Text source identity mismatch.', 'INTEGRITY');
            verifyBlob(entry.oid, raw);
            const spans = this.db.prepare(`SELECT e.id,e.document_id,e.heading,e.start,e.end,e.text,f.content AS encoded FROM evidence e JOIN documents_fts_${this.repoId} f ON f.id=e.id WHERE e.repository_id=? AND e.document_id=? ORDER BY e.start,e.end`).all(this.repoId, doc.id);
            const expected = chunkText(doc).map(s => ({ ...s, encoded: encodeUnit(s, row.path) }));
            if (canonical(spans) !== canonical(expected))
                throw fail('Text evidence or FTS tokens differ from source.', 'INTEGRITY');
            sources.set(row.path, { ...doc, spans });
        }
        if (canonical([...sources.keys()].sort(compare)) !== canonical(Object.keys(metadata.documents).sort(compare)))
            throw fail('Text inventory differs from its database.', 'INTEGRITY');
        const count = this.db.prepare('SELECT count(*) AS n FROM evidence WHERE repository_id=?').get(this.repoId).n;
        if (this.db.prepare(`SELECT count(*) AS n FROM documents_fts_${this.repoId}`).get().n !== count || [...sources.values()].reduce((n, d) => n + d.spans.length, 0) !== count)
            throw fail('Unexpected Text evidence rows.', 'INTEGRITY');
        this.sources = sources;
        return sources;
    }
    retrieve(request) {
        const { query = '', strategy = 'fts-exact', selector, authority, limit = 20 } = request;
        let ids;
        const route = selector ? 'exact' : strategy === 'bm25' ? 'bm25' : 'fts5';
        if (selector) {
            const rows = this.db.prepare(rowsSQL + ' AND d.revision=? AND d.path=? AND e.start<=? AND e.end>=? ORDER BY e.id').all(this.repoId, request.revision, selector.path, selector.line, selector.line);
            ids = rows.filter(r => authority === undefined || r.authority === authority).slice(0, limit).map(r => r.id);
        }
        else if (strategy === 'bm25') {
            const terms = new Set(textTokens(query)), rows = this.db.prepare(rowsSQL).all(this.repoId), postings = new Map();
            let total = 0;
            for (const row of rows) {
                const f = new Map();
                for (const t of textTokens(`${row.path}\n${row.heading}\n${row.text}`))
                    f.set(t, (f.get(t) ?? 0) + 1);
                const size = [...f.values()].reduce((a, b) => a + b, 0);
                total += size;
                for (const t of terms)
                    if (f.has(t)) {
                        if (!postings.has(t))
                            postings.set(t, []);
                        postings.get(t).push([row, f.get(t), size]);
                    }
            }
            const avg = rows.length ? total / rows.length : 1, scores = new Map();
            for (const t of [...terms].sort(compare)) {
                const posting = postings.get(t) ?? [], idf = Math.log1p((rows.length - posting.length + .5) / (posting.length + .5));
                for (const [row, frequency, size] of posting)
                    if (row.revision === request.revision && (authority === undefined || row.authority === authority))
                        scores.set(row.id, (scores.get(row.id) ?? 0) + idf * 2.2 * frequency / (frequency + 1.2 * (.25 + .75 * size / (avg || 1))));
            }
            ids = [...scores.keys()].sort((a, b) => scores.get(b) - scores.get(a) || compare(a, b)).slice(0, limit);
        }
        else {
            const search = [...new Set(textTokens(query).map(ftsTerm))].sort(compare).slice(0, 120).join(' OR '), table = `documents_fts_${this.repoId}`;
            ids = search ? this.db.prepare(`SELECT id FROM ${table} WHERE ${table} MATCH ? AND revision=?${authority !== undefined ? ' AND authority=?' : ''} ORDER BY bm25(${table}),id LIMIT ?`).all(search, request.revision, ...(authority !== undefined ? [authority] : []), limit).map(r => r.id) : [];
        }
        const citations = ids.map(id => {
            const row = this.db.prepare(rowsSQL + ' AND e.id=?').get(this.repoId, id), doc = this.sources.get(row?.path), unit = doc?.spans.find(s => s.id === id);
            if (!unit || row.revision !== request.revision || reservedPath(row.path) || canonical({ id: row.id, document_id: row.document_id, heading: row.heading, start: row.start, end: row.end, text: row.text }) !== canonical(Object.fromEntries(['id', 'document_id', 'heading', 'start', 'end', 'text'].map(k => [k, unit[k]]))))
                throw fail('Text evidence failed source verification.', 'INTEGRITY');
            return { id, document_id: doc.id, ...doc.descriptor, heading: unit.heading, start: unit.start, end: unit.end, text: unit.text };
        });
        return { route, citations };
    }
    close() { this.db.close(); }
}
