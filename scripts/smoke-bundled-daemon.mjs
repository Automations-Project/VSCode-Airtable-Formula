#!/usr/bin/env node
// Smoke test: run the BUNDLED server (the single esbuild file the VS Code
// extension ships) and prove it can start its own shared daemon.
//
// Why this exists: every unit test in packages/mcp-server runs the SOURCE layout
// (src/daemon/launcher.js next to src/index.js). In the bundle, import.meta.url is
// that one file for every inlined module, so a path that is right in the source
// layout can be wrong in the bundle. resolveCliEntry() pointed at dist/index.mjs,
// which does not exist, so no shipped build could start its own daemon and nothing
// caught it. Only a test that executes the bundle can.
//
// Usage: node scripts/smoke-bundled-daemon.mjs [--bundle=<path to index.mjs>]
// Plain Node, no dependencies, platform-neutral (CI: Linux, macOS, Windows).

import { spawn } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OVERALL_TIMEOUT_MS = 60_000;
const INIT_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const EXIT_WAIT_MS = 5_000;
// A daemon that outlives the server's own start budget appears AFTER the stdio
// process has already fallen back in-process; cleanup must still find and stop it.
const LATE_LOCK_WAIT_MS = 5_000;

const bundleArg = process.argv.slice(2).find((a) => a.startsWith('--bundle='));
const bundle = resolve(
  bundleArg ? bundleArg.slice('--bundle='.length) : join(REPO_ROOT, 'packages', 'extension', 'dist', 'mcp', 'index.mjs'),
);

if (!existsSync(bundle)) {
  console.error(`bundle not found: ${bundle} (run node scripts/bundle-mcp.mjs first)`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is not ours to signal: still alive.
    return err.code === 'EPERM';
  }
}

async function waitFor(fn, timeoutMs, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

function readLock(home) {
  try {
    return JSON.parse(readFileSync(join(home, 'daemon.lock'), 'utf8'));
  } catch {
    return null;
  }
}

class SmokeFailure extends Error {}
const fail = (msg) => { throw new SmokeFailure(msg); };

const started = Date.now();
const home = mkdtempSync(join(tmpdir(), 'airtable-smoke-'));
let child = null;
let childStderr = '';
let lock = null; // captured BEFORE shutdown: pid/port/token are needed in cleanup
let exitCode = 0;

async function run() {
  // Every AIRTABLE_* from the caller's shell is dropped: AIRTABLE_PROFILE_DIR,
  // AIRTABLE_COOKIE and friends would point the bundle at the developer's real
  // profile or session, and AIRTABLE_NO_DAEMON would take the no-daemon path.
  // Only the temp home this script made is set.
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^AIRTABLE_/i.test(k)) env[k] = v;
  }
  env.AIRTABLE_USER_MCP_HOME = home;
  // What the extension's launcher does: the bundle keeps native deps external.
  const nodeModules = resolve(dirname(bundle), '..', 'node_modules');
  if (existsSync(nodeModules)) env.NODE_PATH = nodeModules;

  child = spawn(process.execPath, [bundle], { stdio: ['pipe', 'pipe', 'pipe'], env, windowsHide: true });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { childStderr = (childStderr + d).slice(-8000); });
  child.on('error', (e) => { childStderr += `\n[spawn error] ${e.message}`; });

  // Newline-delimited JSON-RPC.
  const pending = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg && msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  let exited = false;
  child.on('exit', () => { exited = true; });

  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const request = (id, method, params, timeoutMs) => new Promise((res) => {
    const t = setTimeout(() => { pending.delete(id); res(null); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    send({ jsonrpc: '2.0', id, method, params });
  });

  const init = await request(1, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0' },
  }, INIT_TIMEOUT_MS);
  if (!init) {
    fail(`initialize was not answered within ${INIT_TIMEOUT_MS / 1000}s${exited ? ' (the server process exited)' : ''}: the bundled server does not start or hangs while starting its daemon`);
  }
  if (init.error) fail(`initialize returned an error: ${JSON.stringify(init.error)}`);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // Daemon assertions. The lockfile is written by the daemon, so allow it a moment.
  lock = await waitFor(() => readLock(home), LOCK_WAIT_MS);
  if (!lock) {
    // The server's own stderr names WHY it went in-process ("no shared daemon (...)"):
    // that is the cause, so it leads; the generic explanation follows.
    const cause = childStderr.split(/\r?\n/).find((l) => l.startsWith('[airtable-mcp] no shared daemon ('));
    fail(
      (cause ? `${cause}\n` : '')
      + 'no daemon.lock appeared in the smoke home: the bundled server did not start its own daemon (it served in-process instead; a path that is right in src/ but wrong in the bundle is the usual cause)',
    );
  }
  if (!Number.isInteger(lock.pid) || !pidAlive(lock.pid)) {
    fail('daemon.lock names a pid that is not alive: the daemon started and died, or the lockfile is stale');
  }
  if (lock.pid === child.pid) {
    fail('the pid in daemon.lock is the stdio process itself: the server hosts the daemon in-process instead of spawning the shared detached one');
  }

  const authHeaders = { Authorization: `Bearer ${lock.bearerToken}` };
  let health;
  try {
    const res = await fetch(`http://127.0.0.1:${lock.port}/daemon/health`, { headers: authHeaders });
    if (res.status !== 200) fail(`GET /daemon/health returned HTTP ${res.status}, expected 200: the daemon is not serving or rejects its own lockfile token`);
    health = await res.json();
  } catch (e) {
    if (e instanceof SmokeFailure) throw e;
    fail(`GET /daemon/health failed (${e.message}): the daemon in daemon.lock is not reachable on its port`);
  }
  if (!health || health.ok !== true) fail('/daemon/health did not report ok:true: the daemon is up but unhealthy');

  const list = await request(2, 'tools/list', {}, LIST_TIMEOUT_MS);
  if (!list) fail(`tools/list was not answered within ${LIST_TIMEOUT_MS / 1000}s: the stdio process is not a working proxy to the daemon`);
  if (list.error) fail(`tools/list returned an error: ${JSON.stringify(list.error)}`);
  const tools = list.result && list.result.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    fail('tools/list returned no tools: the stdio process is not a working proxy to that daemon');
  }

  const versionFile = join(dirname(bundle), 'version.json');
  if (existsSync(versionFile)) {
    const expected = JSON.parse(readFileSync(versionFile, 'utf8')).mcpServer;
    if (lock.version !== expected) {
      fail(`daemon.lock version is ${lock.version} but version.json says mcpServer ${expected}: the bundle must report the server's version, not the extension's`);
    }
  }
}

async function cleanup() {
  if (!lock) {
    // No lock was seen, but a daemon may still be on its way: the one the server
    // gave up waiting for. Keep looking for a few seconds, and stop what appears
    // instead of leaking it (and the log file it holds open on Windows).
    lock = await waitFor(() => readLock(home), LATE_LOCK_WAIT_MS);
    if (lock) console.error(`note: a daemon (pid ${lock.pid}) appeared after the check had given up; stopping it`);
  }
  if (lock && Number.isInteger(lock.pid)) {
    try {
      await fetch(`http://127.0.0.1:${lock.port}/daemon/shutdown`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${lock.bearerToken}` },
        signal: AbortSignal.timeout(3000),
      });
    } catch { /* daemon already gone or unreachable: fall through to the kill */ }
    const gone = await waitFor(() => !pidAlive(lock.pid), EXIT_WAIT_MS);
    if (!gone) {
      try { process.kill(lock.pid); } catch { /* already gone */ }
    }
  }
  if (child) {
    try { child.stdin.end(); } catch { /* closed */ }
    try { child.kill(); } catch { /* closed */ }
  }
  // Windows holds file handles for a moment after exit; retry instead of leaking temp dirs.
  for (let i = 0; i < 5; i++) {
    try { rmSync(home, { recursive: true, force: true }); break; } catch { await sleep(200); }
  }
}

let timer;
try {
  await Promise.race([
    run(),
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(new SmokeFailure(`overall timeout of ${OVERALL_TIMEOUT_MS / 1000}s exceeded`)), OVERALL_TIMEOUT_MS);
    }),
  ]);
  console.log(`bundled daemon smoke OK (${Date.now() - started} ms)`);
} catch (e) {
  exitCode = 1;
  console.error(`bundled daemon smoke FAILED: ${e instanceof SmokeFailure ? e.message : (e && e.stack) || e}`);
  if (!lock) {
    try {
      const log = readFileSync(join(home, 'daemon-spawn.log'), 'utf8');
      console.error(`--- daemon-spawn.log (last 2000 chars) ---\n${log.slice(-2000)}`);
    } catch { /* no spawn log */ }
  }
  console.error(`--- server stderr ---\n${childStderr.trim() || '(empty)'}`);
} finally {
  clearTimeout(timer);
  await cleanup();
}
process.exit(exitCode);
