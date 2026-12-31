// Real shared Code REPL + Rust PTY; deterministic A2A delegate, no model calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
    console.log('SKIP: workbench PTY requires Unix');
    process.exit(0);
}

const root = fileURLToPath(new URL('../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-workbench-tui-'));
const driver = path.join(temp, 'driver.mjs');
// The shared REPL reads user MCP settings; this fixture must stay offline.
fs.mkdirSync(path.join(temp, '.claude'));
fs.writeFileSync(path.join(temp, '.claude', 'settings.local.json'), JSON.stringify({ mcpServers: null }));

fs.writeFileSync(driver, `
import { startTerminalRepl } from ${JSON.stringify(new URL('../src/terminal/repl.mjs', import.meta.url).href)};

const registry = [
    {
        id: 'orchestrator',
        kind: 'orchestrator',
        workbench_mode: 'local',
        agent_card_url: 'http://127.0.0.1:8777/.well-known/agent-card.json',
    },
    {
        id: 'repo-api',
        kind: 'repository',
        project_hash: 'hash-api',
        project_root: '/tmp/workspace/api',
        access: 'read-write',
        agent_card_url: 'http://127.0.0.1:29025/.well-known/agent-card.json',
    },
    {
        id: 'repo-db',
        kind: 'repository',
        project_hash: 'hash-db',
        project_root: '/tmp/workspace/db',
        access: 'read-only',
        agent_card_url: 'http://127.0.0.1:54321/.well-known/agent-card.json',
        compiled_worker: {
            definition_id: 'project.db-reviewer',
            definition_version: 1,
            definition_hash: 'deadbeef12345678',
        },
    },
];

let activeHooks;
let releaseSteering;
await startTerminalRepl({ workbench: {
    sendIntervention: async request => {
        if (request.taskId !== 'fixture-live-task' || request.workerId !== 'repo-api') throw new Error('Wrong steering target');
        activeHooks.onToolEvent({ marker: 'user_intervention_delivered', detail: JSON.stringify({ intervention_id: request.interventionId }) });
        releaseSteering();
        return { status: 'accepted' };
    },
    delegate: async (text, onStatus, _signal, hooks) => {
        if (text === 'live steering task') {
            activeHooks = hooks;
            hooks.onAccepted({ taskId: 'fixture-live-task' });
            onStatus('Waiting for live steering');
            await new Promise(resolve => { releaseSteering = resolve; });
            return { ok: true, answer: 'Live steering received during the original task.' };
        }
        if (text === 'cancel this task') {
            hooks.onAccepted({ taskId: 'fixture-cancel-task' });
            onStatus('Waiting for cancellation');
            await new Promise(resolve => _signal.addEventListener('abort', resolve, { once: true }));
            return { ok: false, answer: 'Task tree cancellation received.' };
        }
        onStatus('api: delegating via orchestrator…');
        hooks?.onToolEvent?.({
            marker: 'tool_call',
            detail: JSON.stringify({ call_id: 'call-1', tool: 'read_file', args: { path: 'README.md' } }),
            workerId: 'repo-api',
        });
        await new Promise(resolve => setTimeout(resolve, 80));
        hooks?.onToolEvent?.({
            marker: 'tool_done',
            detail: JSON.stringify({ call_id: 'call-1', tool: 'read_file', success: true, duration_ms: 80 }),
            workerId: 'repo-api',
        });
        hooks?.onUsage?.({ input_tokens: 320, output_tokens: 90, cost_usd: 0.0009, model: 'claude-sonnet' });
        return { ok: true, answer: 'Verified heading from api repo: ' + text };
    },
    repos: [{ root: '/tmp/workspace/api', name: 'api', hash: 'hash-api' }],
    workersByHash: new Map([['hash-api', registry[1]]]),
    workersByName: new Map([['api', registry[1]], ['project.db-reviewer', registry[2]]]),
    registry,
    mode: 'local',
    orchestrator: registry[0],
    cwd: process.cwd(),
    observeJournal: false,
    readRegistry: () => registry,
    readLogs: () => [
        { time: '2026-12-30T15:00:00Z', agentId: 'orchestrator', kind: 'handoff.sent', targetWorkerId: 'repo-api' },
    ],
    probeCard: async url => ({ ok: true, status: 'online', url, skills: ['review'], capabilities: ['streaming'] }),
} });
throw new Error('Shared REPL returned before Workbench closed');
`);

const python = String.raw`
import os, sys, pty, fcntl, termios, struct, subprocess, select, time, signal, glob, json
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
from tui_test_screen import Screen

screen = Screen(34, 120)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 34, 120, 0, 0))
child = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)

def pump(seconds=0.15):
    end = time.monotonic() + seconds
    while time.monotonic() < end and child.poll() is None:
        if select.select([master], [], [], 0.01)[0]:
            data = os.read(master, 65536)
            screen.feed(data)
            if b'\x1b[6n' in data:
                os.write(master, b'\x1b[1;1R')

def wait(predicate, timeout=6.0):
    end = time.monotonic() + timeout
    while not predicate() and time.monotonic() < end:
        pump(0.05)
    assert predicate(), screen.text()

def send(keys):
    os.write(master, keys)
    pump(0.25)

try:
    wait(lambda: 'BAHULAM WORKBENCH' in screen.text() and 'A2A Agents' in screen.text() and 'Orchestrator' in screen.text() and 'Ask Workbench' in screen.text() and 'Workbench · A2A Topology' in screen.text(), timeout=20.0)
    initial = screen.text()
    assert 'Workbench · A2A Topology' in initial, initial
    assert 'project.db-reviewer@v1' in initial, initial
    assert 'api' in initial, initial
    assert 'Ask Workbench' in initial, initial
    assert '· Platform' not in initial, initial

    # Run /agents slash command and verify CLI-style command result card.
    send(b'/agents\r')
    wait(lambda: 'Command /agents' in screen.text() and 'deadbeef1234' in screen.text())

    # Shared CLI slash commands are routed through the same REPL.
    send(b'/model status\r')
    wait(lambda: 'Command /model status' in screen.text() or 'Session overrides' in screen.text())

    # Send a real prompt and verify answer, usage meter, and agent inspection.
    send(b'@api check README\r')
    wait(lambda: 'Verified heading from api repo: @api check README' in screen.text())
    wait(lambda: 'claude-sonnet' in screen.text() and '320 in' in screen.text())

    # Resume the real saved transcript through the shared slash-command handler.
    saved_id = None
    for filename in glob.glob(os.path.join(os.environ['BAHULAM_HOME'], 'projects', '**', '*.jsonl'), recursive=True):
        with open(filename) as file:
            for line in file:
                row = json.loads(line)
                if row.get('type') == 'assistant' and row.get('message', {}).get('content') == 'Verified heading from api repo: @api check README':
                    saved_id = row['sessionId']
    assert saved_id, 'No persisted Workbench reply to resume'
    send(b'/new\r')
    wait(lambda: 'mode:newsession' in screen.text().replace(' ', ''))
    send(('/resume ' + saved_id + '\r').encode())
    wait(lambda: 'Verified heading from api repo: @api check README' in screen.text())
    assert 'BAHULAM WORKBENCH' in screen.text(), screen.text()
    assert 'A2A Agents' in screen.text(), screen.text()

    # Input while a turn is running must bypass the ordinary FIFO.
    send(b'live steering task\r')
    wait(lambda: 'Waiting for live steering' in screen.text())
    send(b'@api include security evidence\r')
    wait(lambda: 'Live steering received during the original task.' in screen.text())

    send(b'cancel this task\r')
    wait(lambda: 'Waiting for cancellation' in screen.text())
    send(b'\x1b')
    wait(lambda: 'Task tree cancellation received.' in screen.text())

    # Quit cleanly via /quit.
    send(b'/quit\r')
    wait(lambda: child.poll() is not None)
    print(initial)
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
        child.wait(timeout=3)
    os.close(master)
    os.close(slave)
`;

try {
    const result = spawnSync('python3', ['-c', python, path.join(root, 'scripts'), process.execPath, driver], {
        cwd: temp,
        encoding: 'utf8', timeout: 45000,
        env: { ...process.env, TERM: 'xterm-256color', BAHULAM_THEME: 'dark', BAHULAM_TUI_MOUSE: '1',
            BAHULAM_HOME: path.join(temp, 'home'), BAHULAM_TUI: 'rust', BAHULAM_TUI_MODE: 'fullscreen',
            BAHULAM_TUI_BINARY: path.join(root, 'rust/target/debug/bahulam-tui'),
            BAHULAM_ENV: 'local', B0_TOKEN: '', KEPLER_TOKEN: '',
            BAHULAM_AUTO_ATTACH: '0', BAHULAM_NO_PREFLIGHT: '1', BAHULAM_SKIP_AUTO_REGISTER: 'true',
            BAHULAM_MODEL_CATALOG_OFFLINE: '1', BAHULAM_SKIP_UPGRADE_CHECK: 'true', BAHULAM_DISABLE_TELEMETRY: '1',
        },
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const projects = path.join(temp, 'home', 'projects');
    const records = fs.readdirSync(projects, { recursive: true })
        .filter(name => name.endsWith('.jsonl'))
        .flatMap(name => fs.readFileSync(path.join(projects, name), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse));
    assert.ok(records.some(row => row.type === 'user' && row.message?.content === '@api check README'));
    const reply = records.find(row => row.type === 'assistant' && row.message?.content === 'Verified heading from api repo: @api check README');
    assert.ok(reply, 'Shared Workbench replies must be persisted for /resume');
    assert.equal(reply.message.usage.input_tokens, 320);
    assert.equal(reply.message.usage.output_tokens, 90);
    assert.equal(records.filter(row => row.type === 'user' && row.message?.content === '@api include security evidence').length, 1);
    assert.ok(records.some(row => row.event?.type === 'user_intervention' && row.event.data?.status === 'delivered'));
    console.log('Shared Workbench REPL + Rust TUI PTY, live steering, Esc, and transcript test passed.');
} finally {
    fs.rmSync(temp, { recursive: true, force: true });
}
