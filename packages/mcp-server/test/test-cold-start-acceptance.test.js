// The acceptance test for this round of work: "a machine starts cold, the user opens
// only an AI client, and the first tool call works with no manual step".
//
// What can be proven without contacting Airtable: after a cold start with nothing but
// SAVED credentials, the server has a daemon and that daemon has the credentials. So:
//   - a temp home holding credentials in the machine's REAL secret store (DPAPI on
//     Windows, Keychain on macOS, Secret Service on Linux), under that home's own key;
//   - the stdio server started with only AIRTABLE_USER_MCP_HOME and AIRTABLE_AUTH_MODE
//     (no other AIRTABLE_* variable, no daemon running, no editor);
//   - initialize, then manage_daemon action="doctor" (no probe: nothing is sent to Airtable).
// Where the secret store does not exist (a Linux runner without Secret Service) the same
// cold start must instead report the credentials as missing, with the exact fix text.
//
// Real processes, a temp home, no network. Everything this file starts is stopped and
// everything it stored is deleted, also when a test fails.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { stopDaemon } from '../src/daemon/launcher.js';
import { deleteSecureCredentials, describeSecureStore, secureStoreKey, writeSecureCredentials } from '../src/secure-store.js';
import { scrubbedEnv } from './scrub-env.js';
import { keepEventLoopAlive } from './keep-alive.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

keepEventLoopAlive();

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const EMAIL = 'user@example.test';
const PASSWORD = 'not-a-real-password';
const CREDENTIALS_FIX =
  'Save them once with "npx airtable-user-mcp credentials set", or turn on "Keep credentials for the daemon" in the Airtable Formula extension\'s settings, or open the editor so it can deliver them to the daemon.';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const lockPidOf = (home) => {
  try { return JSON.parse(readFileSync(join(home, 'daemon.lock'), 'utf8')).pid ?? null; } catch { return null; }
};
async function waitFor(cond, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await sleep(100);
  }
  return cond();
}

/** Spawn the stdio entry with a scrubbed environment and speak newline-delimited JSON-RPC to it. */
function startClient(home) {
  const env = scrubbedEnv({ AIRTABLE_USER_MCP_HOME: home, AIRTABLE_AUTH_MODE: 'direct-login' });
  const child = spawn(process.execPath, [ENTRY], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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
  const request = (method, params = {}, timeoutMs = 60_000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`no answer to ${method} within ${timeoutMs}ms. stderr: ${stderr.slice(-500)}`));
    }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const initialize = async () => {
    const res = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cold-start', version: '0' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
    return res;
  };
  return { child, request, initialize, stderr: () => stderr };
}

describe('cold start with only saved credentials: the first call finds a daemon that has them', () => {
  let home;
  let storeAvailable = false;
  let storeReason = null;
  let stored = false;
  const children = [];

  before(async () => {
    home = mkdtempSync(join(tmpdir(), 'atmcp-cold-'));
    assert.notEqual(secureStoreKey(home), 'default', 'the test home must never share the real account');
    const store = await describeSecureStore({ configDir: home });
    storeAvailable = store.available === true;
    storeReason = store.reason;
    if (process.platform === 'win32') assert.ok(storeAvailable, `DPAPI must be available on Windows: ${store.reason}`);
    if (storeAvailable) {
      await writeSecureCredentials({ authMode: 'direct-login', email: EMAIL, password: PASSWORD }, { configDir: home });
      stored = true;
    }
  });

  after(async () => {
    let failure;
    for (const child of children) { try { child.kill(); } catch { /* already gone */ } }
    await waitFor(() => children.every((c) => c.exitCode !== null || c.signalCode !== null), 5_000);
    // A daemon that is still starting has not written its lock yet.
    if (existsSync(join(home, 'daemon-spawn.log'))) await waitFor(() => lockPidOf(home) !== null, 5_000);
    try { await stopDaemon({ configDir: home, force: true, waitTimeoutMs: 5_000 }); } catch { /* best-effort */ }
    const pid = lockPidOf(home);
    if (alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
    await waitFor(() => !alive(pid), 3_000);
    // Never swallowed: a failed delete would leave a real item in the machine's secret store.
    if (stored || storeAvailable) {
      try { await deleteSecureCredentials({ configDir: home }); } catch (e) { failure = e; }
    }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold a handle briefly */ }
    if (failure) throw failure;
  });

  it('doctor on a cold start: a daemon, its entry, no stop marker, credentials from the secret store, nothing sent', { timeout: 120_000 }, async (t) => {
    assert.equal(existsSync(join(home, 'daemon.lock')), false, 'cold: no daemon yet');
    const client = startClient(home);
    children.push(client.child);

    const init = await client.initialize();
    assert.ok(init.result, `initialize must be answered, got ${JSON.stringify(init)}. stderr: ${client.stderr().slice(-400)}`);

    const res = await client.request('tools/call', { name: 'manage_daemon', arguments: { action: 'doctor' } });
    const text = (res.result?.content ?? []).map((c) => c.text).join('\n');
    assert.ok(!res.result?.isError, `doctor answered an error: ${text.slice(0, 500)}. stderr: ${client.stderr().slice(-400)}`);
    const out = JSON.parse(text);
    const byId = Object.fromEntries(out.checks.map((c) => [c.id, c]));
    t.diagnostic(`path: ${storeAvailable ? `real secret store EXERCISED on ${process.platform}` : `secret store NOT available (${storeReason}); asserted the missing-credentials report`}`);
    t.diagnostic(`doctor: ${JSON.stringify(out)}`);

    assert.equal(byId.daemon.status, 'pass', `the client must have started a daemon by itself: ${JSON.stringify(byId.daemon)}. stderr: ${client.stderr().slice(-400)}`);
    assert.ok(alive(lockPidOf(home)), 'daemon.lock names a live daemon');
    assert.notEqual(lockPidOf(home), client.child.pid, 'the daemon is not the stdio process');
    assert.equal(byId['spawn-entry'].status, 'pass', JSON.stringify(byId['spawn-entry']));
    assert.equal(byId['stop-sentinel'].status, 'pass', JSON.stringify(byId['stop-sentinel']));
    // Nothing was sent to Airtable: the session is reported as not tested.
    assert.equal(byId.session.status, 'skip', JSON.stringify(byId.session));
    assert.match(byId.session.detail, /Not tested\./);

    if (storeAvailable) {
      assert.equal(byId.credentials.status, 'pass', JSON.stringify(byId.credentials));
      assert.match(byId.credentials.detail, /operating system's secret store/);
      // Nothing was tested against Airtable, so it must not read as "all passed".
      assert.match(out.summary, /^No problems found\. .*Not tested: .*Airtable session/, out.summary);
    } else {
      assert.equal(byId.credentials.status, 'fail', JSON.stringify(byId.credentials));
      assert.ok(byId.credentials.fix.includes(CREDENTIALS_FIX), byId.credentials.fix);
    }

    // No check carries a credential, and the answer carries no bearer token.
    assert.ok(!text.includes(PASSWORD), 'the password reached the doctor answer');
    assert.ok(!text.includes(EMAIL), 'the email reached the doctor answer');
    assert.ok(!/bearerToken/i.test(text));
  });
});
