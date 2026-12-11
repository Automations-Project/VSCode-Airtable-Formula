#!/usr/bin/env node
// Smoke test: run the BUNDLED server (the single esbuild file the VS Code
// extension ships) and prove it can start its own shared daemon, and that the
// daemon's whole lifecycle works through the stdio process an editor talks to.
//
// Why this exists: every unit test in packages/mcp-server runs the SOURCE layout
// (src/daemon/launcher.js next to src/index.js). In the bundle, import.meta.url is
// that one file for every inlined module, so a path that is right in the source
// layout can be wrong in the bundle. resolveCliEntry() pointed at dist/index.mjs,
// which does not exist, so no shipped build could start its own daemon and nothing
// caught it. Only a test that executes the bundle can.
//
// What it walks through, in order, against ONE stdio process (the "client"):
//   cold start (no lockfile) -> the server starts a daemon -> attach (tools/list)
//   -> manage_daemon status -> restart (new pid, same client keeps working, and the
//   credentials the old daemon held in memory are in the new one)
//   -> stop (daemon gone, daemon.stopped left, client does NOT undo it)
//   -> explicit start (daemon back, daemon.stopped cleared, same client works).
//
// Usage: node scripts/smoke-bundled-daemon.mjs [--bundle=<path to index.mjs>]
// Plain Node (22+), no dependencies, platform-neutral (CI: Linux, macOS, Windows).

import { spawn } from 'node:child_process';
import {
  existsSync, mkdtempSync, readFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The sum of the step budgets below is larger than this on purpose: each is a worst
// case, and a healthy run uses a few seconds of each. This is the hard stop.
const OVERALL_TIMEOUT_MS = 150_000;
const INIT_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 30_000;
const START_CALL_TIMEOUT_MS = 45_000; // a start may spawn a daemon (the server waits up to 15 s for it)
const LOCK_WAIT_MS = 5_000;
const EXIT_WAIT_MS = 5_000;
const RESTART_WAIT_MS = 30_000;
const CREDENTIAL_HANDOVER_WAIT_MS = 30_000; // the old daemon hands its credentials over once the replacement is healthy
const STOP_WAIT_MS = 15_000;
const START_WAIT_MS = 30_000;
const NO_RESPAWN_WATCH_MS = 3_000;
// A daemon that outlives the server's own start budget appears AFTER the stdio
// process has already fallen back in-process; cleanup must still find and stop it.
const LATE_LOCK_WAIT_MS = 5_000;
// Cleanup only kills a pid it has seen alive this recently (see cleanup()).
const KILL_IF_SEEN_WITHIN_MS = 30_000;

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
const stoppedMarker = join(home, 'daemon.stopped');
let child = null;
let childStderr = '';
let lock = null; // the most recent daemon.lock seen: pid/port/token are needed in cleanup
let exitCode = 0;

// Every daemon pid this run saw in a lockfile, and when each was last seen alive.
// Cleanup stops what the lockfile names NOW and sweeps these: a daemon the run
// replaced or stopped must not outlive it if it ignored the request.
const seenPids = new Map();
function trackLock(l) {
  if (l && Number.isInteger(l.pid) && !seenPids.has(l.pid)) seenPids.set(l.pid, Date.now());
  return l;
}
function aliveNow(pid) {
  const alive = pidAlive(pid);
  if (alive && seenPids.has(pid)) seenPids.set(pid, Date.now());
  return alive;
}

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
  // A dead server answers nothing: release every waiting request now instead of
  // letting each one sit out its own timeout.
  child.on('exit', () => {
    exited = true;
    for (const answer of pending.values()) answer(null);
    pending.clear();
  });
  const exitNote = () => (exited ? ' (the server process exited)' : '');

  const send = (obj) => {
    try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* the exit handler answers the waiter */ }
  };
  let nextId = 1;
  // Resolves to the JSON-RPC message, or null when nothing came back in time.
  const request = (method, params, timeoutMs) => new Promise((res) => {
    const id = nextId++;
    const t = setTimeout(() => { pending.delete(id); res(null); }, timeoutMs);
    pending.set(id, (m) => { clearTimeout(t); res(m); });
    send({ jsonrpc: '2.0', id, method, params });
  });
  const secs = (ms) => `${ms / 1000}s`;

  // tools/call manage_daemon -> { msg, payload }. `meaning` completes "... : <meaning>".
  async function manageDaemon(args, timeoutMs, meaning) {
    const label = `manage_daemon ${args.action}`;
    const msg = await request('tools/call', { name: 'manage_daemon', arguments: args }, timeoutMs);
    if (!msg) fail(`${label} was not answered within ${secs(timeoutMs)}${exitNote()}: ${meaning}`);
    if (msg.error) fail(`${label} returned a JSON-RPC error ${JSON.stringify(msg.error)}: ${meaning}`);
    const text = msg.result?.content?.find((c) => c && c.type === 'text')?.text ?? '';
    if (msg.result?.isError) fail(`${label} returned an error result (${text.slice(0, 300)}): ${meaning}`);
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* reported by the caller if it needs fields */ }
    return { msg, payload, text };
  }

  async function listTools(meaning, timeoutMs = LIST_TIMEOUT_MS) {
    const list = await request('tools/list', {}, timeoutMs);
    if (!list) fail(`tools/list was not answered within ${secs(timeoutMs)}${exitNote()}: ${meaning}`);
    if (list.error) fail(`tools/list returned an error ${JSON.stringify(list.error)}: ${meaning}`);
    const tools = list.result && list.result.tools;
    if (!Array.isArray(tools) || tools.length === 0) fail(`tools/list returned no tools: ${meaning}`);
    return tools;
  }

  const init = await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'smoke', version: '0' },
  }, INIT_TIMEOUT_MS);
  if (!init) {
    fail(`initialize was not answered within ${INIT_TIMEOUT_MS / 1000}s${exitNote()}: the bundled server does not start or hangs while starting its daemon`);
  }
  if (init.error) fail(`initialize returned an error: ${JSON.stringify(init.error)}`);
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  // Daemon assertions. The lockfile is written by the daemon, so allow it a moment.
  lock = trackLock(await waitFor(() => readLock(home), LOCK_WAIT_MS));
  if (!lock) {
    // The server's own stderr names WHY it went in-process ("no shared daemon (...)"):
    // that is the cause, so it leads; the generic explanation follows.
    const cause = childStderr.split(/\r?\n/).find((l) => l.startsWith('[airtable-mcp] no shared daemon ('));
    fail(
      (cause ? `${cause}\n` : '')
      + 'no daemon.lock appeared in the smoke home: the bundled server did not start its own daemon (it served in-process instead; a path that is right in src/ but wrong in the bundle is the usual cause)',
    );
  }
  if (!Number.isInteger(lock.pid) || !aliveNow(lock.pid)) {
    fail('daemon.lock names a pid that is not alive: the daemon started and died, or the lockfile is stale');
  }
  if (lock.pid === child.pid) {
    fail('the pid in daemon.lock is the stdio process itself: the server hosts the daemon in-process instead of spawning the shared detached one');
  }
  const firstPid = lock.pid;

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

  await listTools('the stdio process is not a working proxy to that daemon');

  const versionFile = join(dirname(bundle), 'version.json');
  if (existsSync(versionFile)) {
    const expected = JSON.parse(readFileSync(versionFile, 'utf8')).mcpServer;
    if (lock.version !== expected) {
      fail(`daemon.lock version is ${lock.version} but version.json says mcpServer ${expected}: the bundle must report the server's version, not the extension's`);
    }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  // 1. The daemon's own control tool answers through the proxy.
  await manageDaemon({ action: 'status' }, CALL_TIMEOUT_MS,
    'the daemon\'s own control tool (manage_daemon) does not work in the bundle, so neither the model nor the extension can see or administer the daemon');

  // 1b. The bundle can diagnose itself: doctor answers, the file a daemon starts from
  // exists (the bundle once resolved one that did not, and every start died silently),
  // and the daemon is up. No probe: nothing is sent to Airtable.
  {
    const { payload, text } = await manageDaemon({ action: 'doctor' }, CALL_TIMEOUT_MS,
      'the doctor does not answer in the bundle, so nothing can tell the model what is wrong with its daemon');
    const checks = Array.isArray(payload?.checks) ? payload.checks : null;
    if (!checks) fail(`manage_daemon doctor did not return a checks list (${text.slice(0, 300)}): the diagnosis does not work in the bundle`);
    for (const id of ['spawn-entry', 'daemon']) {
      const check = checks.find((c) => c.id === id);
      if (!check || check.status !== 'pass') {
        fail(`doctor check "${id}" is ${check ? check.status : 'missing'} (${JSON.stringify(check ?? null).slice(0, 300)}): the bundle cannot diagnose itself or its daemon entry path does not exist`);
      }
    }
  }

  // 1c. Credentials delivered at runtime live in the daemon's memory only. Push FAKE ones
  // (no `persist`: no secret store is touched; this daemon runs in browser mode and nothing
  // here makes a call that logs in, so they are never used) so the restart below can prove
  // the replacement receives them. A restart that loses them is the reported bug: the next
  // tool call then fails with *_CREDENTIALS_MISSING while status looks healthy.
  {
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${lock.port}/daemon/auth-credentials`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ authMode: 'direct-login', email: 'smoke@example.invalid', password: 'fake-smoke-password-not-real' }),
      });
    } catch (e) {
      fail(`POST /daemon/auth-credentials failed (${e.message}): the daemon cannot be given credentials at runtime`);
    }
    if (res.status !== 200) fail(`POST /daemon/auth-credentials returned HTTP ${res.status}, expected 200: the daemon refuses a credential push`);
    const h = await (await fetch(`http://127.0.0.1:${lock.port}/daemon/health`, { headers: authHeaders })).json();
    if (h.credentialsInjected !== true) fail('/daemon/health does not report credentialsInjected:true after a credential push: the daemon did not keep them');
  }

  // 2. Restart: a new daemon, and the SAME client keeps working.
  {
    const { payload, text } = await manageDaemon({ action: 'restart' }, CALL_TIMEOUT_MS,
      'a restart request does not reach the daemon');
    if (!payload || payload.ok !== true) {
      fail(`manage_daemon restart did not answer ok:true (${text.slice(0, 300)}): the daemon refused or failed to restart`);
    }
    const next = await waitFor(() => {
      const l = readLock(home);
      return l && Number.isInteger(l.pid) && l.pid !== firstPid && aliveNow(l.pid) && !aliveNow(firstPid) ? l : null;
    }, RESTART_WAIT_MS);
    if (!next) {
      const l = readLock(home);
      fail(
        `no new daemon took over within ${secs(RESTART_WAIT_MS)} of the restart (lockfile pid ${l ? l.pid : 'none'}, original pid ${firstPid} ${aliveNow(firstPid) ? 'still alive' : 'gone'}): `
        + 'a restart leaves the user with no daemon, or the old one running beside a new one',
      );
    }
    lock = trackLock(next);
    await listTools('a daemon restart is visible to an attached client: the same stdio process no longer reaches the new daemon');

    // The old daemon hands what it held in memory to its replacement a moment after the
    // replacement is healthy, so this is polled, not read once.
    const carried = await waitFor(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${lock.port}/daemon/health`, { headers: { Authorization: `Bearer ${lock.bearerToken}` } });
        const body = res.status === 200 ? await res.json() : null;
        return body?.credentialsInjected === true ? body : null;
      } catch {
        return null;
      }
    }, CREDENTIAL_HANDOVER_WAIT_MS);
    if (!carried) {
      fail(
        `the new daemon (pid ${lock.pid}) does not report credentialsInjected:true ${secs(CREDENTIAL_HANDOVER_WAIT_MS)} after the restart: `
        + 'a restart loses the credentials the old daemon held in memory, so the next tool call fails with *_CREDENTIALS_MISSING while status looks healthy'
        + exitNote(),
      );
    }
  }

  // 3. Stop: the daemon goes, and says so on disk.
  {
    const stoppingPid = lock.pid;
    const { payload, text } = await manageDaemon({ action: 'stop' }, CALL_TIMEOUT_MS,
      'a stop request does not reach the daemon');
    if (!payload || payload.ok !== true) {
      fail(`manage_daemon stop did not answer ok:true (${text.slice(0, 300)}): the daemon refused or failed to stop`);
    }
    const settled = await waitFor(
      () => !aliveNow(stoppingPid) && !readLock(home) && existsSync(stoppedMarker),
      STOP_WAIT_MS,
    );
    if (!settled) {
      const parts = [
        aliveNow(stoppingPid) ? `pid ${stoppingPid} is still alive` : null,
        readLock(home) ? 'daemon.lock still exists' : null,
        existsSync(stoppedMarker) ? null : 'daemon.stopped was not written',
      ].filter(Boolean);
      fail(`${parts.join(', ')} ${secs(STOP_WAIT_MS)} after the stop: a deliberate stop does not stop the daemon, or does not leave the marker that keeps the extension from respawning it`);
    }
  }

  // 4. A client that did not ask for the start must not undo the stop.
  {
    const list = await request('tools/list', {}, LIST_TIMEOUT_MS);
    if (!list) fail(`tools/list was not answered within ${secs(LIST_TIMEOUT_MS)} after a stop${exitNote()}: an attached client hangs when the daemon was stopped on purpose`);
    const refusal = list.error ? list.error.message : (list.result?.isError ? JSON.stringify(list.result) : '');
    if (!String(refusal).includes('stopped on purpose')) {
      fail(
        `tools/list after a deliberate stop did not answer "stopped on purpose" (got ${JSON.stringify(list.error ?? list.result).slice(0, 300)}): `
        + 'an attached client brought the daemon back, or hides why it is down, after the user stopped it',
      );
    }
    const respawned = await waitFor(() => readLock(home), NO_RESPAWN_WATCH_MS, 200);
    if (respawned) {
      trackLock(respawned);
      lock = respawned;
      fail(`a daemon.lock (pid ${respawned.pid}) reappeared after the stopped-on-purpose answer: an attached client does not leave a deliberate stop alone`);
    }
  }

  // 5. An explicit start through the same client brings it back.
  {
    const { payload, text } = await manageDaemon({ action: 'start' }, START_CALL_TIMEOUT_MS,
      'an explicit start through the attached client does not reach a daemon after a deliberate stop, so the user cannot recover without a terminal');
    if (payload && payload.ok === false) {
      fail(`manage_daemon start answered ok:false (${text.slice(0, 300)}): an explicit start is refused after a deliberate stop`);
    }
    const back = await waitFor(() => {
      const l = readLock(home);
      return l && Number.isInteger(l.pid) && aliveNow(l.pid) && !existsSync(stoppedMarker) ? l : null;
    }, START_WAIT_MS);
    if (!back) {
      const l = readLock(home);
      fail(
        `after manage_daemon start: lockfile ${l ? `names pid ${l.pid} (${aliveNow(l.pid) ? 'alive' : 'not alive'})` : 'missing'}, daemon.stopped ${existsSync(stoppedMarker) ? 'still present' : 'gone'} `
        + `after ${secs(START_WAIT_MS)}: an explicit start does not bring the daemon back or does not clear the stop marker`,
      );
    }
    lock = trackLock(back);
    await listTools('after an explicit start the same client still cannot reach the daemon');
  }
}

async function shutdownDaemon(l) {
  try {
    await fetch(`http://127.0.0.1:${l.port}/daemon/shutdown`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${l.bearerToken}` },
      signal: AbortSignal.timeout(3000),
    });
  } catch { /* daemon already gone or unreachable: fall through to the kill */ }
}

async function cleanup() {
  if (seenPids.size === 0 && !readLock(home)) {
    // No lock was seen, but a daemon may still be on its way: the one the server
    // gave up waiting for. Keep looking for a few seconds, and stop what appears
    // instead of leaking it (and the log file it holds open on Windows).
    const late = trackLock(await waitFor(() => readLock(home), LATE_LOCK_WAIT_MS));
    if (late) console.error(`note: a daemon (pid ${late.pid}) appeared after the check had given up; stopping it`);
  }
  // Whatever daemon the lockfile names RIGHT NOW (a restart or start may have
  // replaced the one this run first saw).
  const current = trackLock(readLock(home));
  if (current) lock = current;
  if (current && Number.isInteger(current.pid)) await shutdownDaemon(current);
  // Then every pid this run saw. A pid this run never saw alive in the last
  // KILL_IF_SEEN_WITHIN_MS is left alone: after that long the number may belong to
  // someone else's process, and only processes this run started may be killed.
  for (const [pid, lastSeen] of seenPids) {
    const gone = await waitFor(() => !pidAlive(pid), EXIT_WAIT_MS);
    if (!gone && Date.now() - lastSeen <= KILL_IF_SEEN_WITHIN_MS) {
      try { process.kill(pid); } catch { /* already gone */ }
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
  // The overall timer is a ref'd handle, so on Node 22 the process stays alive while
  // run() waits on child pipes and unref'd sockets.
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
