// node --test
// manage_daemon in a profile without the "daemon" category: status and doctor answer,
// every control action is refused, and a refused start never undoes a deliberate Stop.
//
// Everything runs against the real server entry (src/index.js, which runs main() at
// import and so can only be exercised as a child process) with a TEMPORARY home and an
// environment scrubbed of every AIRTABLE_* variable. The only daemon here is one this
// file starts itself inside that home and kills itself; the user's real daemon and
// ~/.airtable-user-mcp are never read or written.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { scrubbedEnv } from './scrub-env.js';
import { keepEventLoopAlive } from './keep-alive.js';
import { writeStopSentinel } from '../src/daemon/stop-sentinel.js';

keepEventLoopAlive();

const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');
const CONNECT_TIMEOUT_MS = 60_000;

const refusedText = (action) =>
  `Action "${action}" of manage_daemon is not available in the active profile ("safe-write"): only status and doctor are. ` +
  'The other actions need the "daemon" tool category, which is off. Ask the user before enabling it with manage_tools.';
const REFUSED_STOP = refusedText('stop');

// What a DAEMON_STOPPED answer tells the reader to do: a way that works in every profile.
const TO_START = 'To start it: manage_daemon with action="start" (needs the "daemon" tool category), the Start button in the editor\'s Airtable dashboard, or `npx airtable-user-mcp daemon start`.';
const STOPPED_PREFIX = 'MCP error -32000: airtable-user-mcp: the shared daemon was stopped on purpose (with the CLI (daemon stop)';
const STOPPED_SUFFIX = ' Ask the user before starting it again. ' + TO_START;

const text = (result) => result.content.map((c) => c.text).join('\n');

function tempHome(profile) {
  const home = mkdtempSync(path.join(tmpdir(), 'airtable-mcp-profile-e2e-'));
  writeFileSync(path.join(home, 'tools-config.json'), JSON.stringify({ activeProfile: profile }), 'utf8');
  return home;
}

function childEnv(home, extra = {}) {
  return scrubbedEnv({ AIRTABLE_USER_MCP_HOME: home, AIRTABLE_AUTH_MODE: 'byo', ...extra });
}

/** Connect a stdio MCP client to the real server entry; returns { client, stop() }. */
async function connect(home, extraEnv) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [INDEX],
    env: childEnv(home, extraEnv),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (c) => { stderr += c; });
  const client = new Client({ name: 'profile-e2e', version: '0.0.0' });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`MCP handshake did not complete in ${CONNECT_TIMEOUT_MS}ms. Server stderr:\n${stderr}`)), CONNECT_TIMEOUT_MS);
  });
  // Hold the child before close(): the transport drops its reference there, and a kill
  // must go through the ChildProcess, never a bare pid Windows may have reused.
  const child = transport._process;
  const stop = async () => {
    try { await client.close(); } catch { /* already closed */ }
    const c = transport._process ?? child;
    if (c && c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  };
  try {
    await Promise.race([client.connect(transport), timeout]);
  } catch (e) {
    await stop();
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return { client, stop, stderr: () => stderr };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await predicate();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ─── in-process server (AIRTABLE_NO_DAEMON=1) ─────────────────────────────

describe('manage_daemon in the safe-write profile (in-process server)', () => {
  let home;
  let session;

  before(async () => {
    home = tempHome('safe-write');
    session = await connect(home, { AIRTABLE_NO_DAEMON: '1' });
  });
  after(async () => {
    await session?.stop();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it('tools/list shows manage_daemon restricted to status and doctor', async () => {
    const { tools } = await session.client.listTools();
    const tool = tools.find((t) => t.name === 'manage_daemon');
    assert.ok(tool, 'manage_daemon is listed in safe-write');
    assert.deepEqual(tool.inputSchema.properties.action.enum, ['status', 'doctor']);
    assert.match(tool.description, /In the active profile \("safe-write"\) only action="status" and action="doctor" are available\. The other actions need the "daemon" tool category\.$/);
    assert.match(tool.description, /status and doctor work in every tool profile/);
    // Still ONE tool: no second daemon tool appeared.
    assert.equal(tools.filter((t) => /daemon/i.test(t.name)).length, 1);
  });

  it('manage_tools says manage_daemon is partly hidden, not simply missing', async () => {
    const { tools } = await session.client.listTools();
    const description = tools.find((t) => t.name === 'manage_tools').description;
    assert.match(description, /daemon: manage_daemon \(control actions; status and doctor stay available\)/);
    // The other tools of the category-less profile are named as before.
    assert.match(description, /sync: sync_base/);
  });

  it('get_tool_status reports the always-on actions on the manage_daemon row', async () => {
    const r = await session.client.callTool({ name: 'manage_tools', arguments: { action: 'get_tool_status' } });
    assert.notEqual(r.isError, true);
    const row = JSON.parse(text(r)).tools.find((t) => t.name === 'manage_daemon');
    assert.equal(row.enabled, false);
    assert.deepEqual(row.alwaysOnActions, ['status', 'doctor']);
    // The hint does not call a tool whose status and doctor are listed "hidden".
    const body = JSON.parse(text(r));
    assert.match(body.hint, /manage_daemon is partly available: status and doctor work, its other actions are hidden\./);
    assert.match(body.hint, /^\d+ tool\(s\) are hidden\. manage_daemon is partly available/);
    const hiddenCount = Number(/^(\d+) tool/.exec(body.hint)[1]);
    assert.equal(hiddenCount, body.tools.filter((t) => !t.enabled).length - 1, 'manage_daemon is not counted as hidden');
  });

  it('status and doctor answer without isError', async () => {
    const status = await session.client.callTool({ name: 'manage_daemon', arguments: { action: 'status' } });
    assert.notEqual(status.isError, true, text(status));
    assert.equal(JSON.parse(text(status)).action, 'status');
    const doctor = await session.client.callTool({ name: 'manage_daemon', arguments: { action: 'doctor' } });
    assert.notEqual(doctor.isError, true, text(doctor));
    assert.equal(JSON.parse(text(doctor)).action, 'doctor');
  });

  it('stop is refused with the profile text and writes nothing to the home', async () => {
    const r = await session.client.callTool({ name: 'manage_daemon', arguments: { action: 'stop' } });
    assert.equal(r.isError, true);
    assert.equal(text(r), REFUSED_STOP);
    assert.equal(existsSync(path.join(home, 'daemon.stopped')), false, 'no stop sentinel');
    assert.equal(existsSync(path.join(home, 'daemon.lock')), false, 'no lockfile');
  });

  it('start, restart, token_rotate and a missing action are refused with the exact profile text', async () => {
    for (const [args, shown] of [[{ action: 'start' }, 'start'], [{ action: 'restart' }, 'restart'], [{ action: 'token_rotate' }, 'token_rotate'], [{}, '(none)']]) {
      const r = await session.client.callTool({ name: 'manage_daemon', arguments: args });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.equal(text(r), refusedText(shown), JSON.stringify(args));
    }
    assert.equal(existsSync(path.join(home, 'daemon.stopped')), false);
    assert.equal(existsSync(path.join(home, 'daemon.lock')), false);
  });

  it('switching to full lists the whole tool and drops it from the hidden summary', async () => {
    const sw = await session.client.callTool({ name: 'manage_tools', arguments: { action: 'switch_profile', profile: 'full' } });
    assert.notEqual(sw.isError, true, text(sw));
    const { tools } = await session.client.listTools();
    const tool = tools.find((t) => t.name === 'manage_daemon');
    assert.equal(tool.inputSchema.properties.action.enum.length, 8);
    assert.ok(!tool.description.includes('In the active profile'));
    assert.ok(!/manage_daemon/.test(tools.find((t) => t.name === 'manage_tools').description), 'full hides nothing');
  });
});

// ─── the daemon's own gate (tools/list and tools/call over /mcp) ───────────

/** Start `index.js daemon start` in `home` (this file's own daemon) and wait until it answers. */
async function startOwnDaemon(home) {
  const child = spawn(process.execPath, [INDEX, 'daemon', 'start'], {
    env: childEnv(home),
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const lockPath = path.join(home, 'daemon.lock');
  try {
    const lock = await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`the daemon exited with ${child.exitCode}: ${stderr}`);
      try {
        const record = JSON.parse(readFileSync(lockPath, 'utf8'));
        const res = await fetch(`http://127.0.0.1:${record.port}/daemon/health`, { headers: { Authorization: `Bearer ${record.bearerToken}` } });
        return res.ok ? record : null;
      } catch { return null; }
    }, 30_000, `the daemon in ${home} to answer`);
    return { child, lock, stderr: () => stderr };
  } catch (e) {
    child.kill('SIGKILL');
    throw e;
  }
}

async function killAndWait(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

async function rpc(lock, method, params) {
  const res = await fetch(`http://127.0.0.1:${lock.port}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${lock.bearerToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).result;
}

describe('manage_daemon through the daemon itself in the safe-write profile', () => {
  let home;
  let daemon;

  before(async () => {
    home = tempHome('safe-write');
    daemon = await startOwnDaemon(home);
  });
  after(async () => {
    if (daemon) await killAndWait(daemon.child);
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it('tools/list returns the restricted tool and the partial-availability summary', async () => {
    const { tools } = await rpc(daemon.lock, 'tools/list', {});
    const tool = tools.find((t) => t.name === 'manage_daemon');
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema.properties.action.enum, ['status', 'doctor']);
    assert.match(tool.description, /In the active profile \("safe-write"\) only action="status" and action="doctor" are available\./);
    assert.match(tools.find((t) => t.name === 'manage_tools').description, /daemon: manage_daemon \(control actions; status and doctor stay available\)/);
  });

  it('status and doctor run; stop is refused and the daemon stays up', async () => {
    const status = await rpc(daemon.lock, 'tools/call', { name: 'manage_daemon', arguments: { action: 'status' } });
    assert.notEqual(status.isError, true, text(status));
    assert.equal(JSON.parse(text(status)).process.isDaemonHolder, true);
    const doctor = await rpc(daemon.lock, 'tools/call', { name: 'manage_daemon', arguments: { action: 'doctor' } });
    assert.notEqual(doctor.isError, true, text(doctor));
    const stop = await rpc(daemon.lock, 'tools/call', { name: 'manage_daemon', arguments: { action: 'stop' } });
    assert.equal(stop.isError, true);
    assert.equal(text(stop), REFUSED_STOP);
    // Nothing was staged: the daemon still answers and no sentinel was written.
    const again = await rpc(daemon.lock, 'tools/call', { name: 'manage_daemon', arguments: { action: 'status' } });
    assert.notEqual(again.isError, true);
    assert.equal(existsSync(path.join(home, 'daemon.stopped')), false);
    assert.equal(daemon.child.exitCode, null, 'the daemon is still running');
  });

  it('an ordinary disabled tool keeps its old refusal through the daemon', async () => {
    const r = await rpc(daemon.lock, 'tools/call', { name: 'delete_table', arguments: {} });
    assert.equal(r.isError, true);
    assert.equal(text(r), 'Tool "delete_table" is currently disabled. Active profile: "safe-write". Use manage_tools to change profile or re-enable this tool.');
  });
});

// ─── a refused start must not undo a deliberate Stop ──────────────────────

describe('the stdio proxy and a manage_daemon start in the safe-write profile', () => {
  let home;
  let daemon;
  let session;

  before(async () => {
    home = tempHome('safe-write');
    daemon = await startOwnDaemon(home);
    // No AIRTABLE_NO_DAEMON: this entry attaches to the daemon above as a pipe.
    session = await connect(home);
  });
  after(async () => {
    await session?.stop();
    if (daemon) await killAndWait(daemon.child);
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it('the proxy pipes status through; after the daemon is gone and stopped on purpose, start is answered DAEMON_STOPPED and starts nothing', async () => {
    const status = await session.client.callTool({ name: 'manage_daemon', arguments: { action: 'status' } });
    assert.notEqual(status.isError, true, text(status));
    // The process that answered is the daemon (the holder), not an in-process server.
    assert.equal(JSON.parse(text(status)).process.isDaemonHolder, true, 'answered by the daemon through the proxy');

    // The user stops the daemon on purpose: the sentinel is written, the daemon goes.
    await killAndWait(daemon.child);
    writeStopSentinel({ configDir: home, pid: daemon.child.pid, uuid: daemon.lock.uuid, by: 'cli', reason: null });
    const sentinelPath = path.join(home, 'daemon.stopped');
    assert.ok(existsSync(sentinelPath), 'sanity: the stop is on record');

    const error = await session.client.callTool({ name: 'manage_daemon', arguments: { action: 'start' } })
      .then(() => null, (e) => e);
    assert.ok(error, 'the call must fail, not start a daemon');
    assert.ok(String(error.message).startsWith(STOPPED_PREFIX), error.message);
    assert.ok(String(error.message).endsWith(STOPPED_SUFFIX), error.message);
    assert.ok(existsSync(sentinelPath), 'the deliberate Stop survived');
    assert.equal(existsSync(path.join(home, 'daemon-spawn.log')), false, 'nothing was spawned');

    // Still true for restart, and for the first attempt's follow-up.
    for (const action of ['restart', 'start']) {
      const e2 = await session.client.callTool({ name: 'manage_daemon', arguments: { action } }).then(() => null, (e) => e);
      assert.ok(e2, action);
      assert.ok(String(e2.message).startsWith(STOPPED_PREFIX) && String(e2.message).endsWith(STOPPED_SUFFIX), e2.message);
    }
    assert.ok(existsSync(sentinelPath));
    assert.equal(existsSync(path.join(home, 'daemon-spawn.log')), false);
  });
});
