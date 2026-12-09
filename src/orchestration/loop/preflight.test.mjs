import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import {
  computeWorkerPort, requiredPorts, probePort, diagnosePortOwner, preflightRun, PreflightError,
} from './preflight.mjs';

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => resolve(server));
  });
}

test('worker hashport formula is 20000 + first-8-hex % 20000 (looped to registry semantics)', () => {
  const computed = computeWorkerPort('/home/uday/work/axplusb');
  assert.ok(computed >= 20000 && computed < 40000);
  const expected = 20000 + (Number.parseInt(
    crypto.createHash('sha256').update('/home/uday/work/axplusb').digest('hex').slice(0, 8), 16) % 20000);
  assert.equal(computed, expected);
});

test('probePort reports busy ports', async () => {
  const server = await listen(0);
  const port = server.address().port;
  try {
    const busy = await probePort(port);
    assert.equal(busy.free, false);
    assert.equal(busy.errorCode, 'EADDRINUSE');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('preflightRun passes when all ports are free and forwards evidence', async () => {
  const free1 = await listen(0);
  const free2 = await listen(0);
  const free3 = await listen(0);
  const ports = [free1, free2, free3].map(s => s.address().port);
  await Promise.all([free1, free2, free3].map(s => new Promise(resolve => s.close(resolve))));
  const [portA, portB, portC] = ports;
  const result = await preflightRun({
    projectRoot: '/tmp/preflight-project-x',
    orchestratorPort: portA,
    opensandboxPort: portB,
    workerPort: portC,
  });
  assert.equal(result.ok, true);
  assert.equal(result.checks.length, 3);
  assert.ok(result.checks.every(check => check.free));
});

test('preflightRun remediates orphaned serve processes and fails fast with diagnosis (AC-B4)', async () => {
  const busy = await listen(0);
  const busyPort = busy.address().port;
  const freeProbe1 = await listen(0);
  const freeProbe2 = await listen(0);
  const freePort1 = freeProbe1.address().port;
  const freePort2 = freeProbe2.address().port;
  await Promise.all([freeProbe1, freeProbe2].map(s => new Promise(resolve => s.close(resolve))));

  const killedPids = [];
  const fakeExec = async (file, args) => {
    if (file === 'lsof') {
      return { stdout: `p4242\ncnode /home/u/.bahulam/bahulam serve --agent worker --port ${busyPort}\n` };
    }
    if (file === 'kill') {
      killedPids.push(Number(args[0]));
      return { stdout: '' };
    }
    if (file === 'cat') {
      if (args[0] === '/proc/4242/environ') return { stdout: 'PATH=/usr/bin\0BAHULAM_RUN_ID=run-orphan-7\0' };
      if (args[0] === '/proc/4242/cmdline') return { stdout: 'node\u0000serve\u0000--agent\u0000worker\u0000' };
      return { stdout: '' };
    }
    throw new Error(`unexpected exec ${file} ${args.join(' ')}`);
  };

  try {
    await preflightRun({
      projectRoot: '/tmp/preflight-project-y',
      orchestratorPort: busyPort,
      opensandboxPort: freePort1,
      workerPort: freePort2,
      autoRemediateOrphans: true,
      exec: fakeExec,
    });
    assert.fail('preflight should fail fast on orphan remediation');
  } catch (error) {
    assert.ok(error instanceof PreflightError);
    assert.equal(killedPids.length, 1);
    assert.equal(killedPids[0], 4242);
    assert.equal(error.diagnosis.remediation.killed, 1);
    assert.equal(error.diagnosis.orphans[0].attributedRunId, 'run-orphan-7');
    assert.equal(error.diagnosis.orphans[0].portFreeAfterKill, false);
  } finally {
    await new Promise(resolve => busy.close(resolve));
  }
});

test('preflightRun fails fast with diagnosis when a port is busy by a non-orphan', async () => {
  const busy = await listen(0);
  const busyPort = busy.address().port;
  const free1 = await listen(0);
  const free2 = await listen(0);
  const freePort1 = free1.address().port;
  const freePort2 = free2.address().port;
  await Promise.all([free1, free2].map(s => new Promise(resolve => s.close(resolve))));
  const fakeExec = async (file) => {
    if (file === 'lsof') return { stdout: `p777\ncuntracked-other-process\n` };
    if (file === 'cat') return { stdout: '' };
    if (file === 'kill') throw new Error('kill must not be called');
    throw new Error(`unexpected exec ${file}`);
  };
  try {
    await preflightRun({
      projectRoot: '/tmp/preflight-project-z',
      orchestratorPort: busyPort,
      opensandboxPort: freePort1,
      workerPort: freePort2,
      exec: fakeExec,
    });
    assert.fail('should fail fast');
  } catch (error) {
    assert.ok(error instanceof PreflightError);
    assert.equal(error.diagnosis.busy.length, 1);
    assert.equal(error.diagnosis.orphans.length, 0);
  } finally {
    await new Promise(resolve => busy.close(resolve));
  }
});

test('requiredPorts covers 8777 / worker hashport / loopback 8090 defaults', () => {
  const ports = requiredPorts({ projectRoot: '/tmp/x' });
  assert.deepEqual(ports.map(p => p.role), ['orchestrator', 'worker', 'opensandbox']);
  assert.equal(ports[0].port, 8777);
  assert.equal(ports[2].port, 8090);
  assert.ok(ports.every(p => p.host === '127.0.0.1'));
});

test('diagnosePortOwner returns attributed pid/port/run-id', async () => {
  const findings = await diagnosePortOwner(12345, {
    exec: async (file, args) => {
      if (file === 'lsof') return { stdout: `p9988\ncnode main.mjs serve\n` };
      if (file === 'cat' && args[0] === '/proc/9988/environ') return { stdout: 'A=1\0BAHULAM_RUN_ID=run-attributed-1\0' };
      if (file === 'cat' && args[0] === '/proc/9988/cmdline') return { stdout: 'node\u0000main.mjs\u0000serve\u0000' };
      throw new Error('unexpected');
    },
  });
  assert.equal(findings.pid, 9988);
  assert.equal(findings.runId, 'run-attributed-1');
  assert.ok(findings.command.includes('serve'));
});