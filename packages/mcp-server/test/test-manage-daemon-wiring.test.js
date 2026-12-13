import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { scrubbedEnv } from './scrub-env.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

// The REAL manage_daemon handler of the stdio server (src/index.js): the wiring that hands `auth` and the
// pointer-file reader to manageDaemon, which every unit test of manage.js replaces with its own fakes.
//
// Nothing here reaches Airtable or an OS secret store: `status` reads only this process's memory, the lockfile
// and small files in the temp home (the pointer `session-cache.json` through readSessionCacheInfo: one lstat and
// one descriptor read, never the secret store, never the session), and the server runs with AIRTABLE_NO_DAEMON=1
// so it starts no daemon. The home is a temp directory; the real ~/.airtable-user-mcp is never touched.

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));

let home;
let child;
afterEach(() => {
  try { child?.kill(); } catch { /* gone */ }
  child = null;
  if (home) try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold a handle briefly */ }
  home = null;
});

function startServer(env) {
  child = spawn(process.execPath, [ENTRY], { env: scrubbedEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter(msg); }
  });
  let nextId = 1;
  const request = (method, params = {}, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`no answer to ${method} in ${timeoutMs} ms; stderr: ${stderr.slice(-400)}`)); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { request, stderr: () => stderr, notify: (method) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`) };
}

async function status(env, pointer) {
  home = mkdtempSync(join(tmpdir(), 'atmcp-wiring-'));
  if (pointer !== undefined) writeFileSync(join(home, 'session-cache.json'), pointer, { mode: 0o600 });
  const server = startServer({
    AIRTABLE_USER_MCP_HOME: home,
    AIRTABLE_NO_DAEMON: '1',
    AIRTABLE_AUTH_MODE: 'direct-login',
    ...env,
  });
  await server.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'wiring-test', version: '0' } });
  server.notify('notifications/initialized');
  const reply = await server.request('tools/call', { name: 'manage_daemon', arguments: { action: 'status' } });
  assert.ok(!reply.error, JSON.stringify(reply.error));
  return JSON.parse(reply.result.content[0].text);
}

describe('manage_daemon status through the real stdio handler', () => {
  it('session.sessionCache has the mode of the switch and the backend and savedAt of the pointer file', async () => {
    const savedAt = '2026-12-13T09:00:00.000Z';
    const out = await status(
      { AIRTABLE_SESSION_CACHE: 'secret-store' },
      JSON.stringify({ v: 1, backend: 'secret-store', savedAt }),
    );
    const sc = out.session.sessionCache;
    assert.ok(sc, `session.sessionCache is missing: ${JSON.stringify(out.session)}`);
    assert.equal(sc.mode, 'secret-store');
    assert.equal(sc.state, 'none');
    assert.equal(sc.backend, 'secret-store');
    assert.equal(sc.savedAt, savedAt);
    assert.equal(sc.reason, null);
    assert.ok(!JSON.stringify(sc).includes(home), 'no path in the field');
  });

  it('the switch off with a pointer left over: the leftover note, through the same wiring', async () => {
    const out = await status({}, JSON.stringify({ v: 1, backend: 'secret-store', savedAt: '2026-12-13T09:00:00.000Z' }));
    const sc = out.session.sessionCache;
    assert.equal(sc.mode, 'off');
    assert.equal(sc.backend, 'secret-store');
    assert.match(sc.note, /still on this machine/);
  });

  it('browser mode: the field is null', async () => {
    const out = await status({ AIRTABLE_AUTH_MODE: 'browser', AIRTABLE_SESSION_CACHE: 'secret-store' }, JSON.stringify({ v: 1, backend: 'secret-store', savedAt: '2026-12-13T09:00:00.000Z' }));
    assert.equal(out.session.sessionCache, null);
  });
});
