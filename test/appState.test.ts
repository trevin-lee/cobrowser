import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readAppState, startedAt } from '../src/app/AppClient';

// This test process plays the app: its pid is alive, and it started a moment ago.
function stateDir(written: Date): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobrowser-state-'));
  const file = path.join(dir, 'app.json');
  fs.writeFileSync(file, JSON.stringify({ wsPort: 1, token: 't', pid: process.pid, version: '0.9.37', build: '', webauthn: false }));
  fs.utimesSync(file, written, written);
  return dir;
}

test("a process's start is read, and comes before now", () => {
  const t = startedAt(process.pid);
  assert.ok(t > 0 && t <= Date.now(), String(t));
});

test('the state file of a running app is read', (t) => {
  const dir = stateDir(new Date());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.COBROWSER_STATE_DIR = dir;
  try {
    assert.equal(readAppState()?.pid, process.pid);
  } finally {
    delete process.env.COBROWSER_STATE_DIR;
  }
});

test('a file left from before a restart is stale, though another process now has its pid', (t) => {
  const dir = stateDir(new Date(Date.now() - 7 * 24 * 3600 * 1000)); // written a week before this pid began
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.COBROWSER_STATE_DIR = dir;
  try {
    assert.equal(readAppState(), undefined);
  } finally {
    delete process.env.COBROWSER_STATE_DIR;
  }
});
