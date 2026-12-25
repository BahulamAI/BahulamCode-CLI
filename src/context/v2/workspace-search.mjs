import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { projectDir } from '../../core/paths.mjs';
import { createCodeAdmission } from './admission.mjs';
import { openV2Code } from './code.mjs';
import { openV2Text } from './text.mjs';
import { admitCode } from './node/source.mjs';
import { canonical, sha, safePath } from './node/common.mjs';
import { PinnedWordPiece } from './node/tokenizer.mjs';

const TEXT = new Set(['.md', '.markdown', '.txt', '.text']);
const EXCLUDED = new Set(['.git', '.bahulam', '.kepler', '.agents', '.codex', '.claude', '.aws', '.ssh',
    'node_modules', 'vendor', 'dist', 'build', 'target', 'coverage', '.next', '.venv', 'venv', '__pycache__', 'secrets', 'mcp-credentials']);
const INSTRUCTIONS = /^(?:agents(?:\.override)?|claude(?:\.local)?|gemini|skill|copilot-instructions)\.md$/i;
const MAX_BYTES = 48 * 1024 * 1024;
export const WORKSPACE_SEARCH_BUDGET = 3000;
let tokenizer;
const queue = new Map();

function git(args, input) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE)$/i.test(k)));
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
        GIT_AUTHOR_NAME: 'Workspace snapshot', GIT_AUTHOR_EMAIL: 'snapshot@localhost.invalid',
        GIT_COMMITTER_NAME: 'Workspace snapshot', GIT_COMMITTER_EMAIL: 'snapshot@localhost.invalid' });
    return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], { env, input, encoding: 'utf8', timeout: 120000,
        maxBuffer: 80 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

function privateDirectory(directory) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.realpathSync.native(directory) !== directory || !fs.lstatSync(directory).isDirectory())
        throw new Error('V2 workspace storage must not traverse filesystem aliases.');
}

function eligible(file) {
    const parts = file.split('/'), name = parts.at(-1);
    if (!safePath(file) || parts.some(p => EXCLUDED.has(p.toLowerCase()) || /^\.env(?:\.|$)/i.test(p))
        || INSTRUCTIONS.test(name) || /\.(?:pem|key|p12|pfx)$|(?:^|[._-])(?:creds|credentials|secrets?)(?:[._-]|$)|\.instructions\.(?:md|ya?ml)$/i.test(name)) return false;
    return TEXT.has(path.posix.extname(file).toLowerCase())
        || !admitCode({ file, mode: '100644' }, 'generic-v1');
}

function collect(root, snapshotRoot, filter) {
    let names;
    try { names = git(['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.']); }
    catch (error) {
        // Standalone documentation roots use Git's ignore parser without becoming repositories.
        if (error.status !== 128) throw error;
        names = git([`--git-dir=${snapshotRoot}/.git`, `--work-tree=${root}`, 'ls-files', '--others', '--exclude-standard', '-z']);
    }
    const files = [], excluded = { size: 0, binary: 0, symlink: 0 }, seen = new Set();
    let bytes = 0;
    for (const file of names.split('\0').filter(Boolean).sort()) {
        if (seen.has(file) || !eligible(file)) continue;
        seen.add(file);
        if (filter.path && file !== filter.path && !file.startsWith(filter.path + '/')) continue;
        if (filter.include && !path.matchesGlob(file, filter.include)
            && !(filter.include.includes('/') === false && path.matchesGlob(path.posix.basename(file), filter.include))) continue;
        const absolute = path.join(root, file);
        let info;
        try { info = fs.lstatSync(absolute); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!info.isFile() || fs.realpathSync.native(absolute) !== absolute) { excluded.symlink++; continue; }
        if (info.size > 2_000_000) { excluded.size++; continue; }
        if (files.length >= 4000 || bytes + info.size > MAX_BYTES)
            throw new Error('V2 workspace exceeds 4,000 files or 48 MiB. Narrow the search path.');
        const fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        let content;
        try {
            const before = fs.fstatSync(fd);
            if (before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size)
                throw new Error('Workspace changed while capturing search evidence. Retry the search.');
            content = fs.readFileSync(fd);
            const after = fs.fstatSync(fd);
            if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || content.length !== before.size)
                throw new Error('Workspace changed while capturing search evidence. Retry the search.');
        } finally { fs.closeSync(fd); }
        if (content.includes(0)) { excluded.binary++; continue; }
        try { new TextDecoder('utf-8', { fatal: true }).decode(content); }
        catch { excluded.binary++; continue; }
        files.push({ file, content, hash: sha(content), text: TEXT.has(path.posix.extname(file).toLowerCase()) });
        bytes += content.length;
    }
    return { files, excluded, fingerprint: sha(canonical(files.map(f => [f.file, f.hash]))) };
}

function snapshot(snapshotRoot, current) {
    const ref = 'refs/heads/workspace-' + current.fingerprint;
    try { return git([`--git-dir=${snapshotRoot}/.git`, 'rev-parse', '--verify', ref]).trim(); }
    catch { /* first capture of this content */ }
    const stream = [];
    for (const [i, file] of current.files.entries()) {
        stream.push(Buffer.from(`blob\nmark :${i + 1}\ndata ${file.content.length}\n`), file.content, Buffer.from('\n'));
    }
    stream.push(Buffer.from(`commit ${ref}\ncommitter Workspace snapshot <snapshot@localhost.invalid> 0 +0000\ndata 18\nWorkspace snapshot\ndeleteall\n`));
    for (const [i, file] of current.files.entries()) {
        // Quoted Git paths, with UTF-8 bytes escaped as octal where necessary.
        const quoted = '"' + [...Buffer.from(file.file)].map(b => b >= 32 && b < 127 && b !== 34 && b !== 92
            ? String.fromCharCode(b) : '\\' + b.toString(8).padStart(3, '0')).join('') + '"';
        stream.push(Buffer.from(`M 100644 :${i + 1} ${quoted}\n`));
    }
    stream.push(Buffer.from('\ndone\n'));
    git([`--git-dir=${snapshotRoot}/.git`, 'fast-import', '--quiet', '--done'], Buffer.concat(stream));
    return git([`--git-dir=${snapshotRoot}/.git`, 'rev-parse', '--verify', ref]).trim();
}

async function locked(key, fn) {
    const prior = queue.get(key) ?? Promise.resolve();
    const job = prior.catch(() => {}).then(fn);
    queue.set(key, job);
    try { return await job; }
    finally { if (queue.get(key) === job) queue.delete(key); }
}

/** Capture working files; run the unchanged original V2 engines against private Git objects. */
export async function searchWorkspace(projectRoot, request = {}) {
    const root = fs.realpathSync.native(projectRoot);
    const { query, module = 'auto', symbol, kind, selector, include, tokenBudget = WORKSPACE_SEARCH_BUDGET } = request;
    if (!['auto', 'code', 'text'].includes(module) || !Number.isSafeInteger(tokenBudget) || tokenBudget < 256 || tokenBudget > 4096
        || (!selector && (typeof query !== 'string' || !query.trim() || query.length > 2000)))
        throw new Error('Supply a search query and a context budget between 256 and 4096 tokens.');
    if (selector && (module !== 'text' || !safePath(selector.path) || !Number.isSafeInteger(selector.line) || selector.line < 1))
        throw new Error('Exact Text lookup requires a project-relative path and positive line number.');
    const relative = request.path ? path.relative(root, path.resolve(root, request.path)).split(path.sep).join('/') : '';
    if (relative && !safePath(relative)) throw new Error('Search path must stay inside the registered project.');
    if (include !== undefined && (typeof include !== 'string' || include.length > 512)) throw new Error('Invalid search glob.');
    const filter = { path: relative, include: include ?? null }, scope = sha(canonical(filter)).slice(0, 16);
    const base = path.join(projectDir(root), 'workspace-v2', scope), snapshotRoot = path.join(base, 'source');
    return locked(base, async () => {
        privateDirectory(snapshotRoot);
        if (!fs.existsSync(path.join(snapshotRoot, '.git'))) git(['init', '--quiet', '--template=', snapshotRoot]);
        if (fs.realpathSync.native(path.join(snapshotRoot, '.git')) !== path.join(snapshotRoot, '.git'))
            throw new Error('Invalid workspace snapshot repository.');
        const current = collect(root, snapshotRoot, filter), revision = snapshot(snapshotRoot, current);
        const repository = 'workspace/' + path.basename(root), authorize = g => g.projectRoot === snapshotRoot && g.revision === revision;
        const codeCount = current.files.filter(f => !f.text && !admitCode({ file: f.file, mode: '100644' }, 'generic-v1')).length;
        const route = module === 'auto' ? (codeCount ? 'code' : 'text') : module;
        tokenizer ??= new PinnedWordPiece();
        const header = { engine: 'v2', source: 'working-files', snapshot: revision,
            note: 'Private snapshot of working files, including eligible untracked files; not a repository commit.',
            route, excluded: current.excluded };
        const reserve = tokenizer.count(canonical({ ...header, evidence: [], status: 'budget_limited', omitted: 9999 })) + 32;
        if (reserve >= tokenBudget) throw new Error('Context budget is too small for the workspace evidence envelope.');
        let engine, evidence = [], status = 'empty', omitted = 0;
        try {
            if (route === 'text' && current.files.some(f => f.text)) {
                const options = { projectRoot: snapshotRoot, revision, repository, authorize };
                try { engine = await openV2Text({ ...options, operation: 'retrieve' }); }
                catch (error) {
                    if (!['ERR_KNOWLEDGE_INDEX_UNAVAILABLE', 'ERR_KNOWLEDGE_INDEX_REVISION'].includes(error.code)) throw error;
                    await openV2Text({ ...options, operation: 'index' });
                    engine = await openV2Text({ ...options, operation: 'retrieve' });
                }
                const result = await engine.retrieve(snapshotRoot, revision, { ...(selector ? { selector } : { query }),
                    tokenBudget: tokenBudget - reserve, application: true });
                evidence = result.citations.map(c => ({ path: c.path, start: c.start, end: c.end, section: c.heading, text: c.text, sha256: c.sha256 }));
                status = result.status;
                omitted = result.omitted.length;
            } else if (route === 'code' && codeCount) {
                const admission = createCodeAdmission({ projectRoot: snapshotRoot, revision, authorize });
                engine = await openV2Code({ admission, projectRoot: snapshotRoot, revision, repository });
                const result = await engine.retrieve(snapshotRoot, revision, { query, strategy: symbol ? 'navigation' : 'focused',
                    ...(symbol ? { symbol, ...(kind ? { kind } : {}) } : {}), byteBudget: 12000, tokenBudget: tokenBudget - reserve, delivery: true });
                const records = JSON.parse(result.deliveryText.split('\n').at(-1));
                evidence = records.filter(c => c.text !== undefined).map(c => ({ path: c.path, start: c.start_line, end: c.end_line, text: c.text, sha256: c.sha256 }));
                status = result.deliverySummary.status;
                omitted = result.deliverySummary.omittedGroups;
            }
            // Remove overlapping lines across Code windows. Text spans are already disjoint.
            const seen = new Map();
            evidence = evidence.flatMap(c => {
                const lines = c.text.split('\n'), covered = seen.get(c.path) ?? new Set(), fragments = [];
                let start = null, text = [];
                const flush = () => { if (start !== null) fragments.push({ ...c, start, end: start + text.length - 1, text: text.join('\n'), sha256: sha(text.join('\n')) }); start = null; text = []; };
                for (let line = c.start; line <= c.end; line++) {
                    if (covered.has(line)) { flush(); continue; }
                    if (start === null) start = line;
                    text.push(lines[line - c.start] ?? ''); covered.add(line);
                }
                flush(); seen.set(c.path, covered); return fragments;
            });
            let output = canonical({ ...header, status, omitted, evidence });
            while (tokenizer.count(output) > tokenBudget && evidence.length) {
                evidence.pop(); omitted++; status = evidence.length ? 'partial' : 'budget_limited';
                output = canonical({ ...header, status, omitted, evidence });
            }
            if (tokenizer.count(output) > tokenBudget) throw new Error('Workspace evidence envelope exceeds budget.');
            if (collect(root, snapshotRoot, filter).fingerprint !== current.fingerprint)
                throw new Error('Working files changed during search. Retry to retrieve current evidence.');
            const manifest = path.join(base, 'source.json'), temporary = manifest + '.' + randomUUID();
            fs.writeFileSync(temporary, canonical({ root, snapshotRoot, revision, fingerprint: current.fingerprint }), { mode: 0o600 });
            fs.renameSync(temporary, manifest);
            return { output, evidence, snapshot: revision, route, status, omitted,
                evidenceTokens: tokenizer.count(output), tokenBudget, files: current.files.length };
        } finally { await engine?.close(); }
    });
}
