import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { ensureDaemon, getDaemonStatus, stopDaemon } from '../src/daemon/launcher.js';
import { writeStopSentinel } from '../src/daemon/stop-sentinel.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

// Real processes: the stdio entry point (src/index.js) against real detached
// daemons. Each test has its own temp home; the real ~/.airtable-user-mcp is never
// touched. No credentials, no network: initialize and tools/list never reach Airtable.

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const TEST_TIMEOUT = 60_000;

const homes = [];
const children = [];
// Work a test starts in the background (a second party spawning a daemon): the cleanup
// settles it BEFORE looking for daemons to stop, so a spawn still in progress when the
// test ended cannot be left behind.
const background = [];

function newHome() {
  const home = mkdtempSync(join(tmpdir(), 'atmcp-attach-'));
  homes.push(home);
  return home;
}

function lockPidOf(home) {
  try {
    return JSON.parse(readFileSync(join(home, 'daemon.lock'), 'utf8')).pid ?? null;
  } catch {
    return null;
  }
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/**
 * An environment with EVERY AIRTABLE_* variable removed except the ones the test sets:
 * an inherited AIRTABLE_PROFILE_DIR, AIRTABLE_AUTH_MODE or credential of whoever runs
 * the tests must never reach a process the test starts.
 */
function cleanEnv(set = {}, base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!k.toUpperCase().startsWith('AIRTABLE_')) env[k] = v;
  return { ...env, ...set };
}

/** Run fn with process.env cleaned the same way, for code that spawns from THIS process (ensureDaemon). */
async function withCleanProcessEnv(set, fn) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('AIRTABLE_')) delete process.env[k];
  Object.assign(process.env, set);
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('AIRTABLE_')) delete process.env[k];
    for (const [k, v] of Object.entries(saved)) if (k.toUpperCase().startsWith('AIRTABLE_')) process.env[k] = v;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(100);
  }
  return cond();
}

/** Spawn the stdio entry and speak newline-delimited JSON-RPC to it. */
function startClient(home, extraEnv = {}) {
  const env = cleanEnv({ AIRTABLE_USER_MCP_HOME: home, ...extraEnv });
  const child = spawn(process.execPath, [ENTRY], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  children.push(child);

  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const messages = [];
  // 'close' (not 'exit'): fires after stdout has been fully read.
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    messages.push(msg);
    const waiter = pending.get(msg.id);
    if (waiter) { pending.delete(msg.id); waiter(msg); }
  });

  let nextId = 1;
  const request = (method, params = {}, timeoutMs = 45_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`no answer to ${method} within ${timeoutMs}ms. stderr: ${stderr.slice(-500)}`));
    }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params = {}) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  const initialize = async () => {
    const res = await request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'attach-test', version: '0' },
    });
    notify('notifications/initialized');
    return res;
  };

  return { child, request, initialize, stderr: () => stderr, messages, closed };
}

describe('stdio entry heals itself around the shared daemon', () => {
  afterEach(async () => {
    // Stop what this test started, whether it passed or not.
    await Promise.allSettled(background.splice(0));
    const mine = children.splice(0);
    for (const child of mine) {
      try { child.kill(); } catch { /* already gone */ }
    }
    await waitFor(() => mine.every((c) => c.exitCode !== null || c.signalCode !== null), 5_000);
    for (const home of homes.splice(0)) {
      // A daemon that is still starting has not written its lock yet and would
      // survive a single look. daemon-spawn.log exists once a spawn was attempted.
      if (existsSync(join(home, 'daemon-spawn.log'))) await waitFor(() => lockPidOf(home) !== null, 5_000);
      try { await stopDaemon({ configDir: home, force: true, waitTimeoutMs: 5_000 }); } catch { /* best-effort */ }
      const pid = lockPidOf(home);
      if (alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
      await waitFor(() => !alive(pid), 3_000);
      try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold a handle briefly */ }
    }
  });

  it('cold start: no lockfile, no opt-out -> a daemon is started and the client is proxied to it', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    assert.equal(existsSync(join(home, 'daemon.lock')), false);
    const client = startClient(home);

    const init = await client.initialize();
    assert.ok(init.result, `initialize must be answered, got ${JSON.stringify(init)}`);

    const daemonPid = lockPidOf(home);
    assert.ok(daemonPid, 'daemon.lock must exist now');
    assert.ok(alive(daemonPid), 'the lockfile must name a live pid');
    assert.notEqual(daemonPid, client.child.pid, 'the daemon is a different process than the stdio child');

    const list = await client.request('tools/list');
    assert.ok(Array.isArray(list.result?.tools) && list.result.tools.length > 0, `tools/list must return tools, got ${JSON.stringify(list).slice(0, 300)}`);
  });

  it('opt-out: AIRTABLE_NO_DAEMON=1 serves in-process and creates no lockfile', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    const client = startClient(home, { AIRTABLE_NO_DAEMON: '1' });
    const init = await client.initialize();
    assert.ok(init.result, 'initialize must be answered');
    assert.equal(existsSync(join(home, 'daemon.lock')), false);
  });

  it('daemon killed under an attached client: the next request still gets a result from a new daemon', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    const client = startClient(home);
    await client.initialize();
    const first = lockPidOf(home);
    // The client's stderr says why when it is NOT attached (it then serves in-process).
    assert.ok(first && alive(first), `the client must be attached to a live daemon before the test kills it (lock pid ${first}); client stderr: ${client.stderr().slice(-600)}`);

    process.kill(first); // immediate on Windows; the lockfile stays behind
    const deadline = Date.now() + 10_000;
    while (alive(first) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));

    const list = await client.request('tools/list');
    assert.ok(list.result, `expected a result, got ${JSON.stringify(list).slice(0, 300)}`);
    assert.equal(list.error, undefined);
    assert.equal(client.child.exitCode, null, 'the stdio child must still be alive');

    const second = lockPidOf(home);
    assert.ok(second && alive(second), 'the lockfile must name a live daemon');
    assert.notEqual(second, first, 'a different daemon');
  });

  it('daemon killed while someone else restarts it: the client waits for that daemon instead of spawning its own', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    const client = startClient(home);
    await client.initialize();
    const first = lockPidOf(home);
    // The client's stderr says why when it is NOT attached (it then serves in-process).
    assert.ok(first && alive(first), `the client must be attached to a live daemon before the test kills it (lock pid ${first}); client stderr: ${client.stderr().slice(-600)}`);

    process.kill(first);
    // The "extension": brings its own daemon up almost at once (a daemon takes 1-3 s to
    // be healthy and must be inside the client's 5 s courtesy wait, which a slow runner
    // makes tight; starting early keeps the margin).
    const restarted = sleep(500).then(() => withCleanProcessEnv({}, () => ensureDaemon({ configDir: home, startTimeoutMs: 30_000 })));
    // Never an unhandled rejection if the request below fails first; the outcome is
    // still asserted afterwards, and the cleanup settles it before stopping daemons.
    const outcome = restarted.then((conn) => ({ conn }), (error) => ({ error }));
    background.push(outcome);
    const list = await client.request('tools/list');
    const { conn: theirs, error: restartError } = await outcome;
    assert.equal(restartError, undefined, `the other party's daemon did not start: ${restartError?.message}`);
    assert.ok(list.result, `expected a result, got ${JSON.stringify(list).slice(0, 300)}`);
    assert.equal(lockPidOf(home), theirs.pid, 'the daemon the client talks to is the one the other party started, not a second one');
    assert.notEqual(theirs.pid, first);
  });

  it('stopped on purpose: serves in-process, starts no daemon, and says why', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    writeStopSentinel({ configDir: home, by: 'test' });
    const client = startClient(home);
    const init = await client.initialize();
    assert.ok(init.result, 'initialize must be answered in-process');
    assert.equal(existsSync(join(home, 'daemon.lock')), false, 'no daemon may be started over a deliberate stop');
    assert.match(client.stderr(), /stopped on purpose/);
  });

  it('stdin half-closed right after the requests: both replies still arrive and the process exits 0', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    const client = startClient(home);
    const lines = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'attach-test', version: '0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n';
    client.child.stdin.end(lines); // what `printf ... | node src/index.js` does

    const exit = await Promise.race([client.closed, sleep(55_000).then(() => 'timeout')]);
    assert.notEqual(exit, 'timeout', `the process did not exit. stderr: ${client.stderr().slice(-500)}`);
    assert.equal(exit.code, 0, `stderr: ${client.stderr().slice(-500)}`);
    const byId = (id) => client.messages.find((m) => m.id === id);
    assert.ok(byId(1)?.result, 'initialize reply lost');
    assert.ok(Array.isArray(byId(2)?.result?.tools) && byId(2).result.tools.length > 0, 'tools/list reply lost');
  });

  it('three clients starting at once on one empty home: every client is served, one daemon.lock names a live pid, and no daemon.lock reappears after the stop', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    const clients = [startClient(home), startClient(home), startClient(home)];
    const report = () => clients.map((c, i) => `client ${i} stderr: ${c.stderr().slice(-400)}`).join('\n') +
      `\nlock: ${(() => { try { const l = JSON.parse(readFileSync(join(home, 'daemon.lock'), 'utf8')); delete l.bearerToken; return JSON.stringify(l); } catch { return 'none'; } })()}` +
      `\nspawn log: ${(() => { try { return readFileSync(join(home, 'daemon-spawn.log'), 'utf8').slice(-600); } catch { return 'none'; } })()}`;

    try {
      const inits = await Promise.all(clients.map((c) => c.initialize()));
      inits.forEach((r, i) => assert.ok(r.result, `client ${i} initialize: ${JSON.stringify(r)}`));
      const lists = await Promise.all(clients.map((c) => c.request('tools/list')));
      lists.forEach((r, i) => assert.ok(Array.isArray(r.result?.tools) && r.result.tools.length > 0, `client ${i} tools/list: ${JSON.stringify(r).slice(0, 200)}`));
      const pid = lockPidOf(home);
      assert.ok(pid && alive(pid), 'exactly one daemon.lock, naming a live pid');
      assert.ok(!clients.some((c) => c.child.pid === pid));

      await sleep(3_000); // let any losing daemon finish bowing out or fighting
      assert.equal(lockPidOf(home), pid, 'the lock must still name the same daemon');

      // Stop THE daemon and the clients; anything still serving would rewrite the
      // lock or still hold the port.
      await stopDaemon({ configDir: home, waitTimeoutMs: 10_000 });
      clients.forEach((c) => c.child.kill());
      await Promise.all(clients.map((c) => c.closed));
      await sleep(3_000);
      const status = await getDaemonStatus({ configDir: home });
      assert.equal(status.running, false, 'a second daemon survived');
      assert.equal(existsSync(join(home, 'daemon.lock')), false, 'a daemon.lock reappeared');
    } catch (err) {
      err.message += '\n--- diagnostics ---\n' + report();
      throw err;
    }
  });

  const callListTables = (client) => client.request('tools/call', { name: 'list_tables', arguments: { appId: 'appAAAAAAAAAAAAAA' } }, 55_000);
  const textOf = (res) => (res.result?.content ?? []).map((c) => c.text).join('\n');

  it('in-process call missing credentials, daemon stopped on purpose: the error leads with who stopped it and when', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    writeStopSentinel({ configDir: home, by: 'test' });
    const client = startClient(home, { AIRTABLE_AUTH_MODE: 'direct-login' });
    await client.initialize();
    const res = await callListTables(client);
    const text = textOf(res);
    // The real reason leads, with who and when; the long missing-credentials advice is gone
    // (following it would start a daemon a person stopped).
    assert.match(text, /^Error in list_tables: the shared daemon was stopped on purpose \(by: test, at \d{4}-\d\d-\d\dT[\d:.]+Z\)\. Ask the user before starting it again\. To start it: manage_daemon with action="start" \(needs the "daemon" tool category\), the Start button in the editor's Airtable dashboard, or `npx airtable-user-mcp daemon start`\. \(This server found no credentials of its own either\.\)$/, JSON.stringify(res).slice(0, 500) + ' stderr: ' + client.stderr().slice(-300));
    assert.doesNotMatch(text, /DIRECT_LOGIN_CREDENTIALS_MISSING|Tried the shared daemon instead/);
    assert.equal(existsSync(join(home, 'daemon.lock')), false);
  });

  it('in-process call missing credentials, daemon running: the call is served by the daemon', { timeout: TEST_TIMEOUT }, async () => {
    const home = newHome();
    // In-process first (deliberate stop on file), then a daemon appears beside it.
    writeStopSentinel({ configDir: home, by: 'test' });
    const client = startClient(home, { AIRTABLE_AUTH_MODE: 'direct-login' });
    await client.initialize();

    // The daemon runs in byo mode so its answer is distinguishable from the
    // in-process one (direct-login) without any network call.
    await withCleanProcessEnv({ AIRTABLE_AUTH_MODE: 'byo' }, () => ensureDaemon({ configDir: home, startTimeoutMs: 30_000 }));

    const res = await callListTables(client);
    const text = textOf(res);
    assert.match(text, /BYO_CREDENTIALS_MISSING/, `expected the daemon's answer, got: ${text.slice(0, 300)}`);
    assert.doesNotMatch(text, /Tried the shared daemon instead/);
  });
});
