import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workbenchRepoVerb } from './workbench-dispatch.mjs';
import { defaultWorkstationConfig, writeWorkstationConfig } from '../../factory/workstation-config.mjs';

// AC-16 (CODE-repo-dispatch regression): the cli-loop verb dispatch must pass
// the RAW argv array into handleWorkbenchRepoCommand(argv, io). Passing the
// parsed options object made `[...argv]` throw "argv is not iterable".

let tmpHome;

function captureIo() {
  const out = [];
  const err = [];
  return {
    out: { write: (s) => { out.push(String(s)); } },
    err: { write: (s) => { err.push(String(s)); } },
    outText: () => out.join(''),
    errText: () => err.join(''),
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dispatch-'));
  process.env.BAHULAM_HOME = tmpHome;
  writeWorkstationConfig({ ...defaultWorkstationConfig(), control_plane: { enabled: false } });
});

afterEach(() => {
  delete process.env.BAHULAM_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test('workbench repo list dispatches the argv array (no "argv is not iterable") and exits 0', async () => {
  const io = captureIo();
  const code = await workbenchRepoVerb(['list'], io);
  assert.equal(code, 0);
  assert.ok(!io.errText().includes('not iterable'), `unexpected stderr: ${io.errText()}`);
  assert.ok(io.outText().includes('(no registered agents)'), `unexpected stdout: ${io.outText()}`);
});

test('workbench repo add round-trips through the argv array and registers a row', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-root-'));
  const addIo = captureIo();
  const addCode = await workbenchRepoVerb(
    ['add', '--root', root, '--root-kind', 'documentation', '--access', 'read-only'],
    addIo,
  );
  assert.equal(addCode, 0);
  assert.ok(!addIo.errText().includes('not iterable'), addIo.errText());

  const listIo = captureIo();
  assert.equal(await workbenchRepoVerb(['list'], listIo), 0);
  assert.ok(listIo.outText().includes('documentation'), listIo.outText());
  assert.ok(listIo.outText().includes('read-only'), listIo.outText());
});
