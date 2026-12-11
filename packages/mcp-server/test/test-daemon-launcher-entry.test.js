import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import {
  resolveCliEntry,
  spawnDetachedDaemon,
  ensureDaemon,
  stopDaemon,
  getDaemonStatus,
} from '../src/daemon/launcher.js';
import { acquire, getLockfilePath } from '../src/daemon/lockfile.js';
import { withoutAirtableEnv } from './scrub-env.js';
import { keepEventLoopAlive } from './keep-alive.js';
import { useRealPid } from './own-pid.js';

// Real-pid liveness: lockfiles and health records carry process.pid and are checked for liveness.
// No made-up pid reaches code that compares against process.pid, so this file opts out of the
// suite-wide pin (test/pin-own-pid.mjs).
useRealPid();

keepEventLoopAlive();

const tmpDirs = [];
function freshDir() {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-launcher-'));
  tmpDirs.push(dir);
  return dir;
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Cleanup is registered once for the whole file so a failing test still reaps
// any daemon it started (rule: every daemon started here is stopped here).
const startedConfigDirs = [];
// A child that is alive but has not written its lockfile yet (slow machine, or
// ensureDaemon rejected first) is invisible to the lockfile sweep, so every pid
// we spawn is recorded here too.
const spawnedPids = [];
after(() => {
  for (const dir of startedConfigDirs) {
    try {
      const lock = JSON.parse(readFileSync(join(dir, 'daemon.lock'), 'utf8'));
      if (lock?.pid && pidAlive(lock.pid)) process.kill(lock.pid);
    } catch { /* no lockfile -> nothing to reap */ }
  }
  for (const pid of spawnedPids) {
    try { if (pidAlive(pid)) process.kill(pid); } catch { /* already gone */ }
  }
  // Windows: the dying daemon can still hold daemon-spawn.log for a moment (EBUSY).
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('resolveCliEntry', () => {
  it('bundled layout: the entry is the bundle itself, next to this module', () => {
    const self = resolve('/ext/dist/mcp/index.mjs');
    const selfUrl = pathToFileURL(self).href;
    const got = resolveCliEntry(selfUrl, (p) => resolve(p) === self);
    assert.strictEqual(resolve(got), self);
  });

  it('source layout: ../index.js relative to src/daemon/launcher.js', () => {
    const selfUrl = pathToFileURL(resolve('/pkg/src/daemon/launcher.js')).href;
    const want = resolve('/pkg/src/index.js');
    const got = resolveCliEntry(selfUrl, (p) => resolve(p) === want);
    assert.strictEqual(resolve(got), want);
  });

  it('prefers ./index.mjs over ../index.js when both exist (candidate order is part of the contract)', () => {
    const selfUrl = pathToFileURL(resolve('/pkg/src/daemon/launcher.js')).href;
    const mjs = resolve('/pkg/src/daemon/index.mjs');
    const js = resolve('/pkg/src/index.js');
    const got = resolveCliEntry(selfUrl, (p) => resolve(p) === mjs || resolve(p) === js);
    assert.strictEqual(resolve(got), mjs);
  });

  it('throws DAEMON_ENTRY_NOT_FOUND, listing what it tried, when nothing exists', () => {
    const selfUrl = pathToFileURL(resolve('/nowhere/dist/mcp/index.mjs')).href;
    assert.throws(
      () => resolveCliEntry(selfUrl, () => false),
      (err) => {
        assert.strictEqual(err.code, 'DAEMON_ENTRY_NOT_FOUND');
        assert.match(err.message, /index\.mjs/);
        assert.match(err.message, /index\.js/);
        return true;
      },
    );
  });

  it('real file system: resolves to this package\'s src/index.js', () => {
    const got = resolveCliEntry();
    assert.ok(existsSync(got), `${got} must exist`);
    assert.ok(got.replace(/\\/g, '/').endsWith('src/index.js'), got);
  });
});

describe('spawnDetachedDaemon', () => {
  it('captures the child\'s stderr in daemon-spawn.log (MODULE_NOT_FOUND must not be silent)', async () => {
    const configDir = freshDir();
    const missing = join(configDir, 'does-not-exist.mjs');
    const res = await spawnDetachedDaemon({ configDir, cliEntry: missing });
    assert.strictEqual(res.logPath, join(configDir, 'daemon-spawn.log'));
    const exit = await res.exited;
    assert.notStrictEqual(exit.code, 0);
    assert.match(readFileSync(res.logPath, 'utf8'), /Cannot find module/);
  });

  it('appends across spawns, each under a header line naming who asked and when', async () => {
    const configDir = freshDir();
    const missing = join(configDir, 'does-not-exist.mjs');
    const first = await spawnDetachedDaemon({ configDir, cliEntry: missing });
    await first.exited;
    const second = await spawnDetachedDaemon({ configDir, cliEntry: missing });
    await second.exited;
    const log = readFileSync(first.logPath, 'utf8');
    const headers = log.split(/\r?\n/).filter((l) => l.startsWith('--- daemon spawn requested by pid '));
    assert.equal(headers.length, 2, `one header per spawn, got:\n${log}`);
    for (const h of headers) {
      assert.match(h, new RegExp(`^--- daemon spawn requested by pid ${process.pid} at \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z ---$`));
    }
    assert.equal((log.match(/Cannot find module/g) ?? []).length >= 2, true, 'both children\'s stderr must be in the file (the first was not truncated away)');
  });

  it('starts the log over once it has grown past 256 KiB', async () => {
    const configDir = freshDir();
    const logPath = join(configDir, 'daemon-spawn.log');
    writeFileSync(logPath, `old-marker\n${'x'.repeat(300 * 1024)}\n`);
    const res = await spawnDetachedDaemon({ configDir, cliEntry: join(configDir, 'does-not-exist.mjs') });
    await res.exited;
    const log = readFileSync(logPath, 'utf8');
    assert.ok(!log.includes('old-marker'), 'an oversized log must be truncated before the new spawn');
    assert.ok(log.length < 64 * 1024);
    assert.match(log, /^--- daemon spawn requested by pid /);
  });

  it('returns the exact header line it wrote as logMarker', async () => {
    const configDir = freshDir();
    const res = await spawnDetachedDaemon({ configDir, cliEntry: join(configDir, 'does-not-exist.mjs') });
    await res.exited;
    assert.match(res.logMarker, /^--- daemon spawn requested by pid \d+ at .+ ---$/);
    assert.ok(readFileSync(res.logPath, 'utf8').split(/\r?\n/).includes(res.logMarker));
  });

  it('creates configDir when it does not exist yet', async () => {
    const parent = freshDir();
    const configDir = join(parent, 'not-yet');
    const res = await spawnDetachedDaemon({ configDir, cliEntry: join(parent, 'missing.mjs') });
    await res.exited;
    assert.ok(existsSync(join(configDir, 'daemon-spawn.log')));
  });
});

describe('ensureDaemon failure reporting', () => {
  it('fails fast with the child\'s output when the spawned process died and no daemon is running', async () => {
    const configDir = freshDir();
    const logPath = join(configDir, 'daemon-spawn.log');
    writeFileSync(logPath, 'line one\nboom-marker\n');
    const t0 = Date.now();
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 15_000,
        spawnDaemon: () => ({ exited: Promise.resolve({ code: 1, signal: null }), logPath }),
      }),
      (err) => {
        assert.strictEqual(err.code, 'DAEMON_SPAWN_FAILED');
        assert.match(err.message, /boom-marker/);
        assert.match(err.message, /exit code 1/);
        return true;
      },
    );
    assert.ok(Date.now() - t0 < 5_000, `took ${Date.now() - t0}ms, expected well under the 15s deadline`);
  });

  it('omits the output clause when the log is empty', async () => {
    const configDir = freshDir();
    const logPath = join(configDir, 'daemon-spawn.log');
    writeFileSync(logPath, '');
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 15_000,
        spawnDaemon: () => ({ exited: Promise.resolve({ code: 3, signal: null }), logPath }),
      }),
      (err) => {
        assert.strictEqual(err.code, 'DAEMON_SPAWN_FAILED');
        assert.doesNotMatch(err.message, /Last output/);
        return true;
      },
    );
  });

  it('a spawner that returns nothing still times out as before, with a coded error', async () => {
    const configDir = freshDir();
    await assert.rejects(
      ensureDaemon({ configDir, startTimeoutMs: 600, pollIntervalMs: 50, spawnDaemon: async () => undefined }),
      (err) => {
        assert.match(err.message, /Timed out waiting for daemon startup/);
        assert.strictEqual(err.code, 'DAEMON_START_TIMEOUT');
        return true;
      },
    );
  });

  it('a dead child while another process holds a live lock is NOT a spawn failure (it bowed out)', async () => {
    const configDir = freshDir();
    const lockPath = getLockfilePath(configDir);
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 700,
        pollIntervalMs: 50,
        // First pass sees no lock and launches. The "other daemon" appears while the
        // child is exiting: a live pid (ours) on a port nobody answers on, which
        // getDaemonStatus reports as running but not healthy. status.running is true
        // from the next pass on, so the spawner is called only this once.
        spawnDaemon: () => {
          acquire({
            pid: process.pid,
            uuid: 'bow-out-test-uuid',
            port: 1,
            bearerToken: 'not-a-real-token',
            version: '0.0.0-test',
            startedAt: new Date().toISOString(),
          }, { lockPath });
          return { exited: Promise.resolve({ code: 1, signal: null }), logPath: join(configDir, 'absent.log') };
        },
      }),
      (err) => {
        assert.notStrictEqual(err.code, 'DAEMON_SPAWN_FAILED', 'a live lock holder means the child bowed out');
        assert.strictEqual(err.code, 'DAEMON_START_TIMEOUT');
        return true;
      },
    );
  });

  it('a child that dies silently is reported as "(none)", never as its own header line', async () => {
    const configDir = freshDir();
    const silent = join(configDir, 'silent-exit.mjs');
    writeFileSync(silent, 'process.exit(3);\n');
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 15_000,
        pollIntervalMs: 50,
        spawnDaemon: (o) => spawnDetachedDaemon({ ...o, cliEntry: silent }),
      }),
      (err) => {
        assert.strictEqual(err.code, 'DAEMON_SPAWN_FAILED');
        assert.match(err.message, /exit code 3/);
        assert.match(err.message, /Last output: \(none\)/);
        assert.doesNotMatch(err.message, /daemon spawn requested/);
        return true;
      },
    );
  });

  it('output from an EARLIER spawn in the same log is not quoted for a later one', async () => {
    const configDir = freshDir();
    const earlier = await spawnDetachedDaemon({ configDir, cliEntry: join(configDir, 'does-not-exist.mjs') });
    await earlier.exited;
    assert.match(readFileSync(earlier.logPath, 'utf8'), /Cannot find module/, 'precondition: the log holds the earlier child\'s error');
    const silent = join(configDir, 'silent-exit.mjs');
    writeFileSync(silent, 'process.exit(4);\n');
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 15_000,
        pollIntervalMs: 50,
        spawnDaemon: (o) => spawnDetachedDaemon({ ...o, cliEntry: silent }),
      }),
      (err) => {
        assert.strictEqual(err.code, 'DAEMON_SPAWN_FAILED');
        assert.doesNotMatch(err.message, /Cannot find module/);
        assert.match(err.message, /Last output: \(none\)/);
        return true;
      },
    );
  });

  it('quotes only what the failed child wrote after its own marker', async () => {
    const configDir = freshDir();
    const logPath = join(configDir, 'daemon-spawn.log');
    const marker = '--- daemon spawn requested by pid 1 at 2026-01-01T00:00:00.000Z ---';
    writeFileSync(logPath, `stale-from-before\n${marker}\nfresh-marker\n`);
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 15_000,
        spawnDaemon: () => ({ exited: Promise.resolve({ code: 1, signal: null }), logPath, logMarker: marker }),
      }),
      (err) => {
        assert.match(err.message, /fresh-marker/);
        assert.doesNotMatch(err.message, /stale-from-before/);
        return true;
      },
    );
  });

  it('a timeout with nothing after the marker appends no output clause', async () => {
    const configDir = freshDir();
    const logPath = join(configDir, 'daemon-spawn.log');
    const marker = '--- daemon spawn requested by pid 1 at 2026-01-01T00:00:00.000Z ---';
    writeFileSync(logPath, `stale-from-before\n${marker}\n`);
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 400,
        pollIntervalMs: 50,
        spawnDaemon: () => ({ exited: new Promise(() => {}), logPath, logMarker: marker }),
      }),
      (err) => {
        assert.strictEqual(err.code, 'DAEMON_START_TIMEOUT');
        assert.doesNotMatch(err.message, /Last daemon output/);
        assert.doesNotMatch(err.message, /stale-from-before/);
        return true;
      },
    );
  });

  it('the timeout message carries the last daemon output when there is a log', async () => {
    const configDir = freshDir();
    const logPath = join(configDir, 'daemon-spawn.log');
    writeFileSync(logPath, 'still-booting-marker\n');
    await assert.rejects(
      ensureDaemon({
        configDir,
        startTimeoutMs: 600,
        pollIntervalMs: 50,
        spawnDaemon: () => ({ exited: new Promise(() => {}), logPath }),
      }),
      (err) => {
        assert.strictEqual(err.code, 'DAEMON_START_TIMEOUT');
        assert.match(err.message, /^Timed out waiting for daemon startup in /);
        assert.match(err.message, /Last daemon output: .*still-booting-marker/s);
        return true;
      },
    );
  });
});

describe('getDaemonStatus with a closing daemon', () => {
  it('a live holder whose health says closing:true is running, NOT healthy, with record and health kept', async () => {
    const configDir = freshDir();
    const uuid = 'closing-holder-uuid';
    const http = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, uuid, closing: true, pid: process.pid }));
    });
    await new Promise((r) => http.listen(0, '127.0.0.1', r));
    try {
      acquire({
        pid: process.pid,
        uuid,
        port: http.address().port,
        bearerToken: 'not-a-real-token',
        version: '0.0.0-test',
        startedAt: new Date().toISOString(),
      }, { lockPath: getLockfilePath(configDir) });

      const status = await getDaemonStatus({ configDir, reclaimStale: true });
      assert.equal(status.running, true);
      assert.equal(status.healthy, false);
      assert.equal(status.stale, false);
      assert.equal(status.record?.uuid, uuid, 'identity proofs read the record');
      assert.equal(status.health?.uuid, uuid, 'and the health payload');
      assert.equal(status.health?.closing, true);
      assert.ok(existsSync(getLockfilePath(configDir)), 'a closing daemon\'s lock is never reclaimed');
    } finally {
      await new Promise((r) => http.close(r));
    }
  });

  it('the same holder without closing is healthy (control)', async () => {
    const configDir = freshDir();
    const uuid = 'open-holder-uuid';
    const http = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, uuid, closing: false }));
    });
    await new Promise((r) => http.listen(0, '127.0.0.1', r));
    try {
      acquire({
        pid: process.pid, uuid, port: http.address().port, bearerToken: 'not-a-real-token',
        version: '0.0.0-test', startedAt: new Date().toISOString(),
      }, { lockPath: getLockfilePath(configDir) });
      const status = await getDaemonStatus({ configDir });
      assert.equal(status.healthy, true);
    } finally {
      await new Promise((r) => http.close(r));
    }
  });
});

describe('real detached spawn (source layout)', () => {
  it('ensureDaemon brings a daemon up through the default spawner, and the launcher can stop it', { timeout: 30_000 }, async () => {
    const configDir = freshDir();
    startedConfigDirs.push(configDir);
    // The detached daemon inherits process.env: keep the developer's AIRTABLE_* out of it.
    const conn = await withoutAirtableEnv(() => ensureDaemon({
      configDir,
      startTimeoutMs: 25_000,
      spawnDaemon: async (o) => {
        const r = await spawnDetachedDaemon(o);
        spawnedPids.push(r.pid);
        return r;
      },
    }));
    assert.ok(conn.port > 0, 'daemon reports a port');
    assert.ok(conn.pid > 0, 'daemon reports a pid');
    assert.ok(pidAlive(conn.pid));
    const stopped = await stopDaemon({ configDir });
    assert.strictEqual(stopped.stopped, true);
    const deadline = Date.now() + 5_000;
    while (pidAlive(conn.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(pidAlive(conn.pid), false, 'daemon process is gone');
  });
});
