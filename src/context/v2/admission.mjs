import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { bahulamHome, projectHash } from '../../core/paths.mjs';
import { knowledgeIndexPath } from '../../core/index-storage.mjs';

export const CODE_INDEX_SCHEMA = 1;

function denied(code, message) {
    return Object.assign(new Error(message), { code: `ERR_KNOWLEDGE_ENGINE_${code}` });
}

function canonicalRoot(root) {
    try {
        if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error();
        const canonical = realpathSync.native(root);
        if (root !== canonical || !lstatSync(canonical).isDirectory()) throw new Error();
        return canonical;
    } catch {
        throw denied('UNAUTHORIZED_SCOPE', 'V2 requires the admitted canonical project root.');
    }
}

function git(root, args, inputType = 'utf8') {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE)$/i.test(name)));
    Object.assign(env, {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_ALLOW_PROTOCOL: '',
    });
    try {
        return execFileSync('git', ['--no-replace-objects', `--git-dir=${path.join(root, '.git')}`, ...args], {
            env, encoding: inputType, timeout: 10000, maxBuffer: 8 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
    } catch {
        throw denied('SOURCE_UNAVAILABLE', 'V2 could not read the required local Git objects.');
    }
}

function directoryIdentity(directory) {
    const { dev, ino, birthtimeNs } = lstatSync(directory, { bigint: true });
    return `${dev}:${ino}:${birthtimeNs}`;
}

// Only the trusted run owner calls these with explicit authorization.
export function createCodeAdmission(options) {
    return createAdmission(options, ['code'], true);
}

export function createCodeRetrievalAdmission(options) {
    return createAdmission(options, ['code'], false);
}

export function createTextAdmission(options) {
    return createAdmission(options, ['text', 'project-context'], false);
}

function createAdmission({ projectRoot, revision, authorize }, modulePath, requireIndexAtCreation) {
    const root = canonicalRoot(projectRoot);
    const check = (operation) => {
        if (typeof authorize !== 'function' || authorize({ projectRoot: root, revision, operation }) !== true) {
            throw denied('UNAUTHORIZED_SCOPE', 'V2 project authorization is required for this operation.');
        }
    };
    if (requireIndexAtCreation) check('index');
    if (typeof revision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
        throw denied('REVISION_MISMATCH', 'V2 requires an exact resolved commit object ID.');
    }

    const gitDir = path.join(root, '.git');
    let rootIdentity;
    let gitIdentity;
    try {
        if (!lstatSync(gitDir).isDirectory() || realpathSync.native(gitDir) !== gitDir) throw new Error();
        rootIdentity = directoryIdentity(root);
        gitIdentity = directoryIdentity(gitDir);
    } catch {
        throw denied('SOURCE_UNAVAILABLE', 'V2 requires an ordinary local Git checkout.');
    }
    const verifyRevision = () => {
        if (git(root, ['cat-file', '-t', revision]).trim() !== 'commit') {
            throw denied('REVISION_MISMATCH', 'The admitted revision must identify a commit.');
        }
    };
    verifyRevision();
    const home = path.resolve(bahulamHome());
    const hash = projectHash(root);
    const indexRoot = knowledgeIndexPath(path.join(home, 'projects', hash), 'v2', ...modulePath);
    const identity = Object.freeze({ engine: 'v2', schema: CODE_INDEX_SCHEMA, projectHash: hash, revision });

    function verify(requestRoot, requestRevision, operation) {
        if (canonicalRoot(requestRoot) !== root) {
            throw denied('UNAUTHORIZED_SCOPE', 'The requested project is outside this V2 grant.');
        }
        if (requestRevision !== revision) {
            throw denied('REVISION_MISMATCH', 'The requested revision differs from the admitted revision.');
        }
        check(operation);
        try {
            if (directoryIdentity(root) !== rootIdentity || realpathSync.native(gitDir) !== gitDir
                || directoryIdentity(gitDir) !== gitIdentity) throw new Error();
        } catch {
            throw denied('UNAUTHORIZED_SCOPE', 'The admitted local repository has changed identity.');
        }
        verifyRevision();
        return identity;
    }

    return Object.freeze({
        identity,
        verifyIndex(project, commit) { return verify(project, commit, 'index'); },
        verifyRetrieval(project, commit) { return verify(project, commit, 'retrieve'); },
        indexLocation(project, commit, operation) {
            if (operation !== 'index' && operation !== 'retrieve') {
                throw denied('UNAUTHORIZED_SCOPE', 'A V2 storage operation must be explicitly authorized.');
            }
            verify(project, commit, operation);
            for (let directory = indexRoot; ; directory = path.dirname(directory)) {
                try {
                    if (!lstatSync(directory).isDirectory() || realpathSync.native(directory) !== directory) {
                        throw denied('UNAUTHORIZED_SCOPE', 'V2 storage must not traverse a filesystem alias.');
                    }
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                }
                if (directory === home) break;
            }
            return indexRoot;
        },
        readCommittedSource(project, commit, locator) {
            verify(project, commit, 'index');
            if (typeof locator !== 'string' || /[\\:\x00-\x1f]/.test(locator)
                || locator.split('/').some(part => !part || part === '.' || part === '..')) {
                throw denied('INVALID_SOURCE', 'V2 requires a relative Git source path.');
            }
            const entry = git(root, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', revision, '--', locator]);
            const match = /^100(?:644|755) blob ([0-9a-f]+)\t([^\0]+)\0$/.exec(entry);
            if (!match || match[2] !== locator) {
                throw denied('SOURCE_UNAVAILABLE', 'The requested regular file is absent from the admitted commit.');
            }
            return git(root, ['cat-file', 'blob', match[1]], 'buffer');
        },
    });
}
