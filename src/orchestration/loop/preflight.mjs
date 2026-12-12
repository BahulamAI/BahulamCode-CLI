import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { projectHash } from '../../core/paths.mjs';
import { DEFAULTS, isoNow } from './lifecycle.mjs';

const run = promisify(execFile);

export class PreflightError extends Error {
  constructor(message, diagnosis) {
    super(message);
    this.name = 'PreflightError';
    this.diagnosis = diagnosis;
  }
}

export function computeWorkerPort(projectRoot, base = DEFAULTS.workerPortBase, modulo = DEFAULTS.workerPortModulo) {
  const hash = projectHash(projectRoot);
  return base + (Number.parseInt(String(hash).slice(0, 8), 16) % modulo);
}

export function requiredPorts({ projectRoot, orchestratorPort = DEFAULTS.orchestratorPort, workerPort = null }) {
  // Only the ports the run loop itself binds on the host. The workstation
  // opensandbox is a persistent compose service reached over the compose
  // network (opensandbox:8080), NOT a host port the run claims — so it must
  // not be preflight-checked as "free".
  return [
    { role: 'orchestrator', port: orchestratorPort, host: '127.0.0.1' },
    { role: 'worker', port: workerPort ?? computeWorkerPort(projectRoot), host: '127.0.0.1' },
  ];
}

export function probePort(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    server.once('error', (error) => {
      finish({ port, host, free: false, errorCode: error.code || String(error.message || '') });
    });
    server.once('listening', () => {
      server.close(() => finish({ port, host, free: true, errorCode: null }));
    });
    server.listen({ port, host, exclusive: true });
  });
}

export async function diagnosePortOwner(port, { exec = run } = {}) {
  const findings = { pid: null, command: null, runId: null, tool: null };
  const tools = [
    { name: 'lsof', args: ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'pc'] },
    { name: 'ss', args: ['-ltnp', `sport = :${port}`] },
  ];
  for (const tool of tools) {
    try {
      const { stdout } = await exec(tool.name, tool.args, { timeout: 4000 });
      if (!stdout) continue;
      findings.tool = tool.name;
      const parsed = parseListenOutput(tool.name, String(stdout));
      findings.pid = parsed.pid;
      findings.command = parsed.command;
      break;
    } catch {
      continue;
    }
  }
  if (findings.pid) {
    await attachProcessAttribution(findings, exec);
  }
  return findings;
}

function parseListenOutput(tool, text) {
  if (tool === 'lsof') {
    let pid = null;
    let command = null;
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('p')) pid = parseInt(trimmed.slice(1), 10) || pid;
      if (trimmed.startsWith('c')) command = trimmed.slice(1) || command;
    }
    return { pid, command };
  }
  const line = text.split('\n').find(line => line.trim());
  if (!line) return { pid: null, command: null };
  const match = line.match(/pid=(\d+)/);
  const commandMatch = line.match(/users:\(\("([^"]+)"/);
  return { pid: match ? parseInt(match[1], 10) : null, command: commandMatch ? commandMatch[1] : null };
}

async function attachProcessAttribution(findings, exec) {
  try {
    const { stdout: environOut } = await exec('cat', [`/proc/${findings.pid}/environ`], { timeout: 4000 });
    for (const entry of String(environOut).split('\0')) {
      if (entry.startsWith('BAHULAM_RUN_ID=')) findings.runId = entry.slice('BAHULAM_RUN_ID='.length) || null;
    }
  } catch {}
  try {
    const { stdout: cmdOut } = await exec('cat', [`/proc/${findings.pid}/cmdline`], { timeout: 4000 });
    const cmdline = String(cmdOut || '').replace(/\0/g, ' ').trim();
    if (cmdline) findings.command = findings.command || cmdline;
  } catch {}
}

function isServeOrphanCommand(command) {
  const text = String(command || '');
  return /bahulam|bahulam-code/.test(text) && /\bserve\b/.test(text);
}

export async function preflightRun({
  projectRoot,
  orchestratorPort = DEFAULTS.orchestratorPort,
  workerPort = null,
  autoRemediateOrphans = true,
  exec = run,
  logger = null,
}) {
  const checks = [];
  const orphans = [];
  const ports = requiredPorts({ projectRoot, orchestratorPort, workerPort });
  for (const required of ports) {
    const probe = await probePort(required.port, required.host);
    let owner = null;
    if (!probe.free) {
      owner = await diagnosePortOwner(required.port, { exec });
      if (isServeOrphanCommand(owner.command)) {
        const attributedRunId = owner.runId ?? 'unknown';
        if (logger?.warn) {
          logger.warn(`[preflight] orphaned serve diagnosed: pid=${owner.pid} port=${required.port} run_id=${attributedRunId} cmd=${String(owner.command).slice(0, 96)}`);
        }
        orphans.push({ pid: owner.pid, port: required.port, role: required.role, cmd: owner.command, attributedRunId, remediated: false, kill: { ok: false, error: null } });
      }
    }
    checks.push({ role: required.role, port: required.port, host: required.host, free: probe.free, errorCode: probe.errorCode, owner });
  }

  const busy = checks.filter(check => !check.free);
  if (!busy.length) {
    return { ok: true, checks, orphans: [], remediated: 0, at: isoNow() };
  }

  let remediated = 0;
  if (autoRemediateOrphans && orphans.length) {
    for (const orphan of orphans) {
      try {
        await exec('kill', [String(orphan.pid)], { timeout: 4000 });
        orphan.kill.ok = true;
        remediated += 1;
      } catch (error) {
        orphan.kill.error = error.message;
      }
      orphan.remediated = orphan.kill.ok;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    for (const orphan of orphans) {
      const probe = await probePort(orphan.port, '127.0.0.1');
      orphan.portFreeAfterKill = probe.free;
      if (probe.free) {
        const index = busy.findIndex(entry => entry.port === orphan.port);
        if (index >= 0) busy.splice(index, 1);
      }
    }
  }

  const diagnosis = {
    failed_at: isoNow(),
    busy,
    orphans,
    remediation: {
      attempted: autoRemediateOrphans,
      killed: remediated,
      orphanCount: orphans.length,
      portsFreed: orphans.filter(orphan => orphan.portFreeAfterKill).length,
    },
  };

  if (busy.length) {
    throw new PreflightError(
      `Port preflight failed: ${busy.map(entry => `${entry.role}:${entry.port}`).join(', ')} is unavailable.`,
      diagnosis,
    );
  }

  throw new PreflightError(
    `Orphaned serve processes from prior crashed runs were remediated (${remediated} killed); failing fast per AC-B4.`,
    diagnosis,
  );
}