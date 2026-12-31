import fs from 'node:fs';
import path from 'node:path';
import { bahulamHome } from '../core/paths.mjs';

const JOURNAL_FILE_PATTERN = /^\d{13}-[0-9a-f-]{36}\.jsonl$/;

export function defaultJournalDir() {
    return path.join(bahulamHome(), 'factory', 'observability');
}

export function extractRoutePort(cardUrl) {
    if (!cardUrl) return '';
    try {
        const url = new URL(cardUrl);
        return url.port || '';
    } catch {
        return '';
    }
}

function loopbackCardUrl(cardUrl) {
    if (!cardUrl) return null;
    try {
        const url = new URL(cardUrl);
        if (
            url.protocol !== 'http:'
            || url.hostname !== '127.0.0.1'
            || url.username
            || url.password
            || url.pathname !== '/.well-known/agent-card.json'
            || url.search
            || url.hash
        ) {
            return null;
        }
        return url;
    } catch {
        return null;
    }
}

/**
 * Probe a local loopback A2A Agent Card for live health, skills, and compiled spec hash.
 */
export async function probeWorkbenchAgentCard(cardUrl, { fetchImpl = fetch, timeoutMs = 1200 } = {}) {
    const port = extractRoutePort(cardUrl);
    const url = loopbackCardUrl(cardUrl);
    if (!url) {
        return { ok: false, status: 'unverified', url: cardUrl || '', port, skills: [], capabilities: [], compiledHash: null };
    }
    try {
        const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) {
            return { ok: false, status: 'offline', url: url.href, port, skills: [], capabilities: [], compiledHash: null };
        }
        const card = await response.json();
        const skills = Array.isArray(card.skills)
            ? card.skills.map(skill => (typeof skill === 'string' ? skill : skill?.name || skill?.id)).filter(Boolean)
            : [];
        const capabilities = card.capabilities && typeof card.capabilities === 'object'
            ? Object.entries(card.capabilities).filter(([, value]) => value === true).map(([key]) => key)
            : [];
        const extensions = Array.isArray(card.capabilities?.extensions) ? card.capabilities.extensions : [];
        const compiledExt = extensions.find(ext => typeof ext === 'string' && ext.startsWith('bahulam:agent-spec-sha256:'));
        const compiledHash = compiledExt ? compiledExt.slice('bahulam:agent-spec-sha256:'.length) : null;
        const ok = Boolean(card.name && Array.isArray(card.supportedInterfaces));
        return {
            ok,
            status: ok ? 'online' : 'unverified',
            name: typeof card.name === 'string' ? card.name : null,
            url: url.href,
            port,
            skills,
            capabilities,
            compiledHash,
        };
    } catch {
        return { ok: false, status: 'offline', url: url.href, port, skills: [], capabilities: [], compiledHash: null };
    }
}

/**
 * Normalize a Workbench registry row (+ optional repo & probed Agent Card) into
 * consistent display fields for the Rust TUI Agents sidebar and topology panel.
 */
export function describeWorkbenchAgent(row, { repo = null, card = null, mode = 'local' } = {}) {
    const isOrchestrator = row.id === 'orchestrator';
    const effectiveMode = row.workbench_mode || mode || 'local';
    const route = row.routes?.[effectiveMode] || row.agent_card_url || row.routes?.local || row.routes?.managed || '';
    const port = extractRoutePort(route);
    const compiled = row.compiled_worker && typeof row.compiled_worker === 'object' ? row.compiled_worker : null;
    const accessShort = row.access === 'read-only' ? 'ro' : (row.access === 'read-write' ? 'rw' : (row.access || ''));

    let label;
    if (isOrchestrator) {
        label = 'Orchestrator';
    } else if (compiled?.definition_id) {
        label = compiled.definition_version != null
            ? `${compiled.definition_id}@v${compiled.definition_version}`
            : compiled.definition_id;
    } else {
        label = repo?.name
            || (row.project_root ? path.basename(row.project_root) : null)
            || row.agent_slug
            || row.id;
    }

    const roleTag = isOrchestrator ? (effectiveMode === 'managed' ? 'managed' : 'local') : (compiled ? 'compiled' : 'worker');
    const summaryParts = [roleTag];
    if (!isOrchestrator && accessShort) summaryParts.push(accessShort);
    if (port) summaryParts.push(`:${port}`);
    if (isOrchestrator) {
        summaryParts.push('A2A router');
    } else if (card?.skills?.length) {
        summaryParts.push(`${card.skills.length} ${card.skills.length === 1 ? 'skill' : 'skills'}`);
    } else if (repo?.root || row.project_root) {
        summaryParts.push(path.basename(repo?.root || row.project_root));
    }

    return {
        id: row.id,
        parentId: isOrchestrator ? 'main' : 'orchestrator',
        isOrchestrator,
        isCompiled: Boolean(compiled),
        compiled,
        mode: effectiveMode,
        access: row.access || (isOrchestrator ? 'orchestrator' : 'read-write'),
        accessShort,
        route,
        port,
        root: repo?.root || row.project_root || '',
        label,
        summary: summaryParts.join(' · '),
        skills: card?.skills || [],
        health: card?.status || 'online',
    };
}

/**
 * Incrementally tail `~/.bahulam/factory/observability/*.jsonl` for new cross-process
 * A2A events (`handoff.*`, `tool.*`, `subagent.*`, `task.*`, `agent.online`).
 * Existing file contents prior to startup are skipped so live runs stay clean.
 */
export function createWorkbenchJournalTailer({
    journalDir = defaultJournalDir(),
    onEvent,
    pollMs = 250,
    seedExisting = true,
} = {}) {
    const offsets = new Map();
    const remainders = new Map();
    let stopped = false;

    const listJournalFiles = () => {
        try {
            return fs.readdirSync(journalDir, { withFileTypes: true })
                .filter(entry => entry.isFile() && JOURNAL_FILE_PATTERN.test(entry.name))
                .map(entry => path.join(journalDir, entry.name));
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            return [];
        }
    };

    if (seedExisting) {
        for (const file of listJournalFiles()) {
            try {
                offsets.set(file, fs.statSync(file).size);
            } catch { /* ignore disappearing file */ }
        }
    }

    const poll = () => {
        if (stopped) return;
        const files = listJournalFiles();
        for (const file of files) {
            let size;
            try {
                size = fs.statSync(file).size;
            } catch {
                continue;
            }
            const prevOffset = offsets.get(file) ?? 0;
            if (size <= prevOffset) {
                if (size < prevOffset) {
                    offsets.set(file, size);
                    remainders.delete(file);
                }
                continue;
            }
            let fd;
            try {
                fd = fs.openSync(file, 'r');
                const length = Math.min(size - prevOffset, 256 * 1024);
                const buffer = Buffer.alloc(length);
                const bytesRead = fs.readSync(fd, buffer, 0, length, prevOffset);
                offsets.set(file, prevOffset + bytesRead);
                const chunk = (remainders.get(file) || '') + buffer.toString('utf8', 0, bytesRead);
                const lines = chunk.split('\n');
                remainders.set(file, lines.pop() ?? '');
                for (const line of lines) {
                    const trimmed = line.trim();
                    if (!trimmed) continue;
                    try {
                        onEvent?.(JSON.parse(trimmed));
                    } catch { /* skip malformed line */ }
                }
            } catch {
                // File may be rotating or removed.
            } finally {
                if (fd !== undefined) {
                    try { fs.closeSync(fd); } catch { /* ignore */ }
                }
            }
        }
    };

    const timer = setInterval(poll, pollMs);
    timer.unref?.();

    return {
        poll,
        stop() {
            stopped = true;
            clearInterval(timer);
        },
    };
}
