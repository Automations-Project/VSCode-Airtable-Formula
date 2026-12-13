// The report behind this file: on a headless Linux machine with no secret store (no `secret-tool`),
// `credentials set` with a daemon running exited 1 with "The operating system's secret store is not
// available here" before it ever looked for the daemon, so the daemon never got the credentials.
//
// A REAL daemon against a TEMP home (direct-login mode, no credentials), and the real command function
// with the real `getDaemonStatus` and the real default `daemonRequest`, pointed at that home. Only the
// secret store is faked: it reports "unavailable", and a call to its `write` fails the test. FAKE
// credentials only; nothing here sends anything to airtable.com (a credential push does not log in).
//
// Everything this file starts is stopped, also when a test fails. It never reads or signals anything
// under the real ~/.airtable-user-mcp.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { getDaemonStatus, stopDaemon } from '../src/daemon/launcher.js';
import { runCredentialsCommand } from '../src/credentials-cli.js';
import { scrubbedEnv } from './scrub-env.js';
import { keepEventLoopAlive } from './keep-alive.js';
import { useRealPid } from './own-pid.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

// Real pids: this file probes real processes.
useRealPid();
keepEventLoopAlive();

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const EMAIL = 'user@example.invalid';
const PASSWORD = 'fake-password-for-no-store-test';
const TOTP = 'FAKETOTPSECRETNOSTORE';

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

describe('credentials set on a machine with no secret store, with a real daemon running', () => {
  let home;
  let daemonProcess = null;
  let daemonStderr = '';

  before(() => {
    home = mkdtempSync(join(tmpdir(), 'atmcp-set-nostore-'));
    writeFileSync(join(home, 'tools-config.json'), JSON.stringify({ activeProfile: 'full' }), 'utf8');
  });

  after(async () => {
    try { daemonProcess?.kill(); } catch { /* already gone */ }
    try { await stopDaemon({ configDir: home, force: true, waitTimeoutMs: 5_000 }); } catch { /* best-effort */ }
    const pid = readLock(home)?.pid;
    if (pid && alive(pid)) { try { process.kill(pid); } catch { /* gone */ } }
    await waitFor(() => !alive(pid), 3_000);
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may hold a handle briefly */ }
  });

  it('hands the credentials to the daemon in memory: exit 0, no store write, /daemon/health reports credentialsInjected', { timeout: 90_000 }, async (t) => {
    daemonProcess = spawn(process.execPath, [ENTRY, 'daemon', 'start'], {
      env: scrubbedEnv({ AIRTABLE_USER_MCP_HOME: home, AIRTABLE_AUTH_MODE: 'direct-login' }),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    daemonProcess.stderr.on('data', (d) => { daemonStderr += d; });
    const up = await waitFor(async () => {
      const lock = readLock(home);
      return lock && (await health(lock))?.ok === true;
    }, 45_000);
    assert.ok(up, `the daemon must come up. stderr: ${daemonStderr.slice(-500)}`);
    const record = readLock(home);
    assert.equal((await health(record)).credentialsInjected, false, 'precondition: the daemon holds no credentials');

    const out = [];
    const err = [];
    let storeWrites = 0;
    const result = await runCredentialsCommand(['set', '--stdin-json'], {
      secureStore: {
        describe: async () => ({ backend: 'secret-service', available: false, reason: 'secret-tool is not installed' }),
        read: async () => null,
        write: async () => { storeWrites += 1; throw new Error('the store must not be written on this path'); },
        delete: async () => false,
      },
      getDaemonStatus, // the real one
      // no `daemonRequest`: the real default
      stdin: Readable.from([JSON.stringify({ email: EMAIL, password: PASSWORD, totpSecret: TOTP })]),
      stdout: { write: (s) => out.push(String(s)) },
      stderr: { write: (s) => err.push(String(s)) },
      isTTY: false,
      env: {},
      home,
    });
    const text = out.join('') + err.join('');
    t.diagnostic(`exit ${result.exitCode}; output: ${JSON.stringify(text.slice(0, 300))}`);

    assert.equal(result.exitCode, 0, text);
    assert.equal(storeWrites, 0);
    assert.match(out.join(''), /^This machine has no secret store \(secret-tool is not installed\), so nothing was saved\.\n/);
    assert.match(out.join(''), /Delivered to the running daemon, which holds them in memory only/);
    for (const secret of [PASSWORD, TOTP, EMAIL]) assert.equal(text.includes(secret), false, 'no credential in the output');

    const h = await health(record);
    assert.equal(h.credentialsInjected, true, 'the daemon must report that it holds the credentials');
    assert.equal(h.uuid, record.uuid, 'the same daemon, not a replacement');
    for (const secret of [PASSWORD, TOTP, EMAIL, record.bearerToken]) {
      assert.equal(daemonStderr.includes(secret), false, 'the daemon wrote no credential or token to stderr');
    }
  });

  it('with the daemon gone, the same command refuses and says how to run it again', { timeout: 60_000 }, async () => {
    await stopDaemon({ configDir: home, force: true, waitTimeoutMs: 8_000 });
    await waitFor(() => !existsSync(join(home, 'daemon.lock')), 8_000);
    const out = [];
    const err = [];
    const result = await runCredentialsCommand(['set', '--stdin-json'], {
      secureStore: {
        describe: async () => ({ backend: 'secret-service', available: false, reason: 'secret-tool is not installed' }),
        write: async () => { throw new Error('the store must not be written'); },
      },
      getDaemonStatus,
      stdin: Readable.from([JSON.stringify({ email: EMAIL, password: PASSWORD })]),
      stdout: { write: (s) => out.push(String(s)) },
      stderr: { write: (s) => err.push(String(s)) },
      isTTY: false,
      env: {},
      home,
    });
    assert.equal(result.exitCode, 1);
    assert.equal(out.join(''), '');
    assert.match(err.join(''), /with a daemon already running, run this command again/);
  });
});
