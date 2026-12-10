import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ensureDaemon, stopDaemon, stopDaemonDeliberately } from '../src/daemon/launcher.js';
import { readStopSentinel } from '../src/daemon/stop-sentinel.js';
import { scrubbedEnv, withoutAirtableEnv } from './scrub-env.js';

/**
 * `daemon stop` has to leave `<home>/daemon.stopped` behind.
 *
 * MCP clients now start the shared daemon on their own (attach-proxy
 * `reacquireDaemon`), and the sentinel is the only thing that tells them the
 * user switched it off. A Stop that leaves no file sticks for as long as it
 * takes the next request from any attached client to find the daemon gone.
 *
 * Driven as a child process (the real `node src/index.js daemon stop` entry
 * point) against a TEMP home. Never point this at the real config dir: without
 * AIRTABLE_USER_MCP_HOME the command would stop the user's own daemon.
 */

const ENTRY = fileURLToPath(new URL('../src/index.js', import.meta.url));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atmcp-daemon-stop-'));
const SENTINEL = path.join(HOME, 'daemon.stopped');
const LOCK = path.join(HOME, 'daemon.lock');

function runCli(...args) {
  return spawnSync(process.execPath, [ENTRY, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    // Scrubbed: `logout` deletes the profile dir, which AIRTABLE_PROFILE_DIR can point at the real one.
    env: scrubbedEnv({ AIRTABLE_USER_MCP_HOME: HOME, AIRTABLE_NO_DAEMON: '1' }),
  });
}

function lockPid() {
  try {
    return JSON.parse(fs.readFileSync(LOCK, 'utf8')).pid;
  } catch {
    return null;
  }
}

before(() => {
  assert.equal(fs.existsSync(ENTRY), true);
});

after(async () => {
  // Never leave a daemon behind, also when an assertion above failed.
  try { await stopDaemon({ configDir: HOME }); } catch { /* best effort */ }
  const pid = lockPid();
  if (pid) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('cli daemon stop', () => {
  it('writes the stop sentinel (by: cli) even when no daemon was running', () => {
    assert.equal(fs.existsSync(LOCK), false, 'precondition: no daemon in the temp home');
    assert.equal(fs.existsSync(SENTINEL), false, 'precondition: no sentinel yet');

    const r = runCli('daemon', 'stop');
    assert.equal(r.status, 0, `daemon stop must exit 0, stderr: ${r.stderr}`);

    assert.equal(fs.existsSync(SENTINEL), true, 'a deliberate stop must leave the sentinel');
    const record = JSON.parse(fs.readFileSync(SENTINEL, 'utf8'));
    assert.equal(record.by, 'cli');
    assert.equal(typeof record.stoppedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(record.stoppedAt)));
  });

  it('a real daemon start clears the sentinel, and daemon stop writes it again', async () => {
    assert.equal(fs.existsSync(SENTINEL), true, 'precondition: sentinel from the previous test');

    await withoutAirtableEnv(() => ensureDaemon({ configDir: HOME, startTimeoutMs: 30_000 }));
    assert.equal(fs.existsSync(LOCK), true, 'the daemon must be up');
    assert.equal(fs.existsSync(SENTINEL), false, 'starting the daemon must clear the sentinel');

    const r = runCli('daemon', 'stop');
    assert.equal(r.status, 0, `daemon stop must exit 0, stderr: ${r.stderr}`);
    assert.equal(fs.existsSync(LOCK), false, 'the daemon must be gone');
    assert.equal(fs.existsSync(SENTINEL), true, 'stopping a RUNNING daemon must leave the sentinel too');
    assert.equal(JSON.parse(fs.readFileSync(SENTINEL, 'utf8')).by, 'cli');
  });

  it('logout stops the daemon but does not leave a sentinel (it is not a request to stay stopped)', () => {
    fs.rmSync(SENTINEL, { force: true });
    const r = runCli('logout');
    assert.equal(r.status, 0, `logout must exit 0, stderr: ${r.stderr}`);
    assert.equal(fs.existsSync(SENTINEL), false);
  });
});

// A Stop must be on disk BEFORE the daemon is asked to go. The daemon releases its
// lock and closes its listener before any "after" write could land; in that
// window an attached client's refused request finds no lock and no sentinel,
// starts a replacement, and that replacement's startDaemon() then deletes the
// sentinel that arrives a moment later.
describe('stopDaemonDeliberately', () => {
  function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'atmcp-deliberate-stop-'));
  }

  it('writes the sentinel before it asks the daemon to stop, and keeps it', async () => {
    const dir = tempDir();
    try {
      let seenAtStop = null;
      const result = await stopDaemonDeliberately({ configDir: dir, by: 'cli' }, {
        stopDaemon: async () => {
          seenAtStop = readStopSentinel({ configDir: dir });
          return { stopped: true, forced: false, pid: 1 };
        },
      });
      assert.ok(seenAtStop, 'the sentinel must exist at the moment shutdown is requested');
      assert.equal(seenAtStop.by, 'cli');
      assert.equal(result.stopped, true);
      assert.ok(readStopSentinel({ configDir: dir }), 'a successful stop keeps the sentinel');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('removes the sentinel again when the stop throws, and rethrows', async () => {
    const dir = tempDir();
    try {
      await assert.rejects(
        stopDaemonDeliberately({ configDir: dir, by: 'cli' }, {
          stopDaemon: async () => { throw new Error('Timed out waiting for daemon shutdown.'); },
        }),
        /Timed out waiting/,
      );
      assert.equal(readStopSentinel({ configDir: dir }), null, 'a failed stop must not leave a sentinel behind');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('removes the sentinel when the stop was refused (a process is still alive)', async () => {
    const dir = tempDir();
    try {
      await stopDaemonDeliberately({ configDir: dir, by: 'cli' }, {
        stopDaemon: async () => ({ stopped: false, forced: false, pid: 7, reason: 'Refusing to force-kill pid 7' }),
      });
      assert.equal(readStopSentinel({ configDir: dir }), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('keeps the sentinel when there was no daemon to stop (the intent is still stay-stopped)', async () => {
    const dir = tempDir();
    try {
      await stopDaemonDeliberately({ configDir: dir, by: 'cli' }, {
        stopDaemon: async () => ({ stopped: false, forced: false, pid: null }),
      });
      assert.ok(readStopSentinel({ configDir: dir }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
