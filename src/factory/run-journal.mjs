import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bahulamHome } from '../core/paths.mjs';

const journalDir = () => path.join(bahulamHome(), 'factory', 'observability');
const filePattern = /^\d{13}-[0-9a-f-]{36}\.jsonl$/;

export function createRunJournal(agentId, mode) {
    const processInstanceId = randomUUID();
    const file = path.join(journalDir(), `${Date.now()}-${processInstanceId}.jsonl`);
    let initialized = false;
    let warned = false;
    return (kind, fields = {}) => {
        try {
            if (!initialized) {
                fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
                initialized = true;
            }
            const event = { time: new Date().toISOString(), agentId, processInstanceId, mode, kind, ...fields };
            fs.appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 });
        } catch {
            if (!warned) process.stderr.write('Workbench observability could not write the local event journal.\n');
            warned = true;
        }
    };
}

export function readRecentRunEvents() {
    const dir = journalDir();
    let files;
    try { files = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const recent = files.filter(item => item.isFile() && filePattern.test(item.name)).map(item => {
        const file = path.join(dir, item.name);
        try { return { file, modified: fs.statSync(file).mtimeMs }; }
        catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    }).filter(Boolean).sort((a,b) => b.modified - a.modified).slice(0, 24);
    const events = [];
    for (const { file } of recent) {
        let fd;
        try { fd = fs.openSync(file, 'r'); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        try {
            const size = fs.fstatSync(fd).size;
            const buffer = Buffer.alloc(Math.min(size, 192 * 1024));
            const offset = size - buffer.length;
            const bytes = fs.readSync(fd, buffer, 0, buffer.length, offset);
            const lines = buffer.toString('utf8', 0, bytes).split('\n');
            if (offset) lines.shift();
            for (const line of lines) {
                if (!line) continue;
                try { events.push({ ...JSON.parse(line), journalFile: path.basename(file) }); }
                catch { /* A writer can be appending the last row. */ }
            }
        } finally { fs.closeSync(fd); }
    }
    return events.sort((a,b) => a.time.localeCompare(b.time)).slice(-1500);
}
