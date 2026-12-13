import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import os from 'node:os';
import { createLoopCoordinator } from './loop-coordinator.mjs';
import { createTeardownManager } from './teardown.mjs';
import { preflightRun, computeWorkerPort } from './preflight.mjs';
import { bahulamHome, projectHash } from '../../core/paths.mjs';
import { DEFAULTS, exitCodeFor, isoNow, newMessageId } from './lifecycle.mjs';
import { createEventHub, resolveShardModule } from './adapters.mjs';
import { makeEmissionLayer } from './emit-layer.mjs';
import { wireProcessSignals } from './graceful-exit.mjs';
import { contract } from './contract-fallback.mjs';

export function parseRunArgs(argv) {
  const opts = {
    task: null,
    source: 'arg',
    project: process.cwd(),
    agentSlug: 'worker',
    maxAttempts: DEFAULTS.maxAttempts,
    bumpToMemoryMib: DEFAULTS.bumpToMemoryMib,
    emitContractStdout: false,
    plain: !process.stdin.isTTY,
    json: false,
    positional: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--task') opts.task = argv[++i] ?? null;
    else if (arg === '--project' || arg === '--dir') opts.project = path.resolve(argv[++i] ?? opts.project);
    else if (arg === '--agent') opts.agentSlug = argv[++i] ?? opts.agentSlug;
    else if (arg === '--max-attempts') opts.maxAttempts = parseInt(argv[++i], 10) || opts.maxAttempts;
    else if (arg === '--bump-mb') opts.bumpToMemoryMib = parseInt(argv[++i], 10) || opts.bumpToMemoryMib;
    else if (arg === '--emit-contract-stdout') opts.emitContractStdout = true;
    else if (arg === '--plain') opts.plain = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (!arg.startsWith('-')) opts.positional.push(arg);
    else throw new Error(`Unknown bahulam run flag: ${arg}`);
  }
  if (!opts.task && opts.positional.length) {
    opts.task = opts.positional.join(' ');
    opts.source = 'arg';
  }
  return opts;
}

export function taskFromStdinSync(stdin = process.stdin) {
  if (!stdin || stdin.isTTY) return null;
  try {
    return fs.readFileSync(0, 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

function readLineFromTty(prompt, { stdin = process.stdin, stdout = process.stdout } = {}) {
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin?.isTTY) });
  return new Promise((resolve, reject) => {
    rl.question(prompt, answer => {
      resolve(String(answer ?? '').trim());
    });
    rl.once('error', reject);
  }).finally(() => {
    try { rl.close(); } catch {}
  });
}

async function acquireTask(opts, io) {
  if (opts.task) return { task: opts.task, source: opts.source };
  if (io.isTTY) {
    const answer = await io.readLine('task> ');
    if (!answer) throw new Error('No task provided; bahulam run needs a task (Enter sends, empty input aborts).');
    return { task: answer, source: 'prompt' };
  }
  const fromStdin = await io.readStdin();
  if (fromStdin) return { task: fromStdin, source: 'stdin' };
  throw new Error('No task provided. Usage: bahulam run "<task>" | bahulam run --task "<task>" | echo "<task>" | bahulam run');
}

export const RUN_HELP_TEXT = `Usage: bahulam run [--task <task>] [<task>]
       echo "<task>" | bahulam run
Run the A2A execution loop (S1-S9) and render the flow.

Options:
  --project <dir>     Project root for registry/worker port (default: cwd)
  --agent <slug>      Agent slug to execute through (default: worker)
  --max-attempts N    Dependency install attempt bound (default: 3)
  --bump-mb Mi        One-shot OOM bump target (default: 1024)
  --emit-contract-stdout  stdout carries ONLY the J contract JSON; logs -> stderr
  --plain             Plain-mode logfmt rendering (default when non-TTY)
  --json              Machine-readable final summary on stdout
`;

export async function runLoopVerb(argv, io = defaultIo()) {
  const opts = parseRunArgs(argv);
  if (opts.help) {
    io.err.write(RUN_HELP_TEXT);
    return 0;
  }
  const projectRoot = opts.project;
  const system = await makeSystem({ projectRoot, opts, io });
  const coordinator = system.coordinator;
  const controller = coordinator.attachSigint({});
  const wired = wireProcessSignals({ controller });
  try {
    const acquired = await acquireTask(opts, io);
    io.err.write(`${isoNow()} run start source=${acquired.source}\n`);
    if (wantsInteractiveTui(opts, io)) await system.tui.attach();
    const result = await coordinator.run({
      task: acquired.task,
      source: acquired.source,
      projectRoot,
      agentSlug: opts.agentSlug,
    });
    wired.cleanup();
    await renderFinal(result, opts, io, system);
    const terminalCode = exitCodeFor(result.terminal_reason);
    // A sandbox command that fails must propagate its non-zero exit code to the
    // process so callers/CI can detect it; terminal_reason describes why the
    // LOOP ended (success = ran to completion), not whether the command passed.
    return Number.isInteger(result.exit_code) && result.exit_code !== 0
        ? result.exit_code
        : terminalCode;
  } catch (error) {
    wired.cleanup();
    const result = await coordinator.finalize('infra_error', { exit_code: null }).catch(() => null);
    io.err.write('✗ run failed: ' + error.message + '\n');
    if (result) await renderFinal(result, opts, io, system);
    return 1;
  } finally {
    system.tui.detach();
  }
}

export function wantsInteractiveTui(opts, io) {
  return Boolean(io.isTTY && io.out?.isTTY) && !opts.plain && !opts.emitContractStdout
    && !opts.json && process.env.TERM !== 'dumb' && process.env.NO_COLOR === undefined;
}

async function makeSystem({ projectRoot, opts, io }) {
  const logger = {
    debug: (...args) => io.err.write(`[debug] ${args.join(' ')}\n`),
    info: (...args) => io.err.write(`[info] ${args.join(' ')}\n`),
    warn: (...args) => io.err.write('[warn] ' + args.join(' ') + '\n'),
  };
  const teardown = createTeardownManager({ logger });
  const workerPort = computeWorkerPort(projectRoot);
  const orchestratorPort = DEFAULTS.orchestratorPort;
  const hub = createEventHub({ logger });
  const state = {
    canonical: false,
    eventBus: null,
    emissionCore: null,
    transcriptWriter: null,
    manager: null,
    abort: null,
    chunkSeq: new Map(),
    currentRunId: null,
    currentAgentId: null,
    tuiApp: null,
    tuiUnsubscribe: null,
    eventsModule: null,
    contractModule: null,
  };

  const resolved = await resolveCanonicalModules();
  state.eventsModule = resolved.events;
  state.contractModule = resolved.contract;
  state.canonical = Boolean(resolved.events && resolved.contract);
  if (state.canonical) {
    const { EventBus } = resolved.events;
    state.eventBus = new EventBus();
    state.eventBus.on('record', ({ record }) => {
      try { hub.emit(record); } catch {}
    });
  }

  const fallbackTranscript = createFileTranscript();
  const transcript = {
    open({ transcriptPath }) {
      if (state.canonical) {
        const { TranscriptWriter } = state.contractModule;
        state.transcriptWriter = new TranscriptWriter(transcriptPath);
        ensureEmissionCore();
        return;
      }
      fallbackTranscript.open({ transcriptPath });
    },
    writeLine(event) {
      if (!state.canonical) fallbackTranscript.writeLine(event);
    },
    close() {
      if (!state.canonical) fallbackTranscript.close();
    },
    writer() {
      return state.transcriptWriter;
    },
  };

  function ensureEmissionCore() {
    if (state.emissionCore) return state.emissionCore;
    if (!state.canonical) return null;
    const { EmissionCore, defaultRedactor } = state.eventsModule;
    state.emissionCore = new EmissionCore({
      bus: state.eventBus,
      redactor: defaultRedactor ?? null,
      transcriptWriter: state.transcriptWriter,
    });
    wirePublisherBridge().catch(() => {});
    return state.emissionCore;
  }

  async function wirePublisherBridge() {
    try {
      const bridge = await import('../../sandbox/bus-bridge.mjs');
      bridge.injectPublisher((recordType, fields) => {
        const core = ensureEmissionCore();
        if (!core) return;
        switch (recordType) {
          case 'A_init': core.init(fields); break;
          case 'B_registry_row': core.registryRow(fields); break;
          case 'C_agent_card': core.agentCard(fields); break;
          case 'D_a2a_message': core.a2aMessage(fields); break;
          case 'E_sandbox': core.sandbox(fields); break;
          case 'F_result': core.result(fields); break;
          case 'G_dep_recovery': core.depRecovery(fields); break;
          case 'H_oom': core.oom(fields); break;
          case 'tool-call.started': core.toolCallStarted(fields); break;
          case 'dep.install_output_chunk': core.depInstallOutputChunk(fields); break;
          case 'tool-call.output_chunk': {
            const callId = fields.call_id ?? fields.tool_call_id ?? '';
            const seq = state.chunkSeq.get(callId) ?? 0;
            state.chunkSeq.set(callId, seq + 1);
            core.toolCallOutputChunk({
              ts: fields.ts,
              channel: fields.stream ?? fields.channel ?? 'stdout',
              run_id: fields.run_id ?? state.currentRunId ?? '',
              agent_id: fields.agent_id ?? '',
              tool_call_id: callId,
              seq,
              payload: fields.chunk ?? fields.payload ?? '',
              flush: 'line',
            });
            break;
          }
          default:
            break;
        }
      });
    } catch {
      logger.warn('[loop] sandbox bus-bridge unavailable; manager emissions will not reach the emission core.');
    }
  }

  const layer = makeEmissionLayer({ coreRef: () => ensureEmissionCore(), hub, transcript: fallbackTranscript, logger });

  const contractAdapter = {
    async finalize({ runId, runDir, events, emission }) {
      if (state.canonical && emission?.canonical) {
        const core = ensureEmissionCore();
        const { finalizeRunArtifacts } = state.contractModule;
        const { j, k, eventCount, fullValidation } = finalizeRunArtifacts({
          runId,
          emissionCore: core,
          transcriptWriter: state.transcriptWriter,
        });
        return { canonical: true, j, k, eventCount, fullValidation };
      }
      return contract.write({ runDir, runId, events });
    },
  };

  const sandboxAdapter = await loadSandboxAdapter({ projectRoot, opts, state, logger });
  const serveAdapter = makeServeAdapter({ teardown, state, projectRoot });
  const a2aAdapter = makeA2aAdapter({ projectRoot, state, logger });
  const tuiAdapter = makeTuiAdapter({ state, hub, opts, io, logger });
  const runsDir = path.join(bahulamHome(), 'runs');

  const coordinator = await createLoopCoordinator({
    adapters: {
      bus: hub,
      emission: layer,
      transcript,
      contract: contractAdapter,
      sandbox: sandboxAdapter,
      teardown,
      logger,
      io,
      preflight: ({ projectRoot: root }) => preflightRun({ projectRoot: root, logger }),
      serve: serveAdapter,
      a2a: a2aAdapter,
      tui: tuiAdapter,
      runsDir,
    },
    opts: {
      maxAttempts: opts.maxAttempts,
      bumpToMemoryMib: opts.bumpToMemoryMib,
      commandTimeoutMs: DEFAULTS.commandTimeoutMs,
      cliDeadlineMs: DEFAULTS.cliDeadlineMs,
    },
  });
  return { coordinator, teardown, io, opts, logger, state, tui: tuiAdapter };
}

async function resolveCanonicalModules() {
  let events = null;
  let contractMod = null;
  try {
    events = await resolveShardModule({ shard: 'events' });
  } catch {
    events = null;
  }
  try {
    contractMod = await resolveShardModule({ shard: 'contract', wantedExports: ['TranscriptWriter', 'finalizeRunArtifacts'] });
  } catch {
    contractMod = null;
  }
  return { events: events?.module ?? null, contract: contractMod?.module ?? null };
}

function createFileTranscript() {
  const state = { file: null, path: null, lines: [] };
  return {
    open({ transcriptPath }) {
      state.path = transcriptPath;
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
      state.file = fs.createWriteStream(transcriptPath, { flags: 'w', encoding: 'utf-8' });
    },
    writeLine(event) {
      state.lines.push(event);
      if (state.file) state.file.write(`${JSON.stringify(event)}\n`);
    },
    close() {
      try { state.file?.end?.(); } catch {}
      state.file = null;
    },
    state,
  };
}

async function loadSandboxAdapter({ projectRoot, opts, state, logger }) {
  let managerClass = null;
  let runSandboxCommand = null;
  let registryApi = null;
  let manager = null;
  try {
    const module = await import('../../sandbox/sandbox-manager.mjs');
    managerClass = module.SessionSandboxManager;
    manager = new managerClass();
  } catch {
    managerClass = null;
  }
  try {
    const module = await import('../../factory/sandbox-execution.mjs');
    runSandboxCommand = module.runSandboxCommand;
  } catch {
    runSandboxCommand = null;
  }
  try {
    registryApi = await import('../../sandbox/registry.mjs');
  } catch {
    registryApi = null;
  }
  state.manager = manager;

  function resolveComposeFile() {
    try {
      const candidate = path.join(projectRoot, 'docker-compose.yml');
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
    return null;
  }

  function resolveAgentId(agentSlug) {
    try {
      if (!registryApi) return null;
      const agents = registryApi.loadAgentRegistry().agents;
      const row = agents.find(entry => entry.agent_slug === agentSlug) ?? agents.find(entry => entry.kind === 'repository');
      return row?.id ?? null;
    } catch {
      return null;
    }
  }

  return {
    canonical: Boolean(runSandboxCommand),
    async ensureSandbox({ agentSlug, runId }) {
      state.currentRunId = runId;
      const agentId = resolveAgentId(agentSlug);
      state.currentAgentId = agentId;
      if (!agentId) return { sandbox_id: null, agent_id: null, reason: 'agent not registered in ~/.bahulam/factory/agent-registry.json' };
      return { sandbox_id: 'pending', agent_id: agentId, slug: agentSlug };
    },
    async execTask({ task, agentSlug, sandboxId, callId, parentMessageId, attempt, bumpToMemoryMib, runId, timeoutMs, onChunk }) {
      if (!runSandboxCommand || !state.manager) {
        return { mode: 'canonical', evidence: null, infra_error: true, error: { message: 'sandbox shard modules unavailable' } };
      }
      const composeFile = resolveComposeFile();
      if (!composeFile) {
        return { mode: 'canonical', evidence: null, infra_error: true, error: { message: 'no workstation docker-compose.yml for this project' } };
      }
      const agentId = state.currentAgentId ?? resolveAgentId(agentSlug) ?? `worker-${projectHash(projectRoot)}`;
      state.abort = state.abort ?? new AbortController();
      try {
        const evidence = await runSandboxCommand({
          cwd: projectRoot,
          composeFile,
          command: task,
          manager: state.manager,
          agentId,
          agentSlug,
          attempt,
          bumpToMemoryMib,
          parentMessageId,
          runId,
          signal: state.abort.signal,
          onChunk: (envelope) => onChunk({
            channel: envelope.channel,
            payload: envelope.payload,
            tool_call_id: envelope.tool_call_id,
            agent_id: envelope.agent_id,
          }),
        });
        return {
          mode: 'canonical',
          evidence,
          infra_error: evidence.terminal_reason === 'infra_error',
          error: null,
        };
      } catch (error) {
        return { mode: 'canonical', evidence: null, infra_error: true, error: { message: error.message } };
      }
    },
    async installDependencies({ callId, agentSlug, sandboxId, onChunk, runId, missingModules = [], task = '' }) {
      const command = installCommandFor({ missingModules, task, projectRoot });
      return this.execTask({
        task: command,
        agentSlug,
        sandboxId,
        callId,
        parentMessageId: null,
        attempt: 1,
        bumpToMemoryMib: null,
        runId,
        timeoutMs: DEFAULTS.commandTimeoutMs,
        onChunk: ({ channel, payload, tool_call_id }) => onChunk?.(payload),
      });
    },
    async bumpMemory({ sandboxId, memoryMib }) {
      if (memoryMib !== 1024) throw new Error(`Only the one-shot OOM bump (1024 MiB) is supported, got ${memoryMib}.`);
      return { ok: true, sandbox_id: sandboxId, memory_mib: memoryMib };
    },
    async destroyAll() {
      if (!state.manager) return { destroyed: 0, total: 0 };
      try {
        const result = state.manager.stopAll();
        return { destroyed: result.destroyed, total: result.assignments };
      } catch (error) {
        return { destroyed: 0, total: 0, error: error.message };
      }
    },
  };
}

function installCommandFor({ missingModules, task, projectRoot }) {
  if (Array.isArray(missingModules) && missingModules.length) {
    return `python -m pip install --quiet ${missingModules.slice(0, 8).join(' ')}`;
  }
  const requirements = path.join(projectRoot, 'requirements.txt');
  if (fs.existsSync(requirements)) {
    return 'python -m pip install --quiet -r requirements.txt';
  }
  return `python -m pip install --quiet ${task}`;
}

function makeServeAdapter({ teardown, state, projectRoot }) {
  return {
    async start({ runId }) {
      try {
        const module = await import('../../sandbox/agent-boot.mjs');
        const workerPort = computeWorkerPort(projectRoot);
        const { processes } = await module.startGeneratedAgents({
          orchestratorPort: DEFAULTS.orchestratorPort,
          workerPort,
          orchestratorCwd: os.tmpdir(),
          workerCwd: projectRoot,
          env: { ...process.env, BAHULAM_RUN_ID: runId },
        });
        for (const proc of processes) {
          teardown.registerServeProcess({ pid: proc.pid }, { runId, port: proc.port, agent: proc.agent });
        }
        return processes.map(proc => ({ pid: proc.pid, agent: proc.agent, port: proc.port }));
      } catch (error) {
        return [];
      }
    },
  };
}

function makeA2aAdapter({ projectRoot, state, logger }) {
  return {
    async sendTask({ task, runId }) {
      state.currentRunId = runId;
      try {
        const module = await import('../../tools/remote-trigger.mjs');
        const registry = module.readWorkbenchRegistry();
        const orchestrator = registry.find(entry => entry.id === 'orchestrator');
        if (!orchestrator?.agent_card_url) return { message_id: newMessageId(), dispatched: false };
        const messageId = newMessageId();
        const text = await module.RemoteTriggerTool.call({
          endpoint: orchestrator.agent_card_url,
          task,
          protocol: 'a2a',
        });
        return { message_id: messageId, dispatched: true, response: text };
      } catch (error) {
        if (logger?.debug) logger.debug(`a2a dispatch skipped: ${error.message}`);
        return { message_id: newMessageId(), dispatched: false };
      }
    },
    async cancelInFlight() {
      if (state.abort) {
        try { state.abort.abort(); } catch {}
      }
    },
  };
}

function makeTuiAdapter({ state, hub, opts, io, logger }) {
  return {
    async attach() {
      try {
        const resolved = await resolveShardModule({ shard: 'tui', wantedExports: ['createInteractiveApp'] });
        if (!resolved) return null;
        const app = await resolved.module.createInteractiveApp({
          stdout: io.out,
          stderr: io.err,
          stdin: process.stdin,
          emitContractStdout: opts.emitContractStdout === true,
        });
        state.tuiApp = app;
        state.tuiUnsubscribe = hub.subscribe(event => {
          try { app.feed(event); } catch {}
        });
        return { attached: true, mode: app.mode };
      } catch (error) {
        if (logger?.warn) logger.warn(`tui attach failed: ${error.message}`);
        return null;
      }
    },
    detach() {
      try { state.tuiUnsubscribe?.(); } catch {}
      try { state.tuiApp?.close?.(); } catch {}
      state.tuiApp = null;
      state.tuiUnsubscribe = null;
    },
  };
}

async function renderFinal(result, opts, io, system) {
  const jPayload = result.contract?.canonical === true ? result.contract.j : result.contract;
  if (opts.emitContractStdout && jPayload && !result.contract?.error) {
    process.stdout.write(`${JSON.stringify(jPayload)}\n`);
    return;
  }
  if (!system.state.tuiApp) {
    await renderPlain(result.events ?? [], io, system);
  }
  if (opts.json && result) {
    process.stdout.write(`${JSON.stringify({
      run_id: result.run_id,
      terminal_reason: result.terminal_reason,
      exit_code: result.exit_code,
      transcript_path: result.transcript_path,
      event_count: result.event_count,
      teardown: result.teardown,
    })}\n`);
    return;
  }
  io.err.write('run ' + (result?.run_id ?? '?') + ' ended: ' + result?.terminal_reason + ' exit_code=' + (result?.exit_code ?? '') + ' events=' + (result?.event_count ?? 0) + '\n');
}

async function renderPlain(events, io, system) {
  try {
    if (!system?.state) return;
    const cache = system.renderCache ??= {};
    let resolved = cache.tui;
    if (resolved === undefined) {
      resolved = await resolveShardModule({ shard: 'tui', wantedExports: ['renderPlainStream'] }).catch(() => null);
      cache.tui = resolved ?? false;
      resolved = cache.tui;
    }
    if (!resolved) return;
    const { lines } = resolved.module.renderPlainStream(events, { verbose: true });
    for (const line of lines) io.err.write(`${line}\n`);
  } catch {}
}

function defaultIo() {
  const stdin = process.stdin;
  const isTTY = Boolean(stdin.isTTY);
  return {
    isTTY,
    out: process.stdout,
    err: process.stderr,
    readLine: (prompt) => readLineFromTty(prompt),
    readStdin: () => taskFromStdinSync(stdin),
  };
}

export { makeSystem };
