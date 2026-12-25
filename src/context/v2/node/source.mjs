import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { canonical, key, sha, pythonJSON, sourceLines, strictText, safePath, casefold, fail, compare } from './common.mjs';
export function git(root, args, input) {
    const gitDir = path.join(root, '.git'), objects = path.join(gitDir, 'objects');
    if (fs.realpathSync.native(gitDir) !== gitDir || fs.realpathSync.native(objects) !== objects
        || fs.existsSync(path.join(gitDir, 'commondir')) || fs.existsSync(path.join(objects, 'info', 'alternates'))) {
        throw fail('V2 requires local Git objects without aliases or alternates.', 'INTEGRITY');
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE)$/i.test(name)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '' });
    return execFileSync('git', ['--no-replace-objects', `--git-dir=${path.join(root, '.git')}`, ...args], { env, input, timeout: 120000, maxBuffer: 130 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}
export function tree(root, revision) {
    return strictText(git(root, ['ls-tree', '-rlz', '--full-tree', revision])).split('\0').filter(Boolean).map(row => {
        const tab = row.indexOf('\t');
        const [mode, kind, oid, size] = row.slice(0, tab).trim().split(/\s+/);
        return { mode, kind, oid, size: size === '-' ? 0 : Number(size), file: row.slice(tab + 1) };
    });
}
export function verifyBlob(oid, bytes) {
    const actual = createHash(oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (actual !== oid)
        throw fail('Committed blob content differs from its Git object ID.', 'INTEGRITY');
}
export function blobs(root, entries, previous = {}) {
    const ids = [...new Set(entries.map(e => e.oid))].sort(compare), output = {}, missing = [];
    let reused = 0;
    for (const oid of ids) {
        if (Object.hasOwn(previous, oid)) {
            const bytes = Buffer.from(previous[oid], 'base64');
            verifyBlob(oid, bytes);
            output[oid] = bytes;
            reused++;
        }
        else
            missing.push(oid);
    }
    if (missing.length) {
        const raw = git(root, ['cat-file', '--batch'], missing.join('\n') + '\n');
        let pos = 0;
        for (const oid of missing) {
            const end = raw.indexOf(10, pos), [actual, kind, sizeText] = raw.subarray(pos, end).toString('ascii').split(' ');
            const size = Number(sizeText), start = end + 1;
            if (end < 0 || actual !== oid || kind !== 'blob' || !Number.isSafeInteger(size) || size < 0 || raw[start + size] !== 10)
                throw fail('Invalid Git batch response.', 'INTEGRITY');
            const bytes = raw.subarray(start, start + size);
            verifyBlob(oid, bytes);
            output[oid] = bytes;
            pos = start + size + 1;
        }
        if (pos !== raw.length)
            throw fail('Unexpected trailing Git batch output.', 'INTEGRITY');
    }
    return { output, reused, fetched: missing.length };
}
export const SCRIPT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']);
const LANGUAGES = new Set([...SCRIPT, '.py', '.go', '.rs', '.rb', '.java', '.kt', '.cs', '.c', '.cpp', '.h', '.php', '.swift', '.sql', '.sh', '.html', '.css', '.vue', '.svelte']);
const MANIFESTS = new Set(['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'Gemfile', 'pom.xml', 'Dockerfile', 'Procfile', 'tsconfig.json', 'pnpm-workspace.yaml', 'deployment.yaml', 'compose.yaml', 'docker-compose.yml']);
const EXCLUDED = new Set(['dist', 'build', 'coverage', 'node_modules', 'vendor', '.venv', '__pycache__', '.git', 'generated']);
const DECLARATION = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|enum|type|const|let|var)\s+([A-Za-z_$][\p{L}\p{N}_$]*)/u;
export function admitCode(entry, policy) {
    const { mode, file } = entry, parts = file.split('/'), name = parts.at(-1), ext = path.posix.extname(file);
    if (!safePath(file))
        return 'unsafe_git_path';
    if (!['100644', '100755'].includes(mode))
        return policy ? ({ 160000: 'submodule_not_fetched', 120000: 'symlink_excluded' }[mode] ?? 'non_regular_git_entry') : 'non_regular_git_entry';
    if (parts.some(p => p.startsWith('.env') || ['node_modules', 'vendor', '.git'].includes(p)))
        return 'private_or_dependency_path';
    if (policy) {
        if (parts.some(p => EXCLUDED.has(casefold(p))) || /(?:\.min\.js|\.map|\.generated\.ts)$/.test(name))
            return 'generated_or_dependency_path';
        return MANIFESTS.has(name) || ['readme', 'readme.md', 'readme.rst', 'readme.txt'].includes(casefold(name)) || LANGUAGES.has(casefold(ext)) ? null : 'unsupported_or_non_source';
    }
    if (['apps/bahulam/src/lib/generated/connector-catalog.json', 'packages/chat-render-mobile/src/workplane-chart-bundle.ts'].includes(file) || file.startsWith('apps/bahulam/src/content/'))
        return 'generated_or_content';
    return new Set([...SCRIPT, '.css', '.html', '.mdx', '.sh', '.patch', '.webmanifest']).has(ext)
        || ['Dockerfile', 'package.json', 'tsconfig.json', 'eas.json', 'vercel.json'].includes(name)
        || ['tsconfig.base.json', 'app.json', 'turbo.json', 'pnpm-workspace.yaml'].includes(file)
        || (file.startsWith('.github/workflows/') && ['.yaml', '.yml'].includes(ext)) ? null : 'unsupported_or_non_source';
}
/** Port of original V2 Snapshot; reads Git blobs without checking out files. */
export class Snapshot {
    constructor(repo, revision, entries, contents, policy = 'generic-v1') {
        this.repo_id = repo;
        this.commit = revision;
        this.policy = policy;
        this.lines = {};
        this.files = {};
        this.chunks = {};
        this.excluded = {};
        this.blobs = {};
        for (const entry of entries) {
            const { file, oid } = entry;
            let reason = admitCode(entry, policy);
            if (policy && !reason && entry.size > 2000000)
                reason = 'file_size_limit';
            if (reason) {
                this.excluded[file] = reason;
                continue;
            }
            const bytes = contents[oid];
            let lines;
            try {
                if (!bytes?.length || bytes.includes(0) || bytes.length > 2000000)
                    throw new Error();
                lines = sourceLines(strictText(bytes));
            }
            catch {
                this.excluded[file] = 'binary_empty_oversize_or_non_utf8';
                continue;
            }
            if (policy && bytes.subarray(0, 43).toString().startsWith('version https://git-lfs.github.com/spec/v1\n')) {
                this.excluded[file] = 'git_lfs_pointer';
                continue;
            }
            this.blobs[oid] = bytes.toString('base64');
            this.lines[file] = lines;
            const ids = [], declared = SCRIPT.has(path.posix.extname(file));
            for (let offset = 0; offset < lines.length; offset += 48) {
                const window = lines.slice(offset, offset + 60), start = offset + 1, end = offset + window.length;
                const names = new Set(declared ? window.map(line => DECLARATION.exec(line)?.[1]).filter(Boolean) : []);
                const id = sha(pythonJSON([1, repo, revision, file, start, end], { spaced: true }));
                this.chunks[id] = { id, repo, commit: revision, file, symbol: names.size === 1 ? [...names][0] : null,
                    start_line: start, end_line: end, source_text: window.join('') };
                ids.push(id);
                if (end === lines.length)
                    break;
            }
            this.files[file] = { oid, sha256: sha(bytes), lines: lines.length, chunks: ids };
        }
        if (!Object.keys(this.chunks).length)
            throw fail('Commit has no eligible V2 source.', 'UNAVAILABLE');
        this.refreshManifest();
    }
    refreshManifest() {
        this.manifest = { repo: this.repo_id, commit: this.commit, files: this.files, excluded: this.excluded, window: 60, stride: 48,
            ...(this.policy ? { source_policy: this.policy } : {}) };
        this.fingerprint = key(this.manifest);
    }
    project(projection) {
        if (!projection)
            return;
        const selected = new Set(projection.paths);
        if (selected.size !== projection.paths.length || [...selected].some(file => !Object.hasOwn(this.files, file)))
            throw fail('Invalid frozen projection.', 'INTEGRITY');
        for (const file of Object.keys(this.files))
            if (!selected.has(file)) {
                this.excluded[file] = 'cli_native_admission';
                delete this.files[file];
                delete this.lines[file];
            }
        for (const [id, c] of Object.entries(this.chunks))
            if (!selected.has(c.file))
                delete this.chunks[id];
        this.refreshManifest();
        if (this.fingerprint !== projection.fingerprint)
            throw fail('Frozen projection fingerprint mismatch.', 'INTEGRITY');
    }
    cite(file, start, end) {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > (this.lines[file]?.length ?? 0))
            throw fail('Evidence span is outside the pinned snapshot.', 'INTEGRITY');
        const text = this.lines[file].slice(start - 1, end).join(''), checksum = sha(text), oid = this.files[file].oid;
        return { repo: this.repo_id, commit: this.commit, path: file, blob_oid: oid, start_line: start, end_line: end,
            sha256: checksum, id: key(this.repo_id, this.commit, file, oid, start, end, checksum), text,
            display: `${this.repo_id}@${this.commit}:${file}#L${start}-L${end}` };
    }
    validate(cite) { return canonical(this.cite(cite.path, cite.start_line, cite.end_line)) === canonical(cite); }
    compilerInput() { return Object.values(this.chunks).map(c => ({ ...c, lines: this.lines[c.file].slice(c.start_line - 1, c.end_line) })); }
}
export function acquireCode(root, revision, repository, previous, projection) {
    const policy = repository === 'BahulamAI/bahulam-web' && revision === 'c222606c28ff83b2c6bb83d440fa6e422b1d2d70' ? null : 'generic-v1';
    const entries = tree(root, revision), admitted = entries.filter(e => !admitCode(e, policy) && (!policy || e.size <= 2000000));
    if (policy && (admitted.length > 4000 || admitted.reduce((sum, e) => sum + e.size, 0) > 64000000))
        throw fail('V2 source exceeds 4,000 admitted files or 64 MB.', 'BUDGET');
    const cache = blobs(root, admitted, previous);
    const snapshot = new Snapshot(repository, revision, entries, cache.output, policy);
    snapshot.project(projection);
    return { snapshot, reusedBlobs: cache.reused, newBlobs: cache.fetched };
}
