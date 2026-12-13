// GET /daemon/health: the one field `sessionCache`, the mode string ('off' | 'secret-store' | 'file')
// this daemon parses from its environment. What the tests assert: the value follows the environment at the
// time of the call (unknown values count as off), and answering health calls NO function of the session
// cache's secret-store slot and NO file-system function of the session-cache module (both are replaced by
// recording traps). They cannot see a file read made by some other module; health must stay memory-only
// (it is polled constantly), and this pins the part that belongs to this feature.

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import { startDaemonServer } from '../src/daemon/server.js';
import { resetSessionCacheForTest } from '../src/session-cache.js';
import { createFakeSessionStore } from './fake-session-store.js';
import { keepEventLoopAlive } from './keep-alive.js';

keepEventLoopAlive();

let dir;
let server;
let saved;
let fake;

before(async () => {
  dir = join(tmpdir(), `test-airtable-health-session-cache-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  server = await startDaemonServer({ port: 0, configDir: dir });
});
after(async () => {
  await server?.stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  saved = process.env.AIRTABLE_SESSION_CACHE;
  delete process.env.AIRTABLE_SESSION_CACHE;
  fake = createFakeSessionStore();
  resetSessionCacheForTest(fake.deps);
});
afterEach(() => {
  if (saved === undefined) delete process.env.AIRTABLE_SESSION_CACHE; else process.env.AIRTABLE_SESSION_CACHE = saved;
  resetSessionCacheForTest();
});

const health = async () => {
  const response = await fetch(`http://127.0.0.1:${server.port}/daemon/health`, { headers: { Authorization: `Bearer ${server.bearerToken}` } });
  assert.equal(response.status, 200);
  return response.json();
};

describe('/daemon/health: sessionCache', () => {
  it('is "off" when the variable is unset', async () => {
    assert.equal((await health()).sessionCache, 'off');
  });

  for (const [value, expected] of [
    ['off', 'off'], ['0', 'off'], ['', 'off'], ['secret-store', 'secret-store'], ['ON', 'secret-store'],
    ['1', 'secret-store'], [' File ', 'file'], ['file', 'file'], ['nonsense', 'off'],
  ]) {
    it(`AIRTABLE_SESSION_CACHE=${JSON.stringify(value)} reports ${expected}`, async () => {
      process.env.AIRTABLE_SESSION_CACHE = value;
      assert.equal((await health()).sessionCache, expected);
    });
  }

  it('follows the environment at the time of the call (like authMode and httpClient)', async () => {
    process.env.AIRTABLE_SESSION_CACHE = 'file';
    assert.equal((await health()).sessionCache, 'file');
    delete process.env.AIRTABLE_SESSION_CACHE;
    assert.equal((await health()).sessionCache, 'off');
  });

  it('starts no OS tool and reads no file for it: the store functions and the session cache\'s fs are never called', async () => {
    const touched = [];
    const fsTrap = {};
    for (const n of ['closeSync', 'fstatSync', 'lstatSync', 'mkdirSync', 'openSync', 'readdirSync', 'readSync', 'renameSync', 'rmSync', 'unlinkSync', 'writeSync']) {
      fsTrap[n] = () => { touched.push(n); throw new Error(`health touched ${n}`); };
    }
    resetSessionCacheForTest({ ...fake.deps, fs: fsTrap });
    process.env.AIRTABLE_SESSION_CACHE = 'secret-store';
    await health();
    await health();
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(touched, []);
  });

  it('carries only the mode word: no path, secret or account in the field', async () => {
    process.env.AIRTABLE_SESSION_CACHE = 'file';
    const body = await health();
    assert.match(body.sessionCache, /^(off|secret-store|file)$/);
  });
});
