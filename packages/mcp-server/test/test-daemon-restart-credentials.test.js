// The report behind this file: "manage_daemon restart makes the daemon lose the credentials
// that were delivered to it at runtime". Credentials pushed to POST /daemon/auth-credentials
// live in the daemon's memory only; the replacement a restart spawns is a NEW process and used
// to start with nothing, so on a machine with no secret store (headless Linux) the next tool
// call failed with DIRECT_LOGIN_CREDENTIALS_MISSING while `status` looked healthy.
//
// Real processes against a TEMP home: a daemon started through the CLI in direct-login mode, a
// push of FAKE credentials (no `persist`: nothing touches a secret store), then
// manage_daemon action="restart" through /mcp. Nothing here sends anything to airtable.com:
// no tool that logs in is called, and a credential push does not log in by itself.
//
// Everything this file starts is stopped, also when a test fails. It never reads or signals
// anything under the real ~/.airtable-user-mcp.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopDaemon } from '../src/daemon/launcher.js';
import { scrubbedEnv } from './scrub-env.js';
import { keepEventLoopAlive } from './keep-alive.js';
import { useRealPid } from './own-pid.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

// Real pids: this file signals and probes real processes.
useRealPid();
keepEventLoopAlive();

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const EMAIL = 'user@example.invalid';
const PASSWORD = 'fake-password-for-restart-test';
const TOTP = 'FAKETOTPSECRETRESTART';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const readLock = (home) => {
  try { return JSON.parse(readFileSync(join(home, 'daemon.lock'), 'utf8')); } catch { return null; }
};
async function waitFor(cond, ms, stepMs = 100) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await cond()) return true;
    await sleep(stepMs);
  }
  return Boolean(await cond());
}

async function health(record) {
  try {
    const res = await fetch(`http://127.0.0.1:${record.port}/daemon/health`, {
      headers: { Authorization: `Bearer ${record.bearerToken}` },
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

describe('manage_daemon restart keeps credentials that were held in memory', () => {
  let home;
  let first = null;   // the daemon this test starts through the CLI
  let firstStderr = '';

  before(() => {
    home = mkdtempSync(join(tmpdir(), 'atmcp-restart-creds-'));
    // `full` is the only profile that has the daemon category, i.e. action="restart".
    writeFileSync(join(home, 'tools-config.json'), JSON.stringify({ activeProfile: 'full' }), 'utf8');
  });

  after(async () => {
    try { first?.kill(); } catch { /* already gone */ }
    // A replacement that is still starting has not written its lock yet.
    await waitFor(() => readLock(home) !== null || !existsSync(join(home, 'daemon-spawn.log')), 5_000);
    try { await stopDaemon({ configDir: home, force: true, waitTimeoutMs: 5_000 }); } catch { /* best-effort */ }
    const pid = readLock(home)?.pid;
    if (pid && alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
    await waitFor(() => !alive(pid), 3_000);
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold a handle briefly */ }
  });

  it('the replacement daemon reports credentialsInjected: true after a restart through /mcp', { timeout: 120_000 }, async (t) => {
    // 1. A daemon in direct-login mode, started the way a user starts one.
    first = spawn(process.execPath, [ENTRY, 'daemon', 'start'], {
      env: scrubbedEnv({ AIRTABLE_USER_MCP_HOME: home, AIRTABLE_AUTH_MODE: 'direct-login' }),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    first.stderr.on('data', (d) => { firstStderr += d; });
    const up = await waitFor(async () => {
      const lock = readLock(home);
      return lock && (await health(lock))?.ok === true;
    }, 45_000);
    assert.ok(up, `the first daemon must come up. stderr: ${firstStderr.slice(-500)}`);
    const before = readLock(home);

    // 2. Fake credentials, delivered the way the editor (or `credentials set`) delivers them.
    const push = await fetch(`http://127.0.0.1:${before.port}/daemon/auth-credentials`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${before.bearerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ authMode: 'direct-login', email: EMAIL, password: PASSWORD, totpSecret: TOTP }),
    });
    assert.equal(push.status, 200);
    assert.equal((await health(before)).credentialsInjected, true, 'precondition: the daemon holds the pushed credentials');

    // 3. Restart through the tool.
    const call = await fetch(`http://127.0.0.1:${before.port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${before.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'manage_daemon', arguments: { action: 'restart' } } }),
    });
    assert.equal(call.status, 200);
    const reply = JSON.stringify(await call.json());
    assert.match(reply, /restarting/, `the restart must be staged: ${reply.slice(0, 400)}`);
    assert.ok(!reply.includes(PASSWORD) && !reply.includes(TOTP), 'the tool reply must not carry a credential');

    // 4. A NEW process holds the lock and is healthy.
    const replaced = await waitFor(async () => {
      const lock = readLock(home);
      return Boolean(lock && lock.pid !== before.pid && lock.uuid !== before.uuid && (await health(lock))?.ok === true);
    }, 45_000);
    assert.ok(replaced, 'a replacement daemon must take the lock');
    const after = readLock(home);

    // 5. ...and it holds the credentials the old one held (the reported bug: it did not).
    const carried = await waitFor(async () => (await health(after))?.credentialsInjected === true, 30_000, 250);
    const h = await health(after);
    t.diagnostic(`old pid ${before.pid}, new pid ${after.pid}, replacement health: credentialsInjected=${h?.credentialsInjected}`);
    assert.ok(carried, 'the replacement daemon must report credentialsInjected: true; the restart lost the credentials held in memory');

    // 6. The old process leaves on its own (no lingering handle after the hand-over) ...
    const gone = await waitFor(() => !alive(before.pid), 30_000, 250);
    assert.ok(gone, 'the old daemon process must exit by itself once the hand-over is done');

    // ...having said one line about the outcome, with no credential and no token in it.
    const lines = firstStderr.split(/\r?\n/).filter((l) => l.includes('[airtable-mcp]') && /hand/i.test(l));
    assert.equal(lines.length, 1, `exactly one hand-over line on stderr, got: ${JSON.stringify(lines)}`);
    for (const secret of [PASSWORD, TOTP, EMAIL, before.bearerToken, after.bearerToken]) {
      assert.ok(!firstStderr.includes(secret), 'stderr of the old daemon must not contain a credential or a token');
    }
  });
});
