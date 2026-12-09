const element = id => document.getElementById(id);
const text = (id, value) => { element(id).textContent = value; };
const number = new Intl.NumberFormat();
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const taskStates = { 'task.submitted': 'Queued', 'task.started': 'Working', 'task.completed': 'Completed', 'task.failed': 'Failed', 'task.canceled': 'Canceled' };
const labels = { 'task.submitted': 'Task submitted', 'task.started': 'Execution started', 'task.authorized': 'Dispatch authorized',
    'task.completed': 'Task completed', 'task.failed': 'Task failed', 'task.canceled': 'Task canceled', 'handoff.sent': 'Handoff sent',
    'handoff.returned': 'Worker result received', 'handoff.failed': 'Handoff failed', 'tool.started': 'Tool started', 'tool.finished': 'Tool finished',
    'model.response': 'Model responded', 'sandbox.started': 'Sandbox execution started', 'sandbox.finished': 'Sandbox execution finished',
    'context.instructions': 'Agent instructions provided', 'context.document': 'Instruction or skill file activity' };
const failures = new Set(['Failed', 'Canceled']);
let state = { agents: [], events: [] };
let selectedRun = '';
let selectedEvent = '';
let signature = '';
const taskLookups = new Map();

function node(tag, value = '', cls = '') {
    const item = document.createElement(tag);
    item.textContent = value;
    if (cls) item.className = cls;
    return item;
}

function badge(label, tone = '') {
    const item = node('span', label, 'badge');
    item.dataset.tone = tone;
    return item;
}

function tally(models) {
    const values = models.filter(row => Number.isFinite(row.costUsd));
    return { count: values.length, sum: values.reduce((sum, row) => sum + row.costUsd, 0) };
}

function tokens(models, field) {
    const values = models.filter(row => Number.isFinite(row[field]));
    return values.length ? values.reduce((sum, row) => sum + row[field], 0) : null;
}

const tokenText = value => value == null ? '—' : number.format(value);

function displayName(id) {
    const agent = state.agents.find(item => item.id === id);
    return agent?.repo ? `Worker · ${agent.repo}` : id === 'orchestrator' ? 'Orchestrator' : id || 'Unknown agent';
}

function groups() {
    const parents = new Map(state.events.filter(row => row.taskId && row.parentTaskId).map(row => [row.taskId, row.parentTaskId]));
    const runs = new Map();
    for (const event of state.events) {
        if (!event.taskId) continue;
        let id = event.taskId;
        const visited = new Set();
        while (parents.has(id) && !visited.has(id)) { visited.add(id); id = parents.get(id); }
        if (!runs.has(id)) runs.set(id, []);
        runs.get(id).push(event);
    }
    return [...runs.entries()].reverse();
}

function agentStatus(agent) {
    const tasks = new Map();
    const instance = state.events.findLast(event => event.agentId === agent.id && event.kind === 'agent.online')?.processInstanceId;
    for (const event of state.events) {
        if (event.agentId === agent.id && event.processInstanceId === instance && taskStates[event.kind]) {
            tasks.set(event.taskId, taskStates[event.kind]);
        }
    }
    const active = [...tasks].filter(([,value]) => value === 'Working' || value === 'Queued');
    if (agent.availability !== 'online') return { label: agent.availability === 'unverified' ? 'Unverified' : 'Unavailable', tone: 'error', active: [] };
    if (active.length) return { label: active.some(([,value]) => value === 'Working') ? 'Working' : 'Queued', tone: '', active };
    return { label: 'Online', tone: '', active };
}

function renderAgents() {
    const list = element('agent-list');
    const open = new Set([...list.querySelectorAll('details[open]')].map(item => item.dataset.agentId));
    list.replaceChildren(...state.agents.map(agent => {
        const card = node('details', '', 'agent');
        card.open = open.has(agent.id);
        card.dataset.agentId = agent.id;
        const summary = node('summary');
        const status = agentStatus(agent);
        summary.append(node('span',displayName(agent.id)),badge(status.label,status.tone));
        card.append(summary, node('p', `${agent.id} · ${agent.cardUrl}`));
        for (const [id] of status.active) card.append(node('p', `Active task ${id}`));
        for (const profile of agent.profiles) {
            card.append(node('h3', `${profile.name || 'Profile'} · ${profile.role || 'Configured'}`));
            if (profile.capabilities.length) card.append(node('p',profile.capabilities.join(' · ')));
            if (profile.tools.length) card.append(node('p',`Configured tools: ${profile.tools.join(', ')}`));
            if (profile.name === 'repo-explorer') card.append(node('p','Local specialist profile. It has no separate Agent Card.'));
        }
        const setup = state.events.findLast(event => event.agentId === agent.id && event.kind === 'workbench.configured');
        if (setup) {
            card.append(node('h3', 'Last Workbench configuration'), node('p', new Date(setup.time).toLocaleString()));
            for (const profile of setup.profiles) card.append(node('p', `${profile.name} · ${profile.action}`));
        }
        return card;
    }));
    if (!state.agents.length) list.append(node('p','No registered agents. Run workbench init for a repository.','empty'));
}

function renderModels(models) {
    const reportedReads = models.filter(row => 'cachePromptTokens' in row || row.cacheReadTokens > 0);
    const eligible = models.filter(row => Number.isFinite(row.cachePromptTokens) && row.cachePromptTokens > 0);
    const ratio = eligible.length ? tokens(eligible, 'cacheReadTokens') / tokens(eligible, 'cachePromptTokens') : null;
    text('usage-calls', number.format(models.length));
    text('cache-read', tokenText(tokens(reportedReads, 'cacheReadTokens')));
    text('cache-write', tokenText(tokens(models, 'cacheWriteTokens')));
    text('cache-rate', ratio == null ? '—' : new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 }).format(ratio));
    text('cache-coverage', models.length ? `${eligible.length} of ${models.length} calls measured` : '');
    const meter = element('cache-meter');
    meter.hidden = ratio == null;
    meter.value = ratio ?? 0;
    const modelGroups = new Map();
    for (const row of models) {
        const model = row.reportedModel || row.requestedModel || 'Unknown model';
        const label = row.reportedModel ? model : `${model} (requested)`;
        const key = JSON.stringify([row.agentId, label]);
        if (!modelGroups.has(key)) modelGroups.set(key, { label, agentId: row.agentId, rows: [] });
        modelGroups.get(key).rows.push(row);
    }
    const table = element('models');
    table.replaceChildren(...[...modelGroups.values()].map(({ label, agentId, rows }) => {
        const tr = node('tr');
        const cost = tally(rows);
        tr.append(...[displayName(agentId), label, rows.length, tokenText(tokens(rows,'inputTokens')), tokenText(tokens(rows,'outputTokens')),
            tokenText(tokens(rows,'cacheReadTokens')),
            cost.count ? `${money.format(cost.sum)}${cost.count < rows.length ? ' (partial)' : ''}` : 'Not reported'].map(value => node('td',value)));
        return tr;
    }));
    if (!models.length) {
        const td = node('td','No model responses recorded.'); td.colSpan = 7;
        const tr = node('tr'); tr.append(td); table.append(tr);
    }
}

function renderCapabilities(events) {
    const catalogs = [state.capabilities, ...state.agents.map(agent => state.events.findLast(event => event.agentId === agent.id && event.kind === 'agent.capabilities'))].filter(Boolean);
    const selectScope = element('usage-scope').value === 'task';
    text('capability-scope', selectScope ? 'Usage in selected task' : 'Usage across recent runs');
    const definitions = [
        { title: 'Subagents', key: 'subagents', identifier: 'subagent' },
        { title: 'Skills', key: 'skills', identifier: 'skill' },
        { title: 'MCP servers', key: 'mcpServers', identifier: 'mcpServer' },
    ];
    element('capability-panels').replaceChildren(...definitions.map(({ title, key, identifier }) => {
        const items = new Map();
        for (const catalog of catalogs) {
            for (const name of catalog[key] || []) items.set(name, { count: 0, label: key === 'mcpServers' ? 'Configured' : 'Available' });
        }
        if (key === 'subagents') {
            for (const agent of state.agents.filter(item => item.kind === 'repository')) {
                items.set(displayName(agent.id), { count: 0, label: 'A2A worker' });
                for (const profile of agent.profiles.filter(item => item.name === 'repo-explorer')) {
                    if (!items.has(profile.name)) items.set(profile.name, { count: 0, label: 'Available' });
                }
            }
        }
        for (const event of events) {
            const handoff = key === 'subagents' && event.kind === 'handoff.sent' && event.targetWorkerId;
            const name = handoff ? displayName(event.targetWorkerId) : event.kind === 'tool.finished' && event[identifier];
            if (!name) continue;
            const item = items.get(name) || { count: 0, label: '' };
            item.count++;
            items.set(name, item);
        }
        const rows = [...items.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
        const panel = node('article', '', 'panel capability-card');
        const header = node('div', '', 'task-record-head');
        const calls = rows.reduce((sum, [, item]) => sum + item.count, 0);
        const noun = key === 'subagents' ? 'delegation' : 'call';
        header.append(node('h3', title), badge(`${calls} ${noun}${calls === 1 ? '' : 's'}`, calls ? '' : 'muted'));
        panel.append(header);
        if (!rows.length) {
            panel.append(node('p', catalogs.length ? 'None reported' : 'Waiting for agent inventory', 'muted'));
            return panel;
        }
        const list = node('ul', '', 'capability-list');
        const addRow = ([name, item]) => {
            const row = node('li');
            row.append(node('span', name), node('span', item.count ? number.format(item.count) : item.label, 'muted'));
            return row;
        };
        list.append(...rows.slice(0, 4).map(addRow));
        panel.append(list);
        if (rows.length > 4) {
            const extra = node('details');
            const more = node('ul', '', 'capability-list');
            more.append(...rows.slice(4).map(addRow));
            extra.append(node('summary', `${rows.length - 4} more`), more);
            panel.append(extra);
        }
        return panel;
    }));
}

const eventKey = (event, index) => `${event.time}:${event.taskId}:${event.kind}:${index}`;
function eventHint(event) {
    const actor = displayName(event.agentId);
    const worker = event.targetWorkerId && displayName(event.targetWorkerId);
    if (event.kind === 'handoff.sent' && worker) return `${actor} → ${worker}`;
    if (event.kind === 'handoff.returned' && worker) return `${worker} → ${actor}`;
    const action = event.tool || event.reportedModel || event.requestedModel;
    return action ? `${actor} · ${action}` : actor;
}
const localTime = value => new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function renderTaskResult(panel, data) {
    if (data.status !== 'found') {
        const message = data.status === 'missing'
            ? 'This agent no longer has the task in memory. The journal still has the task events.'
            : 'The live task store could not be reached. The journal still has the recorded events.';
        panel.replaceChildren(node('p', message, 'muted'));
        return;
    }
    panel.replaceChildren(node('p', data.contextId ? `A2A context ${data.contextId}` : 'Task found in the live store.', 'muted'));
    if (!data.artifacts.length) panel.append(node('p', 'The live task has no result artifact.'));
    for (const artifact of data.artifacts) {
        panel.append(node('h4', artifact.name || 'Result'), node('code', artifact.id || ''),
            node('pre', artifact.text || 'No text content in this artifact.'));
        if (artifact.truncated) panel.append(node('p', 'Output clipped to 12,000 characters.', 'muted'));
    }
}

function resultLookup(record, event) {
    const output = node('div', '', 'artifact-preview');
    const key = `${event.agentId}:${event.taskId}`;
    const button = node('button', 'Read live result', 'lookup-button');
    button.type = 'button';
    button.addEventListener('click', async () => {
        button.disabled = true;
        output.replaceChildren(node('p', 'Reading the agent task store…', 'muted'));
        let result = { status: 'unavailable' };
        try {
            const query = new URLSearchParams({ agent: event.agentId, id: event.taskId });
            const response = await fetch(`/api/workbench/task?${query}`);
            if (response.ok) result = await response.json();
        } catch { /* The local agent may have stopped. */ }
        taskLookups.set(key, result);
        button.disabled = false;
        renderTaskResult(output, result);
    });
    if (taskLookups.has(key)) renderTaskResult(output, taskLookups.get(key));
    record.append(button, output);
}

function renderTaskContext(events) {
    const panel = element('context-records');
    const open = new Set([...panel.querySelectorAll('details[open]')].map(item => item.dataset.taskId));
    panel.replaceChildren();
    if (!events.length) return;
    const tasks = new Map();
    for (const event of events) {
        if (!tasks.has(event.taskId)) tasks.set(event.taskId, []);
        tasks.get(event.taskId).push(event);
    }
    const records = node('div', '', 'task-records');
    for (const rows of tasks.values()) {
        const first = rows[0];
        const started = rows.find(row => row.kind === 'task.started');
        const terminal = rows.findLast(row => ['task.completed', 'task.failed', 'task.canceled'].includes(row.kind));
        const duration = started && terminal ? (Date.parse(terminal.time) - Date.parse(started.time)) / 1000 : null;
        const stateRow = rows.findLast(row => taskStates[row.kind]);
        const status = stateRow ? taskStates[stateRow.kind] : 'Observed';
        const record = node('article', '', 'task-record');
        const heading = node('div', '', 'task-record-head');
        heading.append(node('h3', displayName(first.agentId)), badge(status, failures.has(status) ? 'error' : ''));
        const actions = first.parentTaskId ? 'Executes delegated work and returns a result'
            : first.targetWorkerId ? 'Dispatches work and receives the worker result' : 'Executes the submitted task';
        record.append(heading, node('p', actions, 'muted'),
            node('p', duration == null ? 'Execution duration pending or unrecorded' : `${duration.toFixed(2)} s elapsed · ${rows.length} logged events`),
            node('p', terminal?.hasArtifact ? 'Result emitted · agent memory (A2A Task → Result artifact)' : 'Result store · agent memory'));
        if (terminal?.hasArtifact) resultLookup(record, terminal);
        const logs = node('details', '', 'agent-logs');
        logs.dataset.taskId = first.taskId;
        logs.open = open.has(first.taskId);
        logs.append(node('summary', 'Agent logs and journal files'));
        const logRows = node('ol');
        for (const row of rows) {
            const detail = row.tool || row.reportedModel || row.reason || '';
            logRows.append(node('li', [localTime(row.time), labels[row.kind] || row.kind, detail].filter(Boolean).join(' · ')));
        }
        logs.append(logRows);
        for (const file of new Set(rows.map(row => row.journalFile).filter(Boolean))) {
            logs.append(node('code', file, 'journal-file'));
        }
        record.append(logs);
        records.append(record);
    }
    const target = events.find(event => event.targetWorkerId)?.targetWorkerId;
    const submitted = events[0].time;
    const setup = state.events.findLast(event => event.agentId === target && event.kind === 'workbench.configured' && event.time <= submitted);
    if (setup) {
        panel.append(node('p', `Workbench init · ${new Date(setup.time).toLocaleString()} · ${setup.profiles.map(profile => `${profile.name} ${profile.action}`).join(' · ')}`, 'context-note'));
    }
    const documents = events.filter(event => event.kind === 'context.document');
    const instructions = events.filter(event => event.kind === 'context.instructions');
    const artifacts = new Set(events.filter(event => event.hasArtifact).map(event => `${event.agentId}:${event.taskId}`));
    const audit = node('details', '', 'agent-logs');
    audit.open = open.has('audit');
    audit.dataset.taskId = 'audit';
    audit.append(node('summary', `Files and artifacts · ${artifacts.size} result artifacts`));
    if (!instructions.length && !documents.length) {
        audit.append(node('p', 'Instruction and skill activity is unrecorded for this task.', 'muted'));
    } else {
        const count = (document, actions) => new Set(documents.filter(row => row.document === document && actions.includes(row.action)).map(row => row.path)).size;
        const provided = new Set(instructions.flatMap(row => row.files.map(file => file.path)));
        audit.append(node('p', `Skills created: ${count('skill.md', ['created'])} · Skills referred to: ${count('skill.md', ['read', 'viewed', 'invoked'])}`),
            node('p', `AGENTS.md supplied: ${provided.size} · Created or edited: ${count('agents.md', ['created', 'updated'])}`));
        const files = node('ul');
        for (const filename of provided) files.append(node('li', `Supplied · ${filename}`));
        for (const row of documents) files.append(node('li', `${displayName(row.agentId)} · ${row.action} · ${row.path}`));
        audit.append(files);
    }
    panel.append(audit);
    panel.append(records, node('p', 'A2A task records live in the agent processes. The disk journal stores event metadata.', 'context-note'));
    if (state.journalDirectory) panel.append(node('p', `Event journal · ${state.journalDirectory}`, 'context-note journal-file'));
}

function showDetails(event) {
    const panel = element('details');
    text('detail-role',event ? displayName(event.agentId) : '');
    if (!event) { panel.replaceChildren(node('p','Select an event to inspect its recorded details.','empty')); return; }
    const fields = {
        'A2A task':event.taskId, 'Parent task':event.parentTaskId, 'Child task':event.childTaskId, Agent:event.agentId,
        'Agent process':event.processInstanceId, 'Target worker':event.targetWorkerId, Mode:event.mode, State:event.state || taskStates[event.kind],
        'Control Plane run':event.runId, 'Control Plane task':event.controlTaskId, Attempt:event.attemptId,
        Tool:event.tool, 'Tool call':event.callId, 'Tool succeeded':event.success, 'Duration (ms)':event.durationMs,
        'Requested model':event.requestedModel, 'Reported model':event.reportedModel,
        'Input tokens':event.inputTokens, 'Output tokens':event.outputTokens, 'Cache read':event.cacheReadTokens, 'Cache write':event.cacheWriteTokens,
        'Subagent':event.subagent, 'Skill':event.skill, 'MCP server':event.mcpServer,
        'Reported cost':event.kind === 'model.response' ? (Number.isFinite(event.costUsd) ? money.format(event.costUsd) : 'Not reported') : undefined,
        'Sandbox ID':event.sandboxId, Revision:event.revision, 'Exit code':event.exitCode, 'Result artifact emitted':event.hasArtifact, Reason:event.reason, Time:event.time,
        'Journal file':event.journalFile,
        'Artifact ID':event.artifactId, 'File action':event.action, 'File':event.path,
        'Instructions supplied':event.files?.map(file => file.path).join('\n'),
    };
    const list = node('dl');
    for (const [label, value] of Object.entries(fields)) if (value != null) list.append(node('dt',label),node('dd',String(value)));
    panel.replaceChildren(node('h3',labels[event.kind] || event.kind),list);
}

function renderTimeline() {
    const runs = groups();
    if (!runs.some(([id]) => id === selectedRun)) { selectedRun = runs[0]?.[0] || ''; selectedEvent = ''; }
    const select = element('run-select');
    select.replaceChildren(...runs.map(([id, events]) => {
        const root = events.find(event => event.taskId === id) || events[0];
        const target = root.targetWorkerId ? displayName(root.targetWorkerId) : displayName(root.agentId);
        const option = node('option', `${localTime(root.time)} · ${target} · ${id.slice(0,8)}`); option.value=id; return option;
    }));
    if (!runs.length) select.append(node('option','No tasks yet'));
    select.value = selectedRun;
    const events = runs.find(([id]) => id === selectedRun)?.[1] || [];
    renderTaskContext(events);
    const usageEvents = element('usage-scope').value === 'task' ? events : state.events;
    renderModels(usageEvents.filter(event => event.kind === 'model.response'));
    renderCapabilities(usageEvents);
    const current = [...events].reverse().find(event => event.taskId === selectedRun && taskStates[event.kind]);
    const status = current ? taskStates[current.kind] : 'No parent state';
    const context = element('run-context');
    context.replaceChildren();
    if (events.length) {
        context.append(badge(status, failures.has(status) ? 'error' : ''), node('code', selectedRun));
        const models = events.filter(event => event.kind === 'model.response');
        const cost = tally(models);
        if (models.length) context.append(node('span', cost.count
            ? `${money.format(cost.sum)} reported${cost.count < models.length ? ' (partial)' : ''}`
            : 'Cost not reported', 'muted'));
    }
    element('empty-message').hidden = Boolean(events.length);
    if (!events.some((event,index) => eventKey(event,index) === selectedEvent)) selectedEvent = events.length ? eventKey(events[0],0) : '';
    const timeline = element('timeline');
    timeline.replaceChildren(...events.map((event,index) => {
        const li = node('li'), button = node('button'), id = eventKey(event,index);
        button.type='button'; button.setAttribute('aria-pressed',String(selectedEvent === id));
        const failed = event.kind.endsWith('.failed') || event.success === false;
        const mark = node('span',failed ? '!' : '↳','event-mark'); mark.dataset.tone=failed?'error':''; mark.setAttribute('aria-hidden','true');
        const description=node('span'); description.append(node('span',labels[event.kind] || event.kind,'event-name'),node('span',eventHint(event),'event-hint'));
        button.append(mark,description,node('span',localTime(event.time),'event-time'));
        button.addEventListener('click',() => {
            selectedEvent=id;
            [...timeline.querySelectorAll('button')].forEach(item => item.setAttribute('aria-pressed',String(item === button)));
            showDetails(event);
        });
        li.append(button);
        return li;
    }));
    showDetails(events.find((event,index) => eventKey(event,index) === selectedEvent));
}

function render() {
    const models = state.events.filter(event => event.kind === 'model.response');
    const cost = tally(models);
    const input = tokens(models,'inputTokens');
    const output = tokens(models,'outputTokens');
    text('online-count',state.agents.filter(agent => agent.availability === 'online').length);
    text('registered-count',`${state.agents.length} registered endpoints`);
    text('task-count',new Set(state.events.filter(event => event.taskId).map(event => event.taskId)).size);
    text('handoff-count',`${state.events.filter(event => event.kind === 'handoff.sent').length} A2A handoffs sent`);
    text('token-count',input == null && output == null ? '—' : number.format((input || 0) + (output || 0)));
    text('cost-total',cost.count ? money.format(cost.sum) : '—');
    text('cost-coverage',models.length ? `${cost.count} of ${models.length} responses priced` : 'Awaiting model responses');
    renderAgents(); renderTimeline();
}

element('run-select').addEventListener('change',event => { selectedRun=event.target.value; selectedEvent=''; renderTimeline(); });
element('usage-scope').addEventListener('change', renderTimeline);
async function refresh() {
    try {
        const response = await fetch('/api/workbench', { signal: AbortSignal.timeout(4000) });
        if (!response.ok) throw new Error('The Workbench activity service could not be read.');
        state = await response.json();
        text('connection','Live'); element('connection').dataset.tone='';
        text('refresh-time',`Updated ${localTime(state.observedAt)}`);
        element('connection-error').hidden=true;
        const next = JSON.stringify([state.agents,state.events,state.capabilities]);
        if (next !== signature) { signature=next; render(); }
    } catch {
        text('connection','Disconnected'); element('connection').dataset.tone='error';
        text('connection-error','Unable to refresh Workbench activity. Any displayed data is from the last successful refresh.');
        element('connection-error').hidden=false;
    } finally { setTimeout(refresh,2500); }
}
refresh();
