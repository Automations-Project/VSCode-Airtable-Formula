import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';

// `execFileSync` is the ONLY process-control primitive the orphan sweep reaches for
// (process listing on both platforms + taskkill on Windows). Mock just that binding and
// leave the rest of child_process real — `spawn` is still used by _spawnDetached.
const { execFileSyncMock } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn((..._args: unknown[]): string => ''),
}));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFileSync: execFileSyncMock };
});

const { showWarningMessage, mockConfig } = vi.hoisted(() => ({
  showWarningMessage: vi.fn(),
  // Settings a test sets (e.g. 'mcp.sessionCache'); an unset key falls through to the caller's default.
  mockConfig: {} as Record<string, unknown>,
}));

// Mock vscode before importing modules that depend on it
vi.mock('vscode', () => ({
  window: { showWarningMessage },
  EventEmitter: vi.fn(function () { return { event: vi.fn(), fire: vi.fn(), dispose: vi.fn() }; }),
  Disposable: vi.fn(),
  McpHttpServerDefinition: undefined,
  // buildDaemonEnv reads mcp.authMode / mcp.httpClient off the workspace config;
  // return the caller-supplied default so the base env stays at its defaults.
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((key: string, defaultValue?: unknown) => (key in mockConfig ? mockConfig[key] : defaultValue)),
    })),
  },
}));

// RED state — DaemonManager import will fail (module not yet created in 05-06-PLAN.md)
// and createHttpDefinition is not yet exported from registration.ts (05-07-PLAN.md).
import { DaemonManager, DAEMON_TOO_OLD_FOR_STORE, describeDaemonConfigMismatch, isDaemonOlder } from '../mcp/daemon-manager.js';
import { createHttpDefinition } from '../mcp/registration.js';
import { pinOwnPid, useRealPid } from './own-pid.js';

// Test scaffolds for EXT-01 (HTTP definition duck-type) and EXT-03 (buildDaemonEnv)
// Requirements: DAEMON-01, DAEMON-03, DAEMON-07, EXT-01, EXT-03

describe('DaemonManager.buildDaemonEnv', () => {
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;

  beforeEach(() => {
    tmpDir = path.join(os.tmpdir(), 'test-daemon-manager-' + process.pid);
    fs.mkdirSync(tmpDir, { recursive: true });
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
  });

  it('includes AIRTABLE_USER_MCP_HOME set to configDir', () => {
    const result = dm.buildDaemonEnv();
    expect(result.AIRTABLE_USER_MCP_HOME).toBe(tmpDir);
  });

  it('includes AIRTABLE_HEADLESS_ONLY equal to "1"', () => {
    const result = dm.buildDaemonEnv();
    expect(result.AIRTABLE_HEADLESS_ONLY).toBe('1');
  });

  it('sets ELECTRON_RUN_AS_NODE=1 so the Electron host binary runs the daemon as Node', () => {
    // process.execPath in the extension host is the editor's Electron binary;
    // without this flag the spawned child launches the editor instead of the
    // daemon → no lockfile → "Timed out waiting for daemon startup".
    const result = dm.buildDaemonEnv();
    expect(result.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('never injects credential keys into the daemon env (creds go via the endpoint, not env)', () => {
    const result = dm.buildDaemonEnv();
    // The daemon must NEVER receive credentials in its environment — they reach
    // a running daemon only over the bearer-authed /daemon/auth-credentials
    // endpoint (pushAuthCredentials). buildDaemonEnv is transport/config only.
    expect(result.AIRTABLE_EMAIL).toBeUndefined();
    expect(result.AIRTABLE_PASSWORD).toBeUndefined();
    expect(result.AIRTABLE_TOTP_SECRET).toBeUndefined();
    expect(result.AIRTABLE_OTP_SECRET).toBeUndefined();
    expect(result.AIRTABLE_COOKIE).toBeUndefined();
    expect(result.AIRTABLE_CSRF).toBeUndefined();
  });

  it('injects AIRTABLE_BROWSER_IDLE_PARK_MS from browserIdleParkMinutes (default 30 → 1800000)', () => {
    const result = dm.buildDaemonEnv();
    expect(result.AIRTABLE_BROWSER_IDLE_PARK_MS).toBe(String(30 * 60_000));
  });

  describe('AIRTABLE_SESSION_CACHE (airtableFormula.mcp.sessionCache)', () => {
    afterEach(() => { for (const k of Object.keys(mockConfig)) delete mockConfig[k]; });

    it('is absent at the default, so an externally set variable still applies', () => {
      expect('AIRTABLE_SESSION_CACHE' in dm.buildDaemonEnv()).toBe(false);
    });

    it("is absent when the setting is 'off'", () => {
      mockConfig['mcp.sessionCache'] = 'off';
      expect('AIRTABLE_SESSION_CACHE' in dm.buildDaemonEnv()).toBe(false);
    });

    it.each(['secret-store', 'file'])('is injected as %s', (value) => {
      mockConfig['mcp.sessionCache'] = value;
      expect(dm.buildDaemonEnv().AIRTABLE_SESSION_CACHE).toBe(value);
    });

    it('an unknown hand-edited value injects nothing', () => {
      mockConfig['mcp.sessionCache'] = 'yes-please';
      expect('AIRTABLE_SESSION_CACHE' in dm.buildDaemonEnv()).toBe(false);
    });
  });
});

describe('DaemonManager.getDaemonStatus', () => {
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-status-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns running:false when daemon.lock does not exist in configDir', async () => {
    const status = await dm.getDaemonStatus();
    expect(status.running).toBe(false);
  });

  const writeLock = (pid: number, port = 8723) => {
    fs.writeFileSync(path.join(tmpDir, 'daemon.lock'), JSON.stringify({
      pid, uuid: 'uuid-1', port, port_lsp: null, bearerToken: 'tok',
      version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
    }));
  };

  it('flags a STALE lock (dead pid) so ensureDaemon can respawn, without a wasted health fetch', async () => {
    // Regression: a crashed daemon leaves a lockfile with a dead pid. getDaemonStatus used to report
    // running:true/healthy:false for it → ensureDaemon could neither return (unhealthy) nor spawn
    // (its branch required !running) → "Timed out waiting for daemon startup". Now `stale:true` lets
    // ensureDaemon spawn a replacement while `running` stays true so stopDaemon can still reclaim.
    writeLock(999999);
    (dm as any)._isPidAlive = vi.fn(() => false);
    const healthSpy = vi.fn(async () => true);
    (dm as any)._httpHealthCheck = healthSpy;
    const status = await dm.getDaemonStatus();
    expect(status.stale).toBe(true);
    expect(status.running).toBe(true);
    expect(status.healthy).toBe(false);
    expect((dm as any)._isPidAlive).toHaveBeenCalledWith(999999);
    expect(healthSpy).not.toHaveBeenCalled(); // no 2s fetch to a known-dead daemon
  });

  it('keeps stale:false / running:true for a LIVE pid even when unhealthy (a still-starting daemon must not be culled)', async () => {
    writeLock(4242);
    (dm as any)._isPidAlive = vi.fn(() => true);
    (dm as any)._httpHealthCheck = vi.fn(async () => false); // not yet serving
    const status = await dm.getDaemonStatus();
    expect(status.running).toBe(true);
    expect(status.stale).toBe(false);
    expect(status.healthy).toBe(false);
  });
});

describe('DaemonManager.probeHealth', () => {
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-probe-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns false when getDaemonStatus returns running:false', async () => {
    // No daemon.lock in tmpDir — getDaemonStatus returns running:false
    const result = await dm.probeHealth();
    expect(result).toBe(false);
  });
});

describe('DaemonManager.stopDaemon', () => {
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;
  let server: import('http').Server | undefined;

  const writeLock = (port: number, pid = process.pid, token = 'test-token') => {
    fs.writeFileSync(path.join(tmpDir, 'daemon.lock'), JSON.stringify({
      pid, uuid: 'uuid-1', port, port_lsp: null, bearerToken: token,
      version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
    }));
  };
  const lockExists = () => fs.existsSync(path.join(tmpDir, 'daemon.lock'));

  const listen = async (handler: import('http').RequestListener): Promise<number> => {
    const http = await import('http');
    server = http.createServer(handler);
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    return (server!.address() as import('net').AddressInfo).port;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-stop-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
  });

  afterEach(async () => {
    if (server) { await new Promise<void>(r => server!.close(() => r())); server = undefined; }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns stopped:true immediately when no lockfile exists', async () => {
    const result = await dm.stopDaemon();
    expect(result.stopped).toBe(true);
    expect(result.forced).toBe(false);
  });

  it('graceful: waits for the daemon to release its lockfile before resolving', async () => {
    const port = await listen((req, res) => {
      if (req.method === 'POST' && req.url === '/daemon/shutdown') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
        // Simulate the daemon releasing the lock shortly after replying
        setTimeout(() => fs.rmSync(path.join(tmpDir, 'daemon.lock'), { force: true }), 150);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    writeLock(port);

    const result = await dm.stopDaemon();
    expect(result.stopped).toBe(true);
    expect(result.forced).toBe(false);
    expect(lockExists()).toBe(false);
  });

  it('rejected shutdown with PROVEN identity (health echoes lock uuid): escalates to kill', async () => {
    const port = await listen((req, res) => {
      if (req.method === 'GET' && req.url === '/daemon/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, uuid: 'uuid-1' }));
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end('{"error":"Unauthorized"}');
    });
    writeLock(port, 12345, 'stale-token');

    let killed = false;
    (dm as any)._killPid = vi.fn(() => { killed = true; });
    (dm as any)._isPidAlive = vi.fn(() => !killed);

    const result = await dm.stopDaemon();
    expect((dm as any)._killPid).toHaveBeenCalledWith(12345);
    expect(result.stopped).toBe(true);
    expect(result.forced).toBe(true);
    expect(lockExists()).toBe(false);
  });

  it('rejected shutdown WITHOUT proven identity: does NOT kill (PID reuse), reclaims the lock', async () => {
    // Simulates a stale lock whose port was reused by an unrelated HTTP
    // service: it answers (non-2xx) but cannot echo the lockfile uuid.
    const port = await listen((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"Not found"}');
    });
    writeLock(port, process.pid);

    (dm as any)._killPid = vi.fn();
    (dm as any)._isPidAlive = vi.fn(() => true);

    const result = await dm.stopDaemon();
    expect((dm as any)._killPid).not.toHaveBeenCalled();
    expect(result.stopped).toBe(true);
    expect(result.reason).toBeTruthy();
    expect(lockExists()).toBe(false);
  });

  it('accepted shutdown from an impostor (2xx, no uuid proof): does NOT kill, reclaims the lock', async () => {
    // A catch-all local service can 200 a POST /daemon/shutdown while
    // ignoring the bearer header — and it will never release our lockfile.
    const port = await listen((req, res) => {
      res.writeHead(200, { 'Content-Type': req.url === '/daemon/health' ? 'text/html' : 'application/json' });
      res.end(req.url === '/daemon/health' ? '<html>not the daemon</html>' : '{"ok":true}');
    });
    writeLock(port, process.pid);
    (dm as any)._stopWaitMs = 300;
    (dm as any)._killPid = vi.fn();
    (dm as any)._isPidAlive = vi.fn(() => true);

    const result = await dm.stopDaemon();
    expect((dm as any)._killPid).not.toHaveBeenCalled();
    expect(result.stopped).toBe(true);
    expect(result.reason).toBeTruthy();
    expect(lockExists()).toBe(false);
  });

  it('accepted shutdown but wedged daemon (uuid proven): escalates to kill', async () => {
    const port = await listen((req, res) => {
      if (req.method === 'GET' && req.url === '/daemon/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, uuid: 'uuid-1' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      // Wedged: never releases the lockfile
    });
    writeLock(port, 23456);
    (dm as any)._stopWaitMs = 300;
    let killed = false;
    (dm as any)._killPid = vi.fn(() => { killed = true; });
    (dm as any)._isPidAlive = vi.fn(() => !killed);

    const result = await dm.stopDaemon();
    expect((dm as any)._killPid).toHaveBeenCalledWith(23456);
    expect(result.stopped).toBe(true);
    expect(result.forced).toBe(true);
    expect(lockExists()).toBe(false);
  });

  it('unreachable daemon with dead pid: reclaims the stale lock without killing anything', async () => {
    writeLock(1, 999_999); // port 1 — nothing listening
    (dm as any)._killPid = vi.fn();
    (dm as any)._isPidAlive = vi.fn(() => false);

    const result = await dm.stopDaemon();
    expect((dm as any)._killPid).not.toHaveBeenCalled();
    expect(result.stopped).toBe(true);
    expect(lockExists()).toBe(false);
  });

  it('unreachable daemon with live pid: does NOT kill (PID-reuse safety) but reclaims the lock', async () => {
    writeLock(1, process.pid);
    (dm as any)._killPid = vi.fn();
    (dm as any)._isPidAlive = vi.fn(() => true);

    const result = await dm.stopDaemon();
    expect((dm as any)._killPid).not.toHaveBeenCalled();
    expect(result.stopped).toBe(true);
    expect(result.reason).toBeTruthy();
    expect(lockExists()).toBe(false);
  });
});

describe('DaemonManager.forceStop', () => {
  it('sweeps orphaned processes after the lock-based stop and reports the count', async () => {
    const dm = new DaemonManager('/tmp/x', '/tmp/y');
    (dm as any).stopDaemon = vi.fn(async () => ({ stopped: true, forced: false }));
    (dm as any)._sweepOrphans = vi.fn(() => ({ killed: [11, 22, 33], skipped: [] }));
    (dm as any)._reclaimLockfile = vi.fn();

    const r = await dm.forceStop();
    expect((dm as any)._sweepOrphans).toHaveBeenCalled();
    expect(r.stopped).toBe(true);
    expect(r.forced).toBe(true);
    expect(r.reason).toMatch(/3/);
    expect(r.killedOrphans).toEqual([11, 22, 33]);
    expect(r.skippedUnowned).toEqual([]);
  });

  it('returns the lock-based result unchanged when nothing stray is found', async () => {
    const dm = new DaemonManager('/tmp/x', '/tmp/y');
    (dm as any).stopDaemon = vi.fn(async () => ({ stopped: true, forced: false }));
    (dm as any)._sweepOrphans = vi.fn(() => ({ killed: [], skipped: [] }));
    (dm as any)._reclaimLockfile = vi.fn();

    const r = await dm.forceStop();
    expect(r.forced).toBe(false);
    expect(r.reason).toBeUndefined();
    expect(r.killedOrphans).toEqual([]);
    expect(r.skippedUnowned).toEqual([]);
  });

  it('surfaces unowned-but-daemon-looking processes through StopResult without claiming they were killed', async () => {
    const dm = new DaemonManager('/tmp/x', '/tmp/y');
    (dm as any).stopDaemon = vi.fn(async () => ({ stopped: true, forced: false }));
    (dm as any)._sweepOrphans = vi.fn(() => ({
      killed: [],
      skipped: [{ pid: 4242, commandLine: 'node /opt/other/index.mjs daemon start' }],
    }));
    (dm as any)._reclaimLockfile = vi.fn();

    const r = await dm.forceStop();
    // Nothing was killed → not "forced".
    expect(r.forced).toBe(false);
    expect(r.killedOrphans).toEqual([]);
    expect(r.skippedUnowned).toEqual([{ pid: 4242, commandLine: 'node /opt/other/index.mjs daemon start' }]);
    expect(r.reason).toMatch(/left running/i);
    expect(r.reason).toMatch(/4242/);
  });
});

describe('DaemonManager._parseProcessList', () => {
  pinOwnPid();
  it('extracts unique positive pids + command lines from PowerShell tab-separated output', () => {
    const dm = new DaemonManager('/tmp/x', '/tmp/y');
    const out = '1234\tC:\\a\\index.mjs daemon start\r\n5678\tchrome.exe --x\r\n1234\tdupe\r\n';
    expect((dm as any)._parseProcessList(out)).toEqual([
      { pid: 1234, commandLine: 'C:\\a\\index.mjs daemon start' },
      { pid: 5678, commandLine: 'chrome.exe --x' },
    ]);
  });

  it('extracts pids + args from `ps -A -o pid= -o args=` space-separated output', () => {
    const dm = new DaemonManager('/tmp/x', '/tmp/y');
    const out = '  901 node /opt/a/index.mjs daemon start\n 1002 /usr/bin/chrome --user-data-dir=/x\n';
    expect((dm as any)._parseProcessList(out)).toEqual([
      { pid: 901, commandLine: 'node /opt/a/index.mjs daemon start' },
      { pid: 1002, commandLine: '/usr/bin/chrome --user-data-dir=/x' },
    ]);
  });

  it('returns empty array when there are no matches', () => {
    const dm = new DaemonManager('/tmp/x', '/tmp/y');
    expect((dm as any)._parseProcessList('No Instance(s) Available.')).toEqual([]);
    expect((dm as any)._parseProcessList('')).toEqual([]);
  });

  it('never yields our own pid (self-kill guard at the parse boundary)', () => {
    const dm = new DaemonManager('/tmp/x', '/tmp/y');
    const out = `${process.pid}\tnode /tmp/y/dist/mcp/index.mjs daemon start\n77\tother\n`;
    expect((dm as any)._parseProcessList(out)).toEqual([{ pid: 77, commandLine: 'other' }]);
  });
});

/**
 * B4 — ownership-scoped orphan sweep.
 *
 * The sweep used to kill by an UNSCOPED command-line substring match
 * (`%index.mjs%daemon%start%` / `index\.mjs.*daemon.*start`) and escalate with
 * `taskkill /T /F` — force-killing an unrelated Node process *and its whole process tree*
 * whenever its argv merely contained those fragments. These tests pin the replacement:
 * kill ONLY on positive attribution to this extension install; report everything else.
 */
describe('DaemonManager._sweepOrphans — ownership-scoped matching', () => {
  pinOwnPid();
  const WIN_ROOT = 'C:\\Users\\admin\\.vscode\\extensions\\nskha.airtable-formula-2.1.32';
  const POSIX_ROOT = '/home/u/.vscode/extensions/nskha.airtable-formula-2.1.32';
  /** configDir (`AIRTABLE_USER_MCP_HOME`) — `<configDir>/.chrome-profile` is the owned profile. */
  const WIN_CFG = 'C:\\Users\\admin\\.airtable-user-mcp';
  const POSIX_CFG = '/home/u/.airtable-user-mcp';
  const WIN_PROFILE = `${WIN_CFG}\\.chrome-profile`;
  const POSIX_PROFILE = `${POSIX_CFG}/.chrome-profile`;

  /**
   * Build a manager whose process listing is fixed and whose kill primitive is recorded.
   * `_listProcesses` and `_killTree` are the two process primitives — everything else is
   * pure matching logic running for real.
   */
  const sweep = (
    extensionPath: string,
    processes: Array<{ pid: number; commandLine: string }>,
    platform: NodeJS.Platform = 'win32',
    // Criterion (b) resolves the owned browser profile as `<configDir>/.chrome-profile`, so the
    // profile-holder cases must pass the configDir their command lines are written against.
    configDir = '/tmp/cfg',
  ) => {
    const dm = new DaemonManager(configDir, extensionPath);
    const listed = vi.fn(() => processes);
    const killTree = vi.fn();
    (dm as any)._listProcesses = listed;
    (dm as any)._killTree = killTree;
    const result = (dm as any)._sweepOrphans(platform) as {
      killed: number[];
      skipped: Array<{ pid: number; commandLine: string }>;
    };
    return { result, killTree, killedPids: killTree.mock.calls.map(c => c[0] as number) };
  };

  // ── Positive: the real bundled path this install spawns ────────────────────

  it('POSITIVE (Windows): kills the process running THIS install\'s bundled dist\\mcp\\index.mjs', () => {
    const { result, killedPids } = sweep(WIN_ROOT, [
      { pid: 4001, commandLine: `"C:\\Program Files\\Microsoft VS Code\\Code.exe" "${WIN_ROOT}\\dist\\mcp\\index.mjs" daemon start` },
    ]);
    expect(killedPids).toEqual([4001]);
    expect(result.killed).toEqual([4001]);
    expect(result.skipped).toEqual([]);
  });

  it('POSITIVE (POSIX): kills the `/`-separated equivalent', () => {
    const { result, killedPids } = sweep(
      POSIX_ROOT,
      [{ pid: 4002, commandLine: `node ${POSIX_ROOT}/dist/mcp/index.mjs daemon start` }],
      'linux',
    );
    expect(killedPids).toEqual([4002]);
    expect(result.killed).toEqual([4002]);
    expect(result.skipped).toEqual([]);
  });

  it('POSITIVE (Windows): matches case-insensitively and across \\ vs / separators', () => {
    const { killedPids } = sweep(WIN_ROOT, [
      // Windows argv can arrive with either separator and any casing — both are the same file.
      { pid: 4003, commandLine: `code.exe C:/USERS/ADMIN/.VSCODE/EXTENSIONS/NSKHA.AIRTABLE-FORMULA-2.1.32/DIST/MCP/INDEX.MJS daemon start` },
    ]);
    expect(killedPids).toEqual([4003]);
  });

  it('POSITIVE: a quoted argv path (spaces in the install root) still matches', () => {
    const spaced = 'C:\\Users\\a b\\.vscode\\extensions\\nskha.airtable-formula-2.1.32';
    const { killedPids } = sweep(spaced, [
      { pid: 4004, commandLine: `"C:\\Code.exe" "${spaced}\\dist\\mcp\\index.mjs" daemon start` },
    ]);
    expect(killedPids).toEqual([4004]);
  });

  // ── Negative: the exact cases the old unscoped pattern force-killed ─────────

  it('NEGATIVE (Windows): an unrelated project\'s `index.mjs --daemon start` is NOT killed and IS reported as unowned', () => {
    const cmd = 'node C:\\other\\project\\dist\\index.mjs --daemon start';
    const { result, killTree } = sweep(WIN_ROOT, [{ pid: 5001, commandLine: cmd }]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped).toEqual([{ pid: 5001, commandLine: cmd }]);
  });

  it('NEGATIVE (POSIX): `node /opt/other/index.mjs daemon start` is NOT killed and IS reported as unowned', () => {
    const cmd = 'node /opt/other/index.mjs daemon start';
    const { result, killTree } = sweep(POSIX_ROOT, [{ pid: 5002, commandLine: cmd }], 'linux');
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped).toEqual([{ pid: 5002, commandLine: cmd }]);
  });

  it('NEGATIVE (adjacent name): `…/dist/mcp/index.mjs.bak` and a sibling install root are NOT killed', () => {
    const sibling = 'C:\\Users\\admin\\.vscode\\extensions\\nskha.airtable-formula-2.1.31';
    const { result, killTree } = sweep(WIN_ROOT, [
      // Longer filename that merely STARTS with our entry path.
      { pid: 5003, commandLine: `node ${WIN_ROOT}\\dist\\mcp\\index.mjs.bak daemon start` },
      { pid: 5004, commandLine: `node ${WIN_ROOT}\\dist\\mcp\\index.mjson daemon start` },
      // A different extension install root (previous version) — not ours to kill.
      { pid: 5005, commandLine: `node ${sibling}\\dist\\mcp\\index.mjs daemon start` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped.map(p => p.pid)).toEqual([5003, 5004, 5005]);
  });

  it('NEGATIVE (our file as someone else\'s ARGUMENT): `code <bundled path>` is NOT killed', () => {
    // THE hazard the path-only criterion had: our bundled file merely MENTIONED in another
    // process's argv. `taskkill /T /F` here takes the user's editor, their unsaved work, and the
    // extension host running this sweep. Ownership requires the daemon/start subcommand shape
    // that _spawnDetached always emits, proving the process is RUNNING the file, not naming it.
    const { result, killTree } = sweep(WIN_ROOT, [
      { pid: 9001, commandLine: `"C:\\Program Files\\Microsoft VS Code\\Code.exe" "${WIN_ROOT}\\dist\\mcp\\index.mjs"` },
      { pid: 9002, commandLine: `node --check ${WIN_ROOT}\\dist\\mcp\\index.mjs` },
      { pid: 9003, commandLine: `rg --files-with-matches daemon ${WIN_ROOT}\\dist\\mcp\\index.mjs` },
      // Explorer double-click / default-app open.
      { pid: 9004, commandLine: `"C:\\Windows\\System32\\NOTEPAD.EXE" ${WIN_ROOT}\\dist\\mcp\\index.mjs` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('NEGATIVE (flag VALUE): ordinary tooling carrying our entry after `=` is neither killed nor reported', () => {
    // Criterion (a) used to accept `=` before its path match ("a path may follow `=`"), and
    // `_hasDaemonStartShape` was a substring scan in which `daemonize` satisfied `daemon` and
    // `restart` satisfied `start`. Together those force-killed real backup/search/editor tools
    // WITH THEIR PROCESS TREES. Neither half is enough on its own — both are pinned here.
    const E = `${POSIX_ROOT}/dist/mcp/index.mjs`;
    const cmds = [
      `rsync -a --exclude=${E} /home/u/daemonize/restart/ /mnt/b`,
      `tar --exclude=${E} -cf b.tar /srv/daemonize/restart`,
      `rg --file=${E} "daemon" /srv/startup`,
      `node --require=${E} ./daemon-start.js`,
      `grep -r --include=${E} "daemon start" .`,
      `code --extensions-dir=${E} /home/u/notes/daemon/start.md`,
    ];
    const { result, killTree } = sweep(
      POSIX_ROOT,
      cmds.map((commandLine, i) => ({ pid: 9120 + i, commandLine })),
      'linux',
    );
    expect(killTree).not.toHaveBeenCalled();
    // Not merely un-killed: not even named in the "left running" notice, because our entry is a
    // FLAG VALUE in every one of them.
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('NEGATIVE (substring subcommands): `daemonize`/`restart` do not satisfy `daemon`/`start`', () => {
    const E = `${POSIX_ROOT}/dist/mcp/index.mjs`;
    const { result, killTree } = sweep(POSIX_ROOT, [
      // Our entry as a BARE token this time — only the token-shape rule stands between these and
      // a kill, so this is the half of the fix the boundary change cannot cover.
      { pid: 9130, commandLine: `node ${E} daemonize restart` },
      { pid: 9131, commandLine: `node ${E} daemonize --restart-now` },
      { pid: 9132, commandLine: `node ${E} start daemon` },
    ], 'linux');
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
  });

  it('POSITIVE (unchanged): the exact `<entry> daemon start` shape we spawn still attributes', () => {
    const { killedPids } = sweep(POSIX_ROOT, [
      { pid: 9140, commandLine: `node ${POSIX_ROOT}/dist/mcp/index.mjs daemon start` },
      { pid: 9141, commandLine: `node ${POSIX_ROOT}/dist/mcp/index.mjs daemon start --port 8723` },
    ], 'linux');
    expect(killedPids).toEqual([9140, 9141]);
  });

  it('NEGATIVE (trailing `=`): `…/index.mjs=1` is a DIFFERENT file and is NOT killed', () => {
    // Criterion (a)'s half of the same boundary bug: `=` was accepted as a trailing boundary, so
    // any longer path formed by appending `=<anything>` matched our bundled entry.
    const { result, killTree } = sweep(WIN_ROOT, [
      { pid: 9110, commandLine: `node ${WIN_ROOT}\\dist\\mcp\\index.mjs=1 daemon start` },
      { pid: 9111, commandLine: `node ${WIN_ROOT}\\dist\\mcp\\index.mjs=backup daemon start` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped.map(p => p.pid)).toEqual([9110, 9111]);
  });

  it('NEGATIVE (path-suffix): a LONGER path that merely ENDS with our bundled path is NOT killed', () => {
    // Pins the leading-boundary half of _containsPathToken. Extended-length (`\\?\C:\…`) and
    // mounted-copy forms are the same bytes with a prefix — matching them would mean any path
    // whose tail equals ours is "ours".
    const { result, killTree } = sweep(WIN_ROOT, [
      { pid: 9101, commandLine: `node \\\\?\\${WIN_ROOT}\\dist\\mcp\\index.mjs daemon start` },
      { pid: 9102, commandLine: `node C:\\snapshots\\${WIN_ROOT.replace(/^C:\\/, '')}\\dist\\mcp\\index.mjs daemon start` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped.map(p => p.pid)).toEqual([9101, 9102]);
  });

  it('NEGATIVE (path-suffix, POSIX): `/mnt/backup` + our root is NOT killed', () => {
    const { result, killTree } = sweep(
      POSIX_ROOT,
      [{ pid: 9103, commandLine: `node /mnt/backup${POSIX_ROOT}/dist/mcp/index.mjs daemon start` }],
      'linux',
    );
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped.map(p => p.pid)).toEqual([9103]);
  });

  it('FAIL-SAFE: a matched-but-unverifiable process is left ALIVE and appears in the skipped report', () => {
    // Looks exactly like our daemon (Electron host + dist/mcp/index.mjs + daemon start) but the
    // install root is somebody else's. Ambiguity must resolve to NOT killing.
    const cmd = 'Code.exe D:\\somewhere\\else\\dist\\mcp\\index.mjs daemon start';
    const { result, killTree } = sweep(WIN_ROOT, [{ pid: 5006, commandLine: cmd }]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped).toEqual([{ pid: 5006, commandLine: cmd }]);
  });

  it('FAIL-SAFE: an empty / relative extensionPath yields NO bundled-path kills (no bare `dist/mcp/index.mjs` match)', () => {
    for (const root of ['', '   ', 'dist-relative', './rel']) {
      const { result, killTree } = sweep(root, [
        { pid: 5007, commandLine: 'node dist/mcp/index.mjs daemon start' },
        { pid: 5008, commandLine: 'node /srv/app/dist/mcp/index.mjs daemon start' },
      ], 'linux');
      expect(killTree).not.toHaveBeenCalled();
      expect(result.killed).toEqual([]);
      expect(result.skipped.map(p => p.pid)).toEqual([5007, 5008]);
    }
  });

  it('never kills our own pid even if its command line would match', () => {
    const { result, killTree } = sweep(WIN_ROOT, [
      { pid: process.pid, commandLine: `node ${WIN_ROOT}\\dist\\mcp\\index.mjs daemon start` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
  });

  it('reports nothing for ordinary processes (no false "unowned" noise)', () => {
    const { result, killTree } = sweep(WIN_ROOT, [
      { pid: 6001, commandLine: 'C:\\Windows\\explorer.exe' },
      { pid: 6002, commandLine: 'node C:\\proj\\server.js --start' },
      { pid: 6003, commandLine: '"C:\\Program Files\\Google\\Chrome\\chrome.exe" --user-data-dir=C:\\Users\\admin\\AppData\\Local\\Google\\Chrome' },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('returns an empty result (killing nothing) when process enumeration fails', () => {
    const dm = new DaemonManager('/tmp/cfg', WIN_ROOT);
    (dm as any)._listProcesses = vi.fn(() => { throw new Error('powershell.exe not found'); });
    const killTree = vi.fn();
    (dm as any)._killTree = killTree;
    expect((dm as any)._sweepOrphans('win32')).toEqual({ killed: [], skipped: [] });
    expect(killTree).not.toHaveBeenCalled();
  });

  // ── Chrome-profile criterion (b) — must keep working after the hardening ────

  it('CHROME PROFILE: still kills a Chromium squatting ~/.airtable-user-mcp/.chrome-profile (Windows)', () => {
    const { result, killedPids } = sweep(WIN_ROOT, [
      { pid: 7001, commandLine: `"C:\\Program Files\\Google\\Chrome\\chrome.exe" --user-data-dir=${WIN_PROFILE} --headless` },
    ], 'win32', WIN_CFG);
    expect(killedPids).toEqual([7001]);
    expect(result.killed).toEqual([7001]);
  });

  it('CHROME PROFILE: still kills the POSIX equivalent, including helper processes', () => {
    const { killedPids } = sweep(POSIX_ROOT, [
      { pid: 7002, commandLine: `/opt/chromium --user-data-dir=${POSIX_PROFILE}` },
      { pid: 7003, commandLine: `/opt/chromium --type=renderer --user-data-dir=${POSIX_PROFILE}` },
    ], 'linux', POSIX_CFG);
    expect(killedPids).toEqual([7002, 7003]);
  });

  it('CHROME PROFILE: NOT widened — `.chrome-profile` alone, or `.airtable-user-mcp` alone, never kills', () => {
    const { result, killTree } = sweep(WIN_ROOT, [
      // Some other app's Chrome profile dir.
      { pid: 7004, commandLine: 'chrome.exe --user-data-dir=C:\\Users\\admin\\.other-app\\.chrome-profile' },
      // The user simply has our CONFIG file open in an editor / tailing a log.
      { pid: 7005, commandLine: 'Code.exe C:\\Users\\admin\\.airtable-user-mcp\\tools-config.json' },
      // Right fragments, WRONG ORDER — the original filter was ordered, keep it ordered.
      { pid: 7006, commandLine: 'chrome.exe --user-data-dir=C:\\x\\.chrome-profile\\.airtable-user-mcp' },
    ], 'win32', WIN_CFG);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  // ── Metacharacters in the install path must not change match semantics ──────

  it('ESCAPING: a path containing % _ [ ] . and a space matches literally and nothing else', () => {
    // Every character here is a metacharacter in at least one of the languages the old
    // implementation interpolated the path into: WQL LIKE (`%`, `_`, `[`) or a pkill ERE
    // (`.`, `[`, `\`). If any of them were still interpreted, the near-misses below would match.
    const root = 'C:\\Users\\a b\\.vscode\\extensions\\pub.name-1.0_x[1]%';
    const { result, killedPids } = sweep(root, [
      { pid: 8001, commandLine: `"C:\\Code.exe" "${root}\\dist\\mcp\\index.mjs" daemon start` },
      // `.` interpreted as regex "any char"
      { pid: 8002, commandLine: `node C:\\Users\\a b\\.vscode\\extensions\\pubXname-1.0_x[1]%\\dist\\mcp\\index.mjs daemon start` },
      // `[1]` interpreted as a regex/WQL character class matching `1`
      { pid: 8003, commandLine: `node C:\\Users\\a b\\.vscode\\extensions\\pub.name-1.0_x1%\\dist\\mcp\\index.mjs daemon start` },
      // `_` interpreted as the WQL single-character wildcard
      { pid: 8004, commandLine: `node C:\\Users\\a b\\.vscode\\extensions\\pub.name-1.0Zx[1]%\\dist\\mcp\\index.mjs daemon start` },
      // `%` interpreted as the WQL multi-character wildcard
      { pid: 8005, commandLine: `node C:\\Users\\a b\\.vscode\\extensions\\pub.name-1.0_x[1]-AND-MORE\\dist\\mcp\\index.mjs daemon start` },
    ]);
    expect(killedPids).toEqual([8001]);
    expect(result.killed).toEqual([8001]);
    expect(result.skipped.map(p => p.pid)).toEqual([8002, 8003, 8004, 8005]);
  });
});

/**
 * Criterion (b) — the browser-profile half of ownership.
 *
 * It used to be a two-fragment substring scan (`.airtable-user-mcp` … `.chrome-profile`, in
 * order) with NO executable requirement and NO argument matching, mis-documented as "already
 * correctly scoped". Anything whose command line merely MENTIONED the profile path — an editor
 * with `…/.chrome-profile/Default/Preferences` open, a `grep`/`rg` over the config dir, a file
 * manager, a backup job — was force-killed with its whole process tree by the dashboard Stop
 * button. These tests pin the replacement: kill ONLY a Chrome-family image that carries the EXACT
 * `--user-data-dir=<configDir>/.chrome-profile` argv token. Every case appears in both Windows
 * and POSIX command-line form.
 */
describe('DaemonManager._sweepOrphans — criterion (b): Chrome-family image AND exact --user-data-dir', () => {
  pinOwnPid();
  const WIN_ROOT = 'C:\\Users\\admin\\.vscode\\extensions\\nskha.airtable-formula-2.1.32';
  const POSIX_ROOT = '/home/u/.vscode/extensions/nskha.airtable-formula-2.1.32';
  const WIN_CFG = 'C:\\Users\\admin\\.airtable-user-mcp';
  const POSIX_CFG = '/home/u/.airtable-user-mcp';
  const WIN_PROFILE = `${WIN_CFG}\\.chrome-profile`;
  const POSIX_PROFILE = `${POSIX_CFG}/.chrome-profile`;

  const sweep = (
    configDir: string,
    processes: Array<{ pid: number; commandLine: string }>,
    platform: NodeJS.Platform,
    extensionPath: string,
  ) => {
    const dm = new DaemonManager(configDir, extensionPath);
    const killTree = vi.fn();
    (dm as any)._listProcesses = vi.fn(() => processes);
    (dm as any)._killTree = killTree;
    const result = (dm as any)._sweepOrphans(platform) as {
      killed: number[];
      skipped: Array<{ pid: number; commandLine: string }>;
    };
    return { result, killTree, killedPids: killTree.mock.calls.map(c => c[0] as number) };
  };
  const win = (processes: Array<{ pid: number; commandLine: string }>) =>
    sweep(WIN_CFG, processes, 'win32', WIN_ROOT);
  const posix = (processes: Array<{ pid: number; commandLine: string }>) =>
    sweep(POSIX_CFG, processes, 'linux', POSIX_ROOT);

  // ── POSITIVE: a real Chrome-family process on our exact profile IS killed ───

  it('POSITIVE (Windows): every Chrome-family image we can launch, on the exact profile, IS killed', () => {
    const { result, killedPids } = win([
      { pid: 1001, commandLine: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=${WIN_PROFILE} --headless` },
      { pid: 1002, commandLine: `"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --user-data-dir=${WIN_PROFILE}` },
      // patchright's downloaded chromium + its headless shell.
      { pid: 1003, commandLine: `"C:\\Users\\admin\\AppData\\Local\\ms-playwright\\chromium-1187\\chrome-win64\\chrome.exe" --user-data-dir=${WIN_PROFILE}` },
      { pid: 1004, commandLine: `"C:\\Users\\admin\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1187\\chrome-headless-shell-win64\\chrome-headless-shell.exe" --user-data-dir=${WIN_PROFILE}` },
      // Brave — browser-detect hands patchright its executablePath with channel 'chromium'.
      { pid: 1005, commandLine: `"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe" --user-data-dir=${WIN_PROFILE}` },
      // An unquoted image path with NO spaces still attributes.
      { pid: 1006, commandLine: `C:\\chrome\\chrome.exe --user-data-dir=${WIN_PROFILE}` },
    ]);
    expect(killedPids).toEqual([1001, 1002, 1003, 1004, 1005, 1006]);
    expect(result.skipped).toEqual([]);
  });

  it('NARROWED (Windows): an UNQUOTED image path CONTAINING SPACES is reported, not killed', () => {
    // Deliberate narrowing, not an oversight. `C:\Program Files\…\chrome.exe --flag` is
    // byte-for-byte the same shape as `C:\Windows\System32\notepad.exe x\chrome.exe --flag`, so
    // accepting the first means accepting the second — a false KILL of an editor. Every launcher
    // that matters (Node child_process, shortcuts, the Start menu) quotes an argv[0] containing
    // spaces, and the quoted form (pid 1001 above) still attributes; the unquoted hand-typed form
    // degrades to the fail-safe disposition instead.
    const cmd = `C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe --user-data-dir=${WIN_PROFILE}`;
    const { result, killTree } = win([{ pid: 1007, commandLine: cmd }]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [{ pid: 1007, commandLine: cmd }] });
  });

  it('POSITIVE (POSIX): system chrome/chromium/edge/brave, the mac app bundles and helpers, ARE killed', () => {
    const { result, killedPids } = posix([
      { pid: 2001, commandLine: `/opt/google/chrome/chrome --user-data-dir=${POSIX_PROFILE}` },
      { pid: 2002, commandLine: `/usr/bin/chromium-browser --user-data-dir=${POSIX_PROFILE}` },
      { pid: 2003, commandLine: `/opt/microsoft/msedge/msedge --user-data-dir=${POSIX_PROFILE}` },
      { pid: 2004, commandLine: `/usr/bin/brave-browser --user-data-dir=${POSIX_PROFILE}` },
      // patchright download layouts: linux `chrome-linux64/chrome`, arm64 `headless_shell`.
      { pid: 2005, commandLine: `/home/u/.cache/ms-playwright/chromium-1187/chrome-linux64/chrome --user-data-dir=${POSIX_PROFILE}` },
      { pid: 2006, commandLine: `/home/u/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell --user-data-dir=${POSIX_PROFILE}` },
      // macOS: app-bundle executables have SPACES in the image name, and helpers carry the flag too.
      { pid: 2007, commandLine: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${POSIX_PROFILE}` },
      { pid: 2008, commandLine: `/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/140/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper (Renderer) --type=renderer --user-data-dir=${POSIX_PROFILE}` },
      { pid: 2009, commandLine: `/Users/u/Library/Caches/ms-playwright/chromium-1187/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --user-data-dir=${POSIX_PROFILE}` },
    ]);
    expect(killedPids).toEqual([2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009]);
    expect(result.skipped).toEqual([]);
  });

  it('POSITIVE: a quoted argv (spaces in the config dir) and mixed case/separators still match', () => {
    const cfg = 'C:\\Users\\A B\\.airtable-user-mcp';
    const profile = `${cfg}\\.chrome-profile`;
    const { killedPids } = sweep(cfg, [
      // Node quotes the WHOLE argument when its value contains a space.
      { pid: 3001, commandLine: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=${profile}"` },
      // Only the VALUE quoted.
      { pid: 3002, commandLine: `chrome.exe --user-data-dir="${profile}"` },
      // Same file, other separator + other casing.
      { pid: 3003, commandLine: 'CHROME.EXE --user-data-dir=C:/USERS/A B/.AIRTABLE-USER-MCP/.CHROME-PROFILE' },
      // Trailing separator is the same directory.
      { pid: 3004, commandLine: `chrome.exe --user-data-dir=${profile}\\` },
    ], 'win32', WIN_ROOT);
    expect(killedPids).toEqual([3001, 3002, 3003, 3004]);
  });

  it('POSITIVE (POSIX): single-quoted value form still matches', () => {
    const { killedPids } = posix([
      { pid: 3005, commandLine: `/usr/bin/chromium --user-data-dir='${POSIX_PROFILE}'` },
    ]);
    expect(killedPids).toEqual([3005]);
  });

  it('POSITIVE (Windows): a BARE image with a whole-argument-quoted flag matches', () => {
    // Node quotes the whole argument when its value contains a space; the image itself may still
    // arrive unquoted. Pinning the shape explicitly — the other quoted cases all quote the image.
    const { killedPids } = win([
      { pid: 3006, commandLine: `chrome.exe "--user-data-dir=${WIN_PROFILE}"` },
      { pid: 3007, commandLine: `msedge.exe '--user-data-dir=${WIN_PROFILE}'` },
    ]);
    expect(killedPids).toEqual([3006, 3007]);
  });

  it('POSITIVE: a LEADING exec wrapper (env/nohup/xvfb-run) still resolves to the browser image', () => {
    // The wrapper execs the real browser, so argv[0] is the wrapper while the process IS ours.
    const { killedPids } = posix([
      { pid: 3101, commandLine: `env chrome --user-data-dir=${POSIX_PROFILE}` },
      { pid: 3102, commandLine: `xvfb-run /usr/bin/chromium --user-data-dir=${POSIX_PROFILE}` },
      { pid: 3103, commandLine: `nohup /opt/google/chrome/chrome --user-data-dir=${POSIX_PROFILE}` },
      { pid: 3104, commandLine: `/usr/bin/env /usr/bin/chromium-browser --user-data-dir=${POSIX_PROFILE}` },
    ]);
    expect(killedPids).toEqual([3101, 3102, 3103, 3104]);
  });

  // ── NEGATIVE: a browser-NAMED FILE as another program's argument ────────────

  it('NEGATIVE (Windows): a chrome-NAMED file passed to another program is NOT killed (it is not the image)', () => {
    // The image conjunct means argv[0], not "some pre-flag token that happens to be chrome-named".
    // Each of these carries our EXACT profile flag, so only the image test can save them.
    const cmds = [
      `NOTEPAD.EXE C:\\x\\chrome --user-data-dir=${WIN_PROFILE}`,
      `notepad.exe "C:\\x\\Google Chrome" --user-data-dir=${WIN_PROFILE}`,
      `node C:\\tools\\chrome --user-data-dir=${WIN_PROFILE}`,
      `"C:\\Program Files\\Microsoft VS Code\\Code.exe" C:\\x\\chromium --user-data-dir=${WIN_PROFILE}`,
    ];
    const { result, killTree } = win(cmds.map((commandLine, i) => ({ pid: 9001 + i, commandLine })));
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    // Fail-safe: they hold our exact profile, so they are REPORTED rather than silently ignored.
    expect(result.skipped.map(p => p.pid)).toEqual([9001, 9002, 9003, 9004]);
  });

  it('NEGATIVE (POSIX): a chrome-NAMED file passed to vim/node/python is NOT killed (it is not the image)', () => {
    const cmds = [
      `vim /home/u/chrome --user-data-dir=${POSIX_PROFILE}`,
      `vim ./chrome --user-data-dir=${POSIX_PROFILE}`,
      `node /home/u/tools/chrome --user-data-dir=${POSIX_PROFILE}`,
      `python3 /opt/x/chromium --user-data-dir=${POSIX_PROFILE}`,
      `less "/home/u/Google Chrome" --user-data-dir=${POSIX_PROFILE}`,
    ];
    const { result, killTree } = posix(cmds.map((commandLine, i) => ({ pid: 9101 + i, commandLine })));
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    expect(result.skipped.map(p => p.pid)).toEqual([9101, 9102, 9103, 9104, 9105]);
  });

  /**
   * THE ENUMERATION. `_imageName` recovers argv[0] from a flat string, so the only way to be sure
   * a browser-NAMED FILE can never pose as the process image is to walk every path spelling that
   * exists rather than the ones a reviewer happened to try. Rows are (spelling → command line);
   * each carries our EXACT profile flag, so the image test is the ONLY thing standing between them
   * and `taskkill /T /F`.
   */
  it('IMAGE CONJUNCT (POSIX): every path spelling of "browser-named file as an argument" is rejected', () => {
    const cmds = [
      /* bare relative          */ `vim x/chrome --user-data-dir=${POSIX_PROFILE}`,
      /* bare relative, nested  */ `node tools/build/chrome --user-data-dir=${POSIX_PROFILE}`,
      /* bare relative, no sep  */ `vim chrome --user-data-dir=${POSIX_PROFILE}`,
      /* ./-relative            */ `vim ./chrome --user-data-dir=${POSIX_PROFILE}`,
      /* ../-relative           */ `vim ../chrome --user-data-dir=${POSIX_PROFILE}`,
      /* absolute               */ `vim /home/u/chrome --user-data-dir=${POSIX_PROFILE}`,
      /* rooted prog + bare rel */ `/usr/bin/vim x/chrome --user-data-dir=${POSIX_PROFILE}`,
      /* rooted prog + absolute */ `/usr/bin/vim /home/u/chrome --user-data-dir=${POSIX_PROFILE}`,
      /* multi-token argv       */ `git add sub/msedge --user-data-dir=${POSIX_PROFILE}`,
      /* multi-token, rooted    */ `/usr/bin/git add sub/msedge --user-data-dir=${POSIX_PROFILE}`,
      /* space in the arg path  */ `/usr/bin/vim x/google chrome --user-data-dir=${POSIX_PROFILE}`,
      /* quoted arg             */ `less "/home/u/Google Chrome" --user-data-dir=${POSIX_PROFILE}`,
      /* fabricated quoted argv0*/ `"vim /home/u/chrome" --user-data-dir=${POSIX_PROFILE}`,
      /* ambiguous wrapper tail */ `env DISPLAY=:0 chrome --user-data-dir=${POSIX_PROFILE}`,
      /* wrapper with own flag  */ `xvfb-run -a /usr/bin/chrome --user-data-dir=${POSIX_PROFILE}`,
      /* interpreter + script   */ `python3 opt/x/chromium --user-data-dir=${POSIX_PROFILE}`,
      /* shell -c               */ `bash -c "chrome --user-data-dir=${POSIX_PROFILE}"`,
    ];
    const { result, killTree } = posix(cmds.map((commandLine, i) => ({ pid: 9200 + i, commandLine })));
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    // All but ONE are profile holders we cannot attribute → reported, never killed. The exception
    // is the last row, `bash -c "chrome --user-data-dir=<P>"`: under the quote-aware argv parse the
    // whole script is a SINGLE argv entry, so bash does not carry `--user-data-dir=<P>` as an
    // argument at all — it is text inside a string bash has not interpreted yet. Dropping it from
    // the report loses nothing: the chrome that bash SPAWNS is a separate process with its own
    // command line, and that one attributes as ours and is killed. Pinned by exact pid (stricter
    // than the previous `.length` check) so the boundary of this change cannot move unnoticed.
    const shellCPid = 9200 + cmds.length - 1;
    expect(result.skipped.map(p => p.pid)).toEqual(
      cmds.map((_, i) => 9200 + i).filter(pid => pid !== shellCPid),
    );
  });

  it('IMAGE CONJUNCT (Windows): every path spelling of "browser-named file as an argument" is rejected', () => {
    const cmds = [
      /* bare relative          */ `NOTEPAD.EXE x\\chrome --user-data-dir=${WIN_PROFILE}`,
      /* bare relative, fwd sep */ `NOTEPAD.EXE x/chrome --user-data-dir=${WIN_PROFILE}`,
      /* bare relative, nested  */ `node tools\\build\\chrome --user-data-dir=${WIN_PROFILE}`,
      /* .\\-relative            */ `notepad.exe .\\chrome.exe --user-data-dir=${WIN_PROFILE}`,
      /* ..\\-relative           */ `notepad.exe ..\\chrome.exe --user-data-dir=${WIN_PROFILE}`,
      /* drive-rooted arg       */ `NOTEPAD.EXE C:\\x\\chrome --user-data-dir=${WIN_PROFILE}`,
      /* drive-RELATIVE arg     */ `notepad.exe C:x\\chrome --user-data-dir=${WIN_PROFILE}`,
      /* rooted prog + bare rel */ `C:\\Windows\\System32\\notepad.exe x\\chrome.exe --user-data-dir=${WIN_PROFILE}`,
      /* rooted prog + rooted   */ `"C:\\Program Files\\Microsoft VS Code\\Code.exe" C:\\x\\chromium --user-data-dir=${WIN_PROFILE}`,
      /* UNC argument           */ `notepad.exe \\\\srv\\share\\chrome.exe --user-data-dir=${WIN_PROFILE}`,
      /* quoted arg with space  */ `notepad.exe "C:\\x\\Google Chrome" --user-data-dir=${WIN_PROFILE}`,
      /* multi-token argv       */ `git add sub\\msedge --user-data-dir=${WIN_PROFILE}`,
      /* fabricated quoted argv0*/ `"vim C:\\x\\chrome" --user-data-dir=${WIN_PROFILE}`,
    ];
    const { result, killTree } = win(cmds.map((commandLine, i) => ({ pid: 9300 + i, commandLine })));
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
    // Pinned by exact pid rather than by count — a count cannot tell "all reported" from
    // "a different one dropped and a different one added".
    expect(result.skipped.map(p => p.pid)).toEqual(cmds.map((_, i) => 9300 + i));
  });

  it('IMAGE CONJUNCT: the legitimate path spellings of a REAL browser still attribute', () => {
    // The other side of the enumeration — the rules above must not have cost us any real shape.
    const p = posix([
      /* absolute              */ { pid: 9400, commandLine: `/opt/google/chrome/chrome --user-data-dir=${POSIX_PROFILE}` },
      /* ./-relative launch    */ { pid: 9401, commandLine: `./chrome --user-data-dir=${POSIX_PROFILE}` },
      /* ../-relative launch   */ { pid: 9402, commandLine: `../bin/chromium --user-data-dir=${POSIX_PROFILE}` },
      /* bare name launch      */ { pid: 9403, commandLine: `chrome --user-data-dir=${POSIX_PROFILE}` },
      /* bare relative launch  */ { pid: 9404, commandLine: `bin/chromium --user-data-dir=${POSIX_PROFILE}` },
      /* macOS bundle (spaces) */ { pid: 9405, commandLine: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${POSIX_PROFILE}` },
      /* macOS bundle, ~ path  */ { pid: 9406, commandLine: `/Users/u/Applications/Brave Browser.app/Contents/MacOS/Brave Browser --user-data-dir=${POSIX_PROFILE}` },
    ]);
    expect(p.killedPids).toEqual([9400, 9401, 9402, 9403, 9404, 9405, 9406]);

    const w = win([
      /* quoted, spaces        */ { pid: 9500, commandLine: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=${WIN_PROFILE}` },
      /* unquoted, no spaces   */ { pid: 9501, commandLine: `C:\\chrome\\chrome.exe --user-data-dir=${WIN_PROFILE}` },
      /* UNC image             */ { pid: 9502, commandLine: `\\\\srv\\share\\chrome.exe --user-data-dir=${WIN_PROFILE}` },
      /* bare image            */ { pid: 9503, commandLine: `chrome.exe --user-data-dir=${WIN_PROFILE}` },
    ]);
    expect(w.killedPids).toEqual([9500, 9501, 9502, 9503]);
  });

  it('ARGUMENT CONJUNCT: a trailing `=` is not an argv boundary — `<profile>=2` is a different directory', () => {
    // `=` is legal inside a path on both platforms, so accepting it as a TRAILING boundary meant
    // `--user-data-dir=<profile>=2` matched `<profile>` and killed a browser on another directory.
    const p = posix([
      { pid: 9700, commandLine: `/usr/bin/chromium --user-data-dir=${POSIX_PROFILE}=2` },
      { pid: 9701, commandLine: `/usr/bin/chromium --user-data-dir="${POSIX_PROFILE}=2"` },
    ]);
    expect(p.killTree).not.toHaveBeenCalled();
    expect(p.result).toEqual({ killed: [], skipped: [] });

    const w = win([{ pid: 9702, commandLine: `chrome.exe --user-data-dir=${WIN_PROFILE}=2` }]);
    expect(w.killTree).not.toHaveBeenCalled();
    expect(w.result).toEqual({ killed: [], skipped: [] });
  });

  it('ARGUMENT CONJUNCT: a NESTED --user-data-dir spelling never counts as the flag', () => {
    // `=` may precede a PATH (criterion a) but never an argv entry, so neither nesting attributes.
    // The second one matters most: that browser is pointed at a DIFFERENT profile.
    const { result, killTree } = posix([
      { pid: 9600, commandLine: `/usr/bin/chromium --foo=--user-data-dir=${POSIX_PROFILE}` },
      { pid: 9601, commandLine: `/usr/bin/chromium --user-data-dir=/other=--user-data-dir=${POSIX_PROFILE}` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  // ── NEGATIVE: an EDITOR holding a file under the profile ────────────────────

  it('NEGATIVE (Windows): an editor with a file under the profile open is NOT killed and NOT reported', () => {
    const { result, killTree } = win([
      { pid: 4001, commandLine: `"C:\\Program Files\\Microsoft VS Code\\Code.exe" "${WIN_PROFILE}\\Default\\Preferences"` },
      { pid: 4002, commandLine: `"C:\\Windows\\System32\\NOTEPAD.EXE" ${WIN_PROFILE}\\Default\\Preferences` },
      { pid: 4003, commandLine: `"C:\\Program Files\\Microsoft VS Code\\Code.exe" --folder-uri file:///C:/Users/admin/.airtable-user-mcp/.chrome-profile` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('NEGATIVE (POSIX): vim/emacs/less on a file under the profile are NOT killed and NOT reported', () => {
    const { result, killTree } = posix([
      { pid: 4004, commandLine: `vim ${POSIX_PROFILE}/Default/Preferences` },
      { pid: 4005, commandLine: `emacs -nw ${POSIX_PROFILE}/Default/Preferences` },
      { pid: 4006, commandLine: `less ${POSIX_PROFILE}/DevToolsActivePort` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  // ── NEGATIVE: search tools / file managers / backup jobs ────────────────────

  it('NEGATIVE (Windows): rg/findstr/explorer/backup mentioning the profile are NOT killed', () => {
    const { result, killTree } = win([
      { pid: 5001, commandLine: `rg --files-with-matches airtable ${WIN_PROFILE}` },
      { pid: 5002, commandLine: `findstr /s /i cookie ${WIN_PROFILE}\\Default\\*` },
      { pid: 5003, commandLine: `C:\\Windows\\explorer.exe ${WIN_PROFILE}` },
      { pid: 5004, commandLine: `"C:\\Program Files\\7-Zip\\7z.exe" a backup.7z ${WIN_PROFILE}` },
      { pid: 5005, commandLine: `robocopy ${WIN_PROFILE} D:\\backup\\.chrome-profile /MIR` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('NEGATIVE (POSIX): grep/rg/find/rsync/nautilus mentioning the profile are NOT killed', () => {
    const { result, killTree } = posix([
      { pid: 5006, commandLine: `grep -r airtable ${POSIX_PROFILE}` },
      { pid: 5007, commandLine: `rg --hidden secretSocketId ${POSIX_PROFILE}` },
      { pid: 5008, commandLine: `find ${POSIX_PROFILE} -name SingletonLock` },
      { pid: 5009, commandLine: `rsync -a ${POSIX_PROFILE}/ /mnt/backup/.chrome-profile/` },
      { pid: 5010, commandLine: `nautilus ${POSIX_PROFILE}` },
      { pid: 5011, commandLine: `tar -czf profile.tgz ${POSIX_PROFILE}` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  // ── NEGATIVE: a real Chrome on somebody ELSE'S profile ─────────────────────

  it('NEGATIVE (Windows): Chrome/Edge with a DIFFERENT --user-data-dir is NOT killed', () => {
    const { result, killTree } = win([
      { pid: 6001, commandLine: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=C:\\Users\\admin\\AppData\\Local\\Google\\Chrome\\User Data' },
      { pid: 6002, commandLine: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"' },
      { pid: 6003, commandLine: 'msedge.exe --user-data-dir=C:\\Users\\admin\\.other-app\\.chrome-profile' },
      // Another OS user's install of THIS extension — still not ours to kill.
      { pid: 6004, commandLine: 'chrome.exe --user-data-dir=C:\\Users\\other\\.airtable-user-mcp\\.chrome-profile' },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('NEGATIVE (POSIX): Chrome/Chromium with a DIFFERENT --user-data-dir is NOT killed', () => {
    const { result, killTree } = posix([
      { pid: 6005, commandLine: '/opt/google/chrome/chrome --user-data-dir=/home/u/.config/google-chrome' },
      { pid: 6006, commandLine: '/usr/bin/chromium' },
      { pid: 6007, commandLine: '/usr/bin/chromium --user-data-dir=/home/u/.other-app/.chrome-profile' },
      { pid: 6008, commandLine: '/opt/google/chrome/chrome --user-data-dir=/home/other/.airtable-user-mcp/.chrome-profile' },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  // ── NEGATIVE: prefix / suffix / subdirectory near-misses ────────────────────

  it('NEGATIVE (Windows): a path that merely CONTAINS the profile dir as a substring is NOT killed', () => {
    const { result, killTree } = win([
      // Suffix: `…\.chrome-profile-backup` starts with our profile path.
      { pid: 7001, commandLine: `chrome.exe --user-data-dir=${WIN_PROFILE}-backup` },
      { pid: 7002, commandLine: `chrome.exe --user-data-dir=${WIN_PROFILE}.old` },
      // Subdirectory of our profile is a different --user-data-dir.
      { pid: 7003, commandLine: `chrome.exe --user-data-dir=${WIN_PROFILE}\\Default` },
      // Prefix: a mounted copy whose path ENDS with ours.
      { pid: 7004, commandLine: 'chrome.exe --user-data-dir=D:\\snapshots\\Users\\admin\\.airtable-user-mcp\\.chrome-profile' },
      // The parent config dir, not the profile.
      { pid: 7005, commandLine: `chrome.exe --user-data-dir=${WIN_CFG}` },
      // Our profile path present, but as a value of a DIFFERENT flag.
      { pid: 7006, commandLine: `chrome.exe --disk-cache-dir=${WIN_PROFILE} --user-data-dir=C:\\Users\\admin\\AppData\\Local\\Google\\Chrome\\User Data` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('NEGATIVE (POSIX): a path that merely CONTAINS the profile dir as a substring is NOT killed', () => {
    const { result, killTree } = posix([
      { pid: 7007, commandLine: `/usr/bin/chromium --user-data-dir=${POSIX_PROFILE}-backup` },
      { pid: 7008, commandLine: `/usr/bin/chromium --user-data-dir=${POSIX_PROFILE}.bak` },
      { pid: 7009, commandLine: `/usr/bin/chromium --user-data-dir=${POSIX_PROFILE}/Default` },
      { pid: 7010, commandLine: `/usr/bin/chromium --user-data-dir=/mnt/backup${POSIX_PROFILE}` },
      { pid: 7011, commandLine: `/usr/bin/chromium --user-data-dir=${POSIX_CFG}` },
      { pid: 7012, commandLine: `/usr/bin/chromium --disk-cache-dir=${POSIX_PROFILE} --user-data-dir=/home/u/.config/chromium` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  // ── FAIL-SAFE: the flag alone is never enough, and is reported instead ──────

  it('FAIL-SAFE (both platforms): a NON-browser process carrying our exact --user-data-dir is left alive and REPORTED', () => {
    const winCmd = `node C:\\tools\\wrapper.js --user-data-dir=${WIN_PROFILE}`;
    const w = win([{ pid: 8001, commandLine: winCmd }]);
    expect(w.killTree).not.toHaveBeenCalled();
    expect(w.result).toEqual({ killed: [], skipped: [{ pid: 8001, commandLine: winCmd }] });

    const posixCmd = `python3 /opt/tools/probe.py --user-data-dir=${POSIX_PROFILE}`;
    const p = posix([{ pid: 8002, commandLine: posixCmd }]);
    expect(p.killTree).not.toHaveBeenCalled();
    expect(p.result).toEqual({ killed: [], skipped: [{ pid: 8002, commandLine: posixCmd }] });
  });

  it('FAIL-SAFE: a Chrome-family image with NO --user-data-dir for our profile is neither killed nor reported', () => {
    const { result, killTree } = posix([
      { pid: 8003, commandLine: `/usr/bin/chromium ${POSIX_PROFILE}` },
      { pid: 8004, commandLine: `/opt/google/chrome/chrome file://${POSIX_PROFILE}/Default/Preferences` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result).toEqual({ killed: [], skipped: [] });
  });

  it('FAIL-SAFE: an empty or relative configDir yields NO profile kills (no bare `.chrome-profile` match)', () => {
    for (const cfg of ['', '   ', '.airtable-user-mcp', './rel']) {
      const { result, killTree } = sweep(cfg, [
        { pid: 8005, commandLine: 'chrome.exe --user-data-dir=.chrome-profile' },
        { pid: 8006, commandLine: `chrome.exe --user-data-dir=${WIN_PROFILE}` },
        { pid: 8007, commandLine: `/usr/bin/chromium --user-data-dir=${POSIX_PROFILE}` },
      ], 'win32', WIN_ROOT);
      expect(killTree).not.toHaveBeenCalled();
      expect(result).toEqual({ killed: [], skipped: [] });
    }
  });

  it('never kills our own pid even when it is a Chrome on our exact profile', () => {
    const { result, killTree } = win([
      { pid: process.pid, commandLine: `chrome.exe --user-data-dir=${WIN_PROFILE}` },
    ]);
    expect(killTree).not.toHaveBeenCalled();
    expect(result.killed).toEqual([]);
  });
});

/**
 * THE SHARED VECTOR.
 *
 * `packages/shared/test-fixtures/process-attribution-cases.json` is asserted by BOTH this file
 * and `packages/mcp-server/test/test-process-tree.test.js`. The same "may we force-kill this
 * process?" predicate exists on both sides — reimplemented rather than imported, because
 * `packages/mcp-server` is a standalone npm package (`airtable-user-mcp`) that must not depend
 * on the extension and bridging ESM→CJS would mean a new build step. It has drifted apart FIVE
 * separate times, each drift shipping a force-kill of an innocent process, each fix patching the
 * reported example and missing a neighbouring spelling.
 *
 * This is what stops the sixth: edit one implementation and not the other, and the side that was
 * NOT edited fails. The suites assert the same verdicts on the same command lines, so a
 * narrowing or widening on either side shows up as a red test rather than as a shipped bug.
 *
 * `daemon-manager.ts` is the REFERENCE implementation — `mcp-server/src/process-tree.js` was
 * ported from it. Nothing here changes its behaviour; it only pins it.
 */
describe('process-attribution — the vector shared with mcp-server/process-tree.js', () => {
  pinOwnPid();
  const FIXTURE_PATH = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../shared/test-fixtures/process-attribution-cases.json',
  );
  const FIXTURE = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')) as {
    paths: Record<string, { cfg: string; profile: string; ext: string }>;
    cases: Array<{
      id: string; group: string; form: string; cmd: string;
      expect: 'owned' | 'not-owned'; helper?: boolean; why: string;
    }>;
    argvSplits: { cases: Array<{ id: string; cmd: string; singleQuotes: boolean; argv: string[]; why?: string }> };
    daemonEntryCases: { cases: Array<{ id: string; form: string; cmd: string; expect: 'owned' | 'not-owned'; why: string }> };
    neighbourEnumeration: {
      images: Record<string, string>; quoteStyles: string[]; valueFlags: string[];
    };
  };

  /** Expand a case's placeholders into its form's concrete paths. */
  const expandCase = (c: { form: string; cmd: string }) => {
    const paths = FIXTURE.paths[c.form];
    const sep = c.form === 'win32' ? '\\' : '/';
    const entry = [paths.ext, 'dist', 'mcp', 'index.mjs'].join(sep);
    const cmd = c.cmd
      .split('{PROFILE_URL}').join(paths.profile.replace(/\\/g, '/'))
      .split('{PROFILE}').join(paths.profile)
      .split('{ENTRY}').join(entry)
      .split('{CFG}').join(paths.cfg);
    return { cmd, cfg: paths.cfg, ext: paths.ext };
  };

  // An extensionPath that appears in NO fixture command line, so ownership criterion (a)
  // (the bundled `dist/mcp/index.mjs` daemon-start shape) can never fire and every verdict
  // below is criterion (b) — the shared attribution predicate — alone.
  const EXT_ROOT = 'C:\\Users\\admin\\.vscode\\extensions\\nskha.airtable-formula-2.1.32';

  it('the fixture is well-formed and every placeholder is expanded', () => {
    expect(Array.isArray(FIXTURE.cases)).toBe(true);
    expect(FIXTURE.cases.length).toBeGreaterThanOrEqual(100);
    const ids = new Set<string>();
    for (const c of FIXTURE.cases) {
      expect(ids.has(c.id), `duplicate case id ${c.id}`).toBe(false);
      ids.add(c.id);
      expect(['owned', 'not-owned']).toContain(c.expect);
      expect(FIXTURE.paths[c.form], `unknown form on ${c.id}`).toBeDefined();
      expect(FIXTURE.paths[c.form].ext, `form ${c.form} must carry an install root`).toBeTruthy();
      // Guards the ONE thing a shared vector cannot itself catch: a suite that expands the
      // placeholders differently (or not at all) would silently assert on the wrong strings.
      expect(/\{[A-Z_]+\}/.test(expandCase(c).cmd), `unexpanded placeholder in ${c.id}`).toBe(false);
    }
  });

  for (const testCase of FIXTURE.cases) {
    it(`${testCase.expect} — ${testCase.id}`, () => {
      const { cmd, cfg } = expandCase(testCase);
      const dm = new DaemonManager(cfg, EXT_ROOT);
      const verdict = (dm as any)._isOwnedCommandLine(cmd) ? 'owned' : 'not-owned';
      expect(verdict, `${testCase.why}\n    ${cmd}`).toBe(testCase.expect);
    });
  }

  it('the sweep kills exactly the owned cases and reports the profile-holders it cannot attribute', () => {
    for (const form of ['posix', 'win32'] as const) {
      const forForm = FIXTURE.cases.filter(c => c.form === form);
      const processes = forForm.map((c, i) => ({ pid: 40000 + i, commandLine: expandCase(c).cmd }));
      const expectedKills = forForm
        .map((c, i) => (c.expect === 'owned' ? 40000 + i : -1))
        .filter(pid => pid > 0);

      const dm = new DaemonManager(FIXTURE.paths[form].cfg, EXT_ROOT);
      const killTree = vi.fn();
      (dm as any)._listProcesses = vi.fn(() => processes);
      (dm as any)._killTree = killTree;
      const result = (dm as any)._sweepOrphans(form === 'win32' ? 'win32' : 'linux') as {
        killed: number[]; skipped: Array<{ pid: number }>;
      };

      expect(result.killed, `form=${form}`).toEqual(expectedKills);
      // Helpers ARE killed here — the extension sweeps pids individually, whereas process-tree
      // kills whole trees and therefore skips them. That is the ONE deliberate site difference.
      const helperPids = forForm
        .map((c, i) => (c.helper ? 40000 + i : -1))
        .filter(pid => pid > 0);
      for (const pid of helperPids) expect(result.killed).toContain(pid);
    }
  });

  // ── THE ARGV PARSER ──────────────────────────────────────────────────────
  //
  // `_splitArgv()` is the primitive both criteria now rest on, so it is pinned directly rather
  // than only through its consumers. Same committed vector as the server's suite.

  describe('argv split vector — _splitArgv', () => {
    it('the vector is well-formed', () => {
      expect(Array.isArray(FIXTURE.argvSplits?.cases)).toBe(true);
      expect(FIXTURE.argvSplits.cases.length).toBeGreaterThanOrEqual(15);
      const ids = new Set<string>();
      for (const c of FIXTURE.argvSplits.cases) {
        expect(ids.has(c.id), `duplicate argv-split id ${c.id}`).toBe(false);
        ids.add(c.id);
        expect(typeof c.singleQuotes).toBe('boolean');
        expect(Array.isArray(c.argv)).toBe(true);
      }
    });

    for (const c of FIXTURE.argvSplits.cases) {
      it(`splits — ${c.id}`, () => {
        const got = ((DaemonManager as any)._splitArgv(c.cmd, c.singleQuotes) as Array<{ text: string }>)
          .map(e => e.text);
        expect(got, `${c.why ?? ''}\n    ${c.cmd}`).toEqual(c.argv);
      });
    }

    it('reports quoting and the preceding separator, which is what the run join depends on', () => {
      // A run join (an unquoted, space-containing path arriving from `ps -o args=`) is only allowed
      // across entries carrying NO quoting and separated by exactly one space. Both facts have to
      // survive the split or the join would either miss real browsers or re-admit nested values.
      const entries = (DaemonManager as any)._splitArgv('a "b" c\td', true) as
        Array<{ text: string; quoted: boolean; sep: string }>;
      expect(entries.map(e => e.text)).toEqual(['a', 'b', 'c', 'd']);
      expect(entries.map(e => e.quoted)).toEqual([false, true, false, false]);
      expect(entries.map(e => e.sep)).toEqual(['', ' ', ' ', '\t']);
    });
  });

  // ── CRITERION (a) — the bundled-entry criterion, which is OURS alone ──────
  //
  // `mcp-server/src/process-tree.js` has no equivalent; its suite asserts the same vector answers
  // not-owned there, which pins the site difference in a test rather than in a comment.

  describe('bundled-entry vector — criterion (a)', () => {
    it('the vector is well-formed and covers both the reproduced defect and the real spawn shape', () => {
      const cases = FIXTURE.daemonEntryCases?.cases;
      expect(Array.isArray(cases)).toBe(true);
      expect(cases.length).toBeGreaterThanOrEqual(10);
      expect(cases.some(c => c.expect === 'owned')).toBe(true);
      expect(cases.some(c =>
        c.id === 'entry-quoted-daemon-start-one-argument' && c.expect === 'not-owned')).toBe(true);
    });

    for (const testCase of FIXTURE.daemonEntryCases.cases) {
      it(`${testCase.expect} — ${testCase.id}`, () => {
        const { cmd, cfg, ext } = expandCase(testCase);
        const dm = new DaemonManager(cfg, ext);
        const verdict = (dm as any)._isOwnedCommandLine(cmd) ? 'owned' : 'not-owned';
        expect(verdict, `${testCase.why}\n    ${cmd}`).toBe(testCase.expect);
      });
    }
  });

  // ── THE NEIGHBOUR ENUMERATION ────────────────────────────────────────────
  //
  // A COMMITTED, RE-RUNNABLE harness generated from `neighbourEnumeration` in the shared fixture.
  // It exists because the failure mode of this predicate has never been "the reported case was not
  // fixed" — it has always been "the neighbour of the reported case was not thought of". Choosing
  // which neighbours to imagine is exactly the step that failed five times, so the cross-product
  // is enumerated mechanically instead.
  //
  // Run it with: `pnpm -F airtable-formula vitest run -t "NEIGHBOUR ENUMERATION"`.
  //
  // This is EVIDENCE FOR THIS IMPLEMENTATION ONLY. The server's suite generates the identical
  // cross-product and asserts it against its own predicate separately, on purpose: the two files
  // are line-for-line ports, so their agreeing would prove parity, not correctness.

  describe('NEIGHBOUR ENUMERATION — every value-taking flag x quote style x path spelling', () => {
    const N = FIXTURE.neighbourEnumeration;
    const wrap = (style: string, v: string) =>
      (style === 'bare' ? v : style === 'double' ? `"${v}"` : `'${v}'`);
    const FORMS = ['posix', 'win32'] as const;
    const EXT = 'C:\\Users\\admin\\.vscode\\extensions\\nskha.airtable-formula-2.1.32';

    it('the generator spec is well-formed', () => {
      expect(N.valueFlags.length).toBeGreaterThanOrEqual(10);
      expect(N.quoteStyles).toEqual(['bare', 'double', 'single']);
      for (const form of FORMS) expect(typeof N.images[form]).toBe('string');
    });

    it('a nested VALUE never satisfies the profile flag', () => {
      let generated = 0;
      for (const form of FORMS) {
        const dm = new DaemonManager(FIXTURE.paths[form].cfg, EXT);
        const image = N.images[form];
        const profile = FIXTURE.paths[form].profile;
        for (const flag of N.valueFlags) {
          for (const style of N.quoteStyles) {
            const cmd = `${image} ${flag}=${wrap(style, `--user-data-dir=${profile}`)}`;
            generated += 1;
            expect((dm as any)._isOwnedCommandLine(cmd), `a value of ${flag} is not an argv entry\n    ${cmd}`)
              .toBe(false);
          }
        }
      }
      expect(generated).toBe(FORMS.length * N.valueFlags.length * N.quoteStyles.length);
      expect(generated).toBeGreaterThanOrEqual(90);
    });

    it('the genuine spellings stay owned — the tightening must not overshoot', () => {
      let generated = 0;
      for (const form of FORMS) {
        const dm = new DaemonManager(FIXTURE.paths[form].cfg, EXT);
        const image = N.images[form];
        const profile = FIXTURE.paths[form].profile;
        for (const style of N.quoteStyles) {
          for (const cmd of [
            `${image} --user-data-dir=${wrap(style, profile)}`,
            `${image} ${wrap(style, `--user-data-dir=${profile}`)}`,
          ]) {
            generated += 1;
            expect((dm as any)._isOwnedCommandLine(cmd), `must stay owned\n    ${cmd}`).toBe(true);
          }
        }
      }
      expect(generated).toBe(FORMS.length * N.quoteStyles.length * 2);
    });
  });
});

describe('DaemonManager._listProcesses / _killTree — process primitives', () => {
  pinOwnPid();
  const ROOT = 'C:\\Users\\admin\\.vscode\\extensions\\pub.name-1.0_x[1]%';

  beforeEach(() => {
    execFileSyncMock.mockReset();
    execFileSyncMock.mockReturnValue('');
  });

  it('Windows: enumerates via Get-CimInstance and never interpolates the install path into the script', () => {
    const dm = new DaemonManager('/tmp/cfg', ROOT);
    execFileSyncMock.mockReturnValue('4001\tCode.exe x\\dist\\mcp\\index.mjs daemon start\r\n');

    const listed = (dm as any)._listProcesses('win32');
    expect(listed).toEqual([{ pid: 4001, commandLine: 'Code.exe x\\dist\\mcp\\index.mjs daemon start' }]);

    const [file, args, opts] = execFileSyncMock.mock.calls[0] as [string, string[], any];
    expect(file).toBe('powershell.exe');
    // wmic is deprecated/absent on recent Windows — the codebase's process-tree.js uses CIM.
    expect(args).toContain('-NoProfile');
    expect(args).toContain('-NonInteractive');
    const script = args[args.indexOf('-Command') + 1];
    expect(script).toContain('Get-CimInstance Win32_Process');
    expect(script).not.toContain('wmic');
    // PowerShell 5.1 writes redirected stdout in the console OEM codepage; we decode utf8.
    // Without this, a non-ASCII install root (`C:\Users\José\…`) arrives mojibaked and our own
    // orphan is misreported as unowned. Must be the FIRST statement — before any output.
    expect(script.startsWith('[Console]::OutputEncoding=[Text.Encoding]::UTF8;')).toBe(true);
    // THE escaping guarantee: no part of the install path reaches the script text, so
    // `%`, `_`, `[`, `.`, `\` and spaces cannot alter match semantics or inject script.
    expect(script).not.toContain(ROOT);
    expect(script).not.toContain('pub.name');
    expect(script).not.toContain('[1]');
    expect(script).not.toContain('%');
    // Pre-filter markers travel via the environment as fixed lower-case literals.
    expect(opts.env.AIRTABLE_SWEEP_MARK_A).toBe('index.mjs');
    expect(opts.env.AIRTABLE_SWEEP_MARK_B).toBe('.chrome-profile');
    expect(opts.windowsHide).toBe(true);
  });

  it('POSIX: enumerates via `ps` with a fixed argv (nothing interpolated, no pkill pattern)', () => {
    const dm = new DaemonManager('/tmp/cfg', '/opt/ext');
    execFileSyncMock.mockReturnValue(' 901 node /opt/ext/dist/mcp/index.mjs daemon start\n');

    const listed = (dm as any)._listProcesses('linux');
    expect(listed).toEqual([{ pid: 901, commandLine: 'node /opt/ext/dist/mcp/index.mjs daemon start' }]);

    const [file, args] = execFileSyncMock.mock.calls[0] as [string, string[]];
    expect(file).toBe('ps');
    expect(args).toEqual(['-A', '-ww', '-o', 'pid=', '-o', 'args=']);
    // The old implementation shelled out to `pkill -9 -f '<pattern>'`, which both killed by
    // regex and could not report what it hit. It must be gone.
    expect(execFileSyncMock.mock.calls.some(c => c[0] === 'pkill')).toBe(false);
  });

  it('Windows: kills a positively-owned pid with taskkill /T /F', () => {
    const dm = new DaemonManager('/tmp/cfg', ROOT);
    (dm as any)._killTree(4321, 'win32');
    expect(execFileSyncMock).toHaveBeenCalledWith(
      'taskkill', ['/PID', '4321', '/T', '/F'], expect.objectContaining({ windowsHide: true }),
    );
  });

  it('refuses to kill our own pid or a non-positive pid', () => {
    const dm = new DaemonManager('/tmp/cfg', ROOT);
    (dm as any)._killTree(process.pid, 'win32');
    (dm as any)._killTree(0, 'win32');
    (dm as any)._killTree(-1, 'win32');
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });
});

describe('DaemonManager stop sentinel', () => {
  // The stop sentinel is the only thing that tells OTHER processes (MCP clients that now start the
  // shared daemon on their own) that a Stop was deliberate; the in-memory _userStopped latch is
  // invisible to them. A user Stop must leave it, a RESTART must not.
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;
  const sentinelPath = () => path.join(tmpDir, 'daemon.stopped');
  const readSentinel = () => JSON.parse(fs.readFileSync(sentinelPath(), 'utf8'));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-sentinel-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
    (dm as any)._sweepOrphans = vi.fn(() => ({ killed: [], skipped: [] }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stopDaemon with no daemon running leaves the sentinel (by: extension)', async () => {
    const result = await dm.stopDaemon();
    expect(result.stopped).toBe(true);
    const record = readSentinel();
    expect(record.by).toBe('extension');
    expect(Number.isNaN(Date.parse(record.stoppedAt))).toBe(false);
    expect(record.pid).toBeNull();
    expect(record.uuid).toBeNull();
    expect(record.reason).toBeNull();
    // atomic write: no tmp file may survive next to it
    expect(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('records the pid and uuid of the daemon it stopped', async () => {
    fs.writeFileSync(path.join(tmpDir, 'daemon.lock'), JSON.stringify({
      pid: 999999, uuid: 'uuid-1', port: 1, port_lsp: null, bearerToken: 'tok',
      version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
    }));
    (dm as any)._isPidAlive = vi.fn(() => false);
    // The shutdown request goes to a dead daemon: refuse it in-process instead of dialling a real port.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await dm.stopDaemon();
    const record = readSentinel();
    expect(record.pid).toBe(999999);
    expect(record.uuid).toBe('uuid-1');
  });

  it('forceStop (the dashboard and command Stop) leaves it too', async () => {
    await dm.forceStop();
    expect(readSentinel().by).toBe('extension');
  });

  it('a FRESH manager on the same config dir refuses an implicit respawn after a stop', async () => {
    // Proves the file alone carries the stop across the process boundary: no latch is shared.
    await dm.stopDaemon();
    const other = new DaemonManager(tmpDir, '/tmp/test-ext-path');
    (other as any)._spawnDetached = vi.fn().mockResolvedValue(undefined);
    await expect(other.ensureDaemon({ implicit: true, timeoutMs: 500 })).rejects.toThrow(/stopped/i);
    expect((other as any)._spawnDetached).not.toHaveBeenCalled();
  });

  it('restartDaemon does NOT leave a sentinel behind', async () => {
    (dm as any).ensureDaemon = vi.fn().mockResolvedValue({});
    (dm as any)._delay = vi.fn(async () => {});
    await dm.restartDaemon();
    expect(fs.existsSync(sentinelPath())).toBe(false);
  });

  it('restartDaemon whose START fails still leaves no sentinel (other clients must not read "stopped on purpose")', async () => {
    (dm as any).ensureDaemon = vi.fn().mockRejectedValue(new Error('Timed out waiting for daemon startup.'));
    (dm as any)._delay = vi.fn(async () => {});
    await expect(dm.restartDaemon()).rejects.toThrow(/Timed out/);
    expect(fs.existsSync(sentinelPath())).toBe(false);
  });

  it('writes nothing when the stop did not succeed', async () => {
    (dm as any).stopDaemon = vi.fn(async () => ({ stopped: false, forced: true, reason: 'process 1 did not exit' }));
    const r = await dm.forceStop();
    expect(r.stopped).toBe(false);
    expect(fs.existsSync(sentinelPath())).toBe(false);
  });

  it('a sentinel that cannot be written does not fail the stop (one warning)', async () => {
    // configDir lives UNDER a regular file, so creating it fails with ENOTDIR on every platform.
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    const broken = new DaemonManager(path.join(blocker, 'cfg'), '/tmp/test-ext-path');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await broken.stopDaemon();
    expect(result.stopped).toBe(true);
    const sentinelWarnings = warn.mock.calls.filter((c) => String(c[0]).includes('stop sentinel'));
    expect(sentinelWarnings).toHaveLength(1);
  });
});

/**
 * In-process stand-in for the daemon's HTTP surface. DaemonManager only ever talks to the daemon through
 * the global `fetch`, so stubbing it at that boundary tests the same code path with no sockets, no
 * ephemeral ports and no wall-clock aborts (the product gives each request 2-3 s): a loaded machine
 * cannot turn "the request reached the daemon" into "the request timed out and the stop was reclaimed".
 */
type FakeDaemonRequest = { method: string; path: string; authorization: string | undefined; body: string | undefined };
type FakeDaemonReply = { status: number; body?: string; contentType?: string };
function stubDaemonFetch(handler: (req: FakeDaemonRequest) => FakeDaemonReply) {
  const calls: FakeDaemonRequest[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const req: FakeDaemonRequest = {
      method: init?.method ?? 'GET',
      path: new URL(String(input)).pathname,
      authorization: init?.headers?.Authorization,
      body: init?.body,
    };
    calls.push(req);
    const reply = handler(req);
    return new Response(reply.body ?? '{}', {
      status: reply.status,
      headers: { 'Content-Type': reply.contentType ?? 'application/json' },
    });
  }));
  return calls;
}

describe('DaemonManager stop sentinel ordering (final-review finding 3)', () => {
  // The sentinel must already be on disk when the shutdown request is sent. Written AFTER the lock
  // is released it loses a race: an attached client that sees no lock and no sentinel in that gap
  // starts a new daemon, whose startDaemon() then deletes the sentinel that lands a moment later.
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;
  const sentinelPath = () => path.join(tmpDir, 'daemon.stopped');
  const lockPath = () => path.join(tmpDir, 'daemon.lock');

  const writeLock = (pid = process.pid) => {
    fs.writeFileSync(lockPath(), JSON.stringify({
      pid, uuid: 'uuid-1', port: 4321, port_lsp: null, bearerToken: 'test-token',
      version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
    }));
  };
  /** A daemon that accepts the shutdown and releases its lock; records the sentinel's state at that moment. */
  const acceptingDaemon = () => {
    const seen: { sentinelAtShutdown?: boolean } = {};
    stubDaemonFetch((req) => {
      if (req.method === 'POST' && req.path === '/daemon/shutdown') {
        seen.sentinelAtShutdown = fs.existsSync(sentinelPath());
        fs.rmSync(lockPath(), { force: true });
        return { status: 200, body: '{"ok":true}' };
      }
      return { status: 200, body: JSON.stringify({ ok: true, uuid: 'uuid-1' }) };
    });
    return seen;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-order-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
    (dm as any)._sweepOrphans = vi.fn(() => ({ killed: [], skipped: [] }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('the sentinel already exists when the daemon receives the shutdown request', async () => {
    const seen = acceptingDaemon();
    writeLock();

    const result = await dm.stopDaemon();
    expect(result.stopped).toBe(true);
    expect(seen.sentinelAtShutdown).toBe(true);
    expect(JSON.parse(fs.readFileSync(sentinelPath(), 'utf8')).by).toBe('extension');
  });

  it('forceStop writes it before the shutdown request too', async () => {
    const seen = acceptingDaemon();
    writeLock();
    await dm.forceStop();
    expect(seen.sentinelAtShutdown).toBe(true);
    expect(fs.existsSync(sentinelPath())).toBe(true);
  });

  it('a restart still writes none, not even while the shutdown request is in flight', async () => {
    const seen = acceptingDaemon();
    writeLock();
    (dm as any).ensureDaemon = vi.fn().mockResolvedValue({});
    await dm.restartDaemon();
    expect(seen.sentinelAtShutdown).toBe(false);
    expect(fs.existsSync(sentinelPath())).toBe(false);
  });

  it('a stop that FAILS (daemon refuses, pid cannot be killed) takes the sentinel back', async () => {
    stubDaemonFetch((req) => (req.method === 'GET' && req.path === '/daemon/health'
      ? { status: 200, body: JSON.stringify({ ok: true, uuid: 'uuid-1' }) }
      : { status: 401, body: '{"error":"Unauthorized"}' })); // shutdown refused; the daemon keeps running
    writeLock(12345);
    (dm as any)._killPid = vi.fn();
    (dm as any)._isPidAlive = vi.fn(() => true); // survives the kill

    const result = await dm.stopDaemon();
    expect(result.stopped).toBe(false);
    expect(fs.existsSync(sentinelPath())).toBe(false);
  }, 15_000);
});

describe('describeDaemonConfigMismatch (final-review finding 4)', () => {
  const editor = { authMode: 'direct-login', httpClient: 'fetch' };

  it('equal -> no differences', () => {
    expect(describeDaemonConfigMismatch({ authMode: 'direct-login', httpClient: 'fetch' }, editor)).toEqual([]);
  });

  it('authMode differs', () => {
    expect(describeDaemonConfigMismatch({ authMode: 'browser', httpClient: 'fetch' }, editor))
      .toEqual(['authMode=browser (this editor: direct-login)']);
  });

  it('httpClient differs', () => {
    expect(describeDaemonConfigMismatch({ authMode: 'direct-login', httpClient: 'impit' }, editor))
      .toEqual(['httpClient=impit (this editor: fetch)']);
  });

  it('both differ, authMode first', () => {
    expect(describeDaemonConfigMismatch({ authMode: 'byo', httpClient: 'impit' }, editor))
      .toEqual(['authMode=byo (this editor: direct-login)', 'httpClient=impit (this editor: fetch)']);
  });

  it('fields the daemon did not report are unknown, not a mismatch', () => {
    expect(describeDaemonConfigMismatch({}, editor)).toEqual([]);
    expect(describeDaemonConfigMismatch({ authMode: undefined, httpClient: 'impit' }, editor))
      .toEqual(['httpClient=impit (this editor: fetch)']);
    expect(describeDaemonConfigMismatch(null, editor)).toEqual([]);
  });

  it('compares case-insensitively', () => {
    expect(describeDaemonConfigMismatch({ authMode: 'Direct-Login', httpClient: 'FETCH' }, editor)).toEqual([]);
  });

  it('ignores version, port and every other field', () => {
    expect(describeDaemonConfigMismatch(
      { authMode: 'direct-login', httpClient: 'fetch', version: '0.0.1', port: 9, configDir: '/x' }, editor,
    )).toEqual([]);
  });

  describe('sessionCache', () => {
    const cacheEditor = { authMode: 'direct-login', httpClient: 'fetch', sessionCache: 'off' };
    const health = (sessionCache: unknown) => ({ authMode: 'direct-login', httpClient: 'fetch', sessionCache });

    it('equal -> no differences', () => {
      expect(describeDaemonConfigMismatch(health('off'), cacheEditor)).toEqual([]);
      expect(describeDaemonConfigMismatch(health('file'), { ...cacheEditor, sessionCache: 'file' })).toEqual([]);
    });

    it('differs in direct-login mode -> named, after the transport fields', () => {
      expect(describeDaemonConfigMismatch(health('secret-store'), cacheEditor))
        .toEqual(['sessionCache=secret-store (this editor: off)']);
      expect(describeDaemonConfigMismatch({ ...health('file'), httpClient: 'impit' }, { ...cacheEditor, sessionCache: 'secret-store' }))
        .toEqual(['httpClient=impit (this editor: fetch)', 'sessionCache=file (this editor: secret-store)']);
    });

    it('an older daemon that reports no sessionCache (or a non-string) is not a mismatch', () => {
      expect(describeDaemonConfigMismatch({ authMode: 'direct-login', httpClient: 'fetch' }, { ...cacheEditor, sessionCache: 'file' })).toEqual([]);
      expect(describeDaemonConfigMismatch(health(undefined), { ...cacheEditor, sessionCache: 'file' })).toEqual([]);
      expect(describeDaemonConfigMismatch(health(null), { ...cacheEditor, sessionCache: 'file' })).toEqual([]);
      expect(describeDaemonConfigMismatch(health(7), { ...cacheEditor, sessionCache: 'file' })).toEqual([]);
      expect(describeDaemonConfigMismatch(health(''), { ...cacheEditor, sessionCache: 'file' })).toEqual([]);
    });

    it.each(['browser', 'byo'])('is not compared when the editor is in %s mode (the server ignores the switch there)', (authMode) => {
      expect(describeDaemonConfigMismatch(
        { authMode, httpClient: 'fetch', sessionCache: 'file' },
        { authMode, httpClient: 'fetch', sessionCache: 'off' },
      )).toEqual([]);
    });

    it('a caller that passes no sessionCache compares nothing about it', () => {
      expect(describeDaemonConfigMismatch(health('file'), editor)).toEqual([]);
    });

    it('compares case-insensitively', () => {
      expect(describeDaemonConfigMismatch(health('FILE'), { ...cacheEditor, sessionCache: 'file' })).toEqual([]);
    });
  });
});

describe('DaemonManager.getDaemonHealth / takeConfigMismatchWarning', () => {
  useRealPid(); // the lockfile names process.pid and is checked for liveness
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;
  let health: Record<string, unknown> = {};
  let calls: FakeDaemonRequest[] = [];
  const editor = { authMode: 'direct-login', httpClient: 'fetch' };

  const writeLock = (uuid = 'uuid-1') => {
    fs.writeFileSync(path.join(tmpDir, 'daemon.lock'), JSON.stringify({
      pid: process.pid, uuid, port: 4321, port_lsp: null, bearerToken: 'test-token',
      version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
    }));
  };
  const daemonSays = (reply: FakeDaemonReply | (() => FakeDaemonReply)) => {
    calls = stubDaemonFetch(() => (typeof reply === 'function' ? reply() : reply));
  };
  const daemonReportsHealth = () => daemonSays(() => ({ status: 200, body: JSON.stringify(health) }));

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-health-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
    health = { ok: true, uuid: 'uuid-1', authMode: 'browser', httpClient: 'fetch' };
    calls = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns the parsed /daemon/health body, authenticated with the lockfile bearer', async () => {
    daemonReportsHealth();
    writeLock();
    expect(await dm.getDaemonHealth()).toMatchObject({ authMode: 'browser', httpClient: 'fetch' });
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.path).toBe('/daemon/health');
      expect(c.authorization).toBe('Bearer test-token');
    }
  });

  it('returns null with no daemon, and for a non-JSON or non-2xx answer', async () => {
    daemonReportsHealth();
    expect(await dm.getDaemonHealth()).toBeNull(); // no lockfile
    expect(calls).toHaveLength(0);

    writeLock();
    daemonSays({ status: 200, body: '<html>', contentType: 'text/html' });
    expect(await dm.getDaemonHealth()).toBeNull();

    daemonSays({ status: 500, body: '{}' });
    expect(await dm.getDaemonHealth()).toBeNull();
  });

  it('warns ONCE per daemon uuid, naming the differences', async () => {
    daemonReportsHealth();
    writeLock();
    const first = await dm.takeConfigMismatchWarning(editor);
    expect(first).toBe(
      "The shared Airtable MCP daemon was started by another app and is not using this editor's settings: " +
      'authMode=browser (this editor: direct-login). Restart it to apply them.',
    );
    expect(await dm.takeConfigMismatchWarning(editor)).toBeNull();

    // a different daemon (new uuid) that still mismatches is a new warning
    health = { ok: true, uuid: 'uuid-2', authMode: 'browser', httpClient: 'impit' };
    writeLock('uuid-2');
    const second = await dm.takeConfigMismatchWarning(editor);
    expect(second).toContain('authMode=browser (this editor: direct-login), httpClient=impit (this editor: fetch)');
    expect(await dm.takeConfigMismatchWarning(editor)).toBeNull();
  });

  it('warns about a differing sessionCache in direct-login mode, once per daemon, and names it', async () => {
    health = { ok: true, uuid: 'uuid-1', authMode: 'direct-login', httpClient: 'fetch', sessionCache: 'file' };
    daemonReportsHealth();
    writeLock();
    const cacheEditor = { ...editor, sessionCache: 'off' };
    const first = await dm.takeConfigMismatchWarning(cacheEditor);
    expect(first).toBe(
      "The shared Airtable MCP daemon was started by another app and is not using this editor's settings: " +
      'sessionCache=file (this editor: off). Restart it to apply them. Restarting from this editor removes the login session that daemon saved.',
    );
    expect(await dm.takeConfigMismatchWarning(cacheEditor)).toBeNull();
  });

  it('adds the sentence about the saved session only when sessionCache differs and this editor has it off', async () => {
    const SENTENCE = 'Restarting from this editor removes the login session that daemon saved.';
    // editor off, daemon on: a restart from here starts a daemon that removes the saved session
    health = { ok: true, uuid: 'uuid-1', authMode: 'direct-login', httpClient: 'fetch', sessionCache: 'file' };
    daemonReportsHealth();
    writeLock();
    expect(await dm.takeConfigMismatchWarning({ ...editor, sessionCache: 'off' })).toBe(
      "The shared Airtable MCP daemon was started by another app and is not using this editor's settings: " +
      `sessionCache=file (this editor: off). Restart it to apply them. ${SENTENCE}`,
    );

    // editor on, daemon off: the restart would turn the cache on, nothing is removed
    health = { ok: true, uuid: 'uuid-2', authMode: 'direct-login', httpClient: 'fetch', sessionCache: 'off' };
    writeLock('uuid-2');
    const editorOn = await dm.takeConfigMismatchWarning({ ...editor, sessionCache: 'file' });
    expect(editorOn).toContain('sessionCache=off (this editor: file)');
    expect(editorOn).not.toContain(SENTENCE);

    // another difference only, editor off and the daemon's cache off too: no sentence
    health = { ok: true, uuid: 'uuid-3', authMode: 'browser', httpClient: 'fetch', sessionCache: 'off' };
    writeLock('uuid-3');
    const other = await dm.takeConfigMismatchWarning({ ...editor, sessionCache: 'off' });
    expect(other).toContain('authMode=browser');
    expect(other).not.toContain(SENTENCE);

    // sessionCache differs together with another field, editor off: the sentence is there
    health = { ok: true, uuid: 'uuid-4', authMode: 'direct-login', httpClient: 'impit', sessionCache: 'secret-store' };
    writeLock('uuid-4');
    const both = await dm.takeConfigMismatchWarning({ ...editor, sessionCache: 'off' });
    expect(both).toContain('httpClient=impit (this editor: fetch), sessionCache=secret-store (this editor: off)');
    expect(both?.endsWith(SENTENCE)).toBe(true);
  });

  it('says nothing about sessionCache for an older daemon, or when the editor is not in direct-login mode', async () => {
    health = { ok: true, uuid: 'uuid-1', authMode: 'direct-login', httpClient: 'fetch' }; // no sessionCache field
    daemonReportsHealth();
    writeLock();
    expect(await dm.takeConfigMismatchWarning({ ...editor, sessionCache: 'file' })).toBeNull();

    health = { ok: true, uuid: 'uuid-2', authMode: 'byo', httpClient: 'fetch', sessionCache: 'file' };
    writeLock('uuid-2');
    expect(await dm.takeConfigMismatchWarning({ authMode: 'byo', httpClient: 'fetch', sessionCache: 'off' })).toBeNull();
  });

  it('stays quiet for a daemon that matches, and when none is running', async () => {
    daemonReportsHealth();
    expect(await dm.takeConfigMismatchWarning(editor)).toBeNull();
    health = { ok: true, uuid: 'uuid-1', authMode: 'direct-login', httpClient: 'fetch' };
    writeLock();
    expect(await dm.takeConfigMismatchWarning(editor)).toBeNull();
  });

  it('never throws (a failing probe is a null warning)', async () => {
    (dm as any).getDaemonHealth = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(dm.takeConfigMismatchWarning(editor)).resolves.toBeNull();
  });
});

describe('isDaemonOlder', () => {
  it.each([
    ['2.5.1', '2.6.0', true],
    ['2.2.3', '2.6.0', true], // a daemon from extension <= 2.2.3 reported the EXTENSION's version
    ['2.6.0', '2.6.0', false],
    ['2.7.0', '2.6.0', false],
    ['2.6.0-beta.1', '2.6.0', false], // same triple: the suffix is ignored
    ['2.6.0', '2.6.0+build.5', false],
    ['2.5.9-rc.1', '2.6.0+build.5', true],
    ['2.10.0', '2.9.0', false], // numeric, not string, comparison
    ['2.9.0', '2.10.0', true],
    ['1.99.99', '2.0.0', true],
    ['unknown', '2.6.0', false],
    [undefined, '2.6.0', false],
    ['', '2.6.0', false],
    ['2.6', '2.6.0', false],
    ['2.5.1', 'unknown', false],
    ['2.5.1', undefined, false],
    ['2.5.1', '', false],
    ['2.5.1', '2.6', false],
    [260, '2.6.0', false],
    [null, null, false],
  ])('isDaemonOlder(%j, %j) -> %s', (daemon, bundled, expected) => {
    expect(isDaemonOlder(daemon, bundled)).toBe(expected);
  });
});

describe('DaemonManager.takeStaleDaemonRestart', () => {
  let dm: InstanceType<typeof DaemonManager>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T10:00:00Z'));
    // no lockfile is ever read: the method only looks at the health it is handed
    dm = new DaemonManager(path.join(os.tmpdir(), 'test-daemon-stale-never-created'), '/tmp/test-ext-path');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is due once for an older daemon and returns that daemon\'s version', () => {
    expect(dm.takeStaleDaemonRestart({ uuid: 'u1', version: '2.5.1' }, '2.6.0')).toBe('2.5.1');
  });

  it('is not due again within 10 minutes, even for a different daemon uuid, and is due after the window', () => {
    expect(dm.takeStaleDaemonRestart({ uuid: 'u1', version: '2.5.1' }, '2.6.0')).toBe('2.5.1');
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(dm.takeStaleDaemonRestart({ uuid: 'u2', version: '2.5.1' }, '2.6.0')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(dm.takeStaleDaemonRestart({ uuid: 'u2', version: '2.5.1' }, '2.6.0')).toBe('2.5.1');
  });

  it('is never due for an equal or newer daemon, and does not start the window for them', () => {
    expect(dm.takeStaleDaemonRestart({ version: '2.6.0' }, '2.6.0')).toBeNull();
    expect(dm.takeStaleDaemonRestart({ version: '2.7.0' }, '2.6.0')).toBeNull();
    expect(dm.takeStaleDaemonRestart({ version: '2.6.0-beta.1' }, '2.6.0')).toBeNull();
    // none of the above counted as a restart, so a genuinely older daemon is still due right away
    expect(dm.takeStaleDaemonRestart({ version: '2.5.1' }, '2.6.0')).toBe('2.5.1');
  });

  it('is never due when the health has no usable version, or the bundled version is unknown', () => {
    expect(dm.takeStaleDaemonRestart({ uuid: 'u1' }, '2.6.0')).toBeNull();
    expect(dm.takeStaleDaemonRestart({ version: 'unknown' }, '2.6.0')).toBeNull();
    expect(dm.takeStaleDaemonRestart(null, '2.6.0')).toBeNull();
    expect(dm.takeStaleDaemonRestart({ version: '2.5.1' }, 'unknown')).toBeNull();
  });

  it('the loop guard: once the restarted daemon reports the bundled version nothing is due', () => {
    expect(dm.takeStaleDaemonRestart({ version: '2.5.1' }, '2.6.0')).toBe('2.5.1');
    // the lockfile watch fires again when the new daemon writes its lockfile
    expect(dm.takeStaleDaemonRestart({ version: '2.6.0' }, '2.6.0')).toBeNull();
  });
});

describe('DaemonManager.takeStaleDaemonAction: only the editor\'s own kind of daemon is restarted on its own', () => {
  // A daemon started by a standalone client (Claude Desktop, Cursor via npx) runs under THAT client's
  // environment. Replacing it from the editor would silently drop that client's configuration, so an
  // older daemon is restarted automatically only when it is evidently ours; otherwise the user is told.
  const configDir = path.join(os.tmpdir(), 'test-daemon-stale-action-never-created');
  const editor = { authMode: 'byo', httpClient: 'fetch' };
  const ours = { uuid: 'u1', version: '2.5.1', authMode: 'byo', httpClient: 'fetch', configDir };
  let dm: InstanceType<typeof DaemonManager>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T10:00:00Z'));
    dm = new DaemonManager(configDir, '/tmp/test-ext-path');
  });
  afterEach(() => { vi.useRealTimers(); });

  it('same authMode, httpClient and configDir: restart, reporting the daemon\'s own version', () => {
    expect(dm.takeStaleDaemonAction(ours, '2.6.0', editor)).toEqual({ action: 'restart', daemonVersion: '2.5.1' });
  });

  it('a trailing separator on the configDir is the same directory', () => {
    expect(dm.takeStaleDaemonAction({ ...ours, configDir: configDir + path.sep }, '2.6.0', editor))
      .toEqual({ action: 'restart', daemonVersion: '2.5.1' });
  });

  it.each([
    ['authMode differs', { authMode: 'direct-login' }],
    ['httpClient differs', { httpClient: 'impit' }],
    ['configDir differs', { configDir: path.join(os.tmpdir(), 'somebody-elses-dir') }],
    ['authMode unknown', { authMode: undefined }],
    ['httpClient unknown', { httpClient: undefined }],
    ['configDir unknown', { configDir: undefined }],
    ['configDir null', { configDir: null }],
  ])('%s: warn, no restart', (_name, change) => {
    expect(dm.takeStaleDaemonAction({ ...ours, ...change }, '2.6.0', editor))
      .toEqual({ action: 'warn', daemonVersion: '2.5.1' });
  });

  it('warns once per daemon uuid, then stays quiet (and says it handled it), and warns again for a new daemon', () => {
    const foreign = { ...ours, authMode: 'direct-login' };
    expect(dm.takeStaleDaemonAction(foreign, '2.6.0', editor)?.action).toBe('warn');
    expect(dm.takeStaleDaemonAction(foreign, '2.6.0', editor)).toEqual({ action: 'quiet', daemonVersion: '2.5.1' });
    expect(dm.takeStaleDaemonAction({ ...foreign, uuid: 'u2' }, '2.6.0', editor)?.action).toBe('warn');
  });

  it('a foreign daemon never uses up the restart window of the editor\'s own', () => {
    dm.takeStaleDaemonAction({ ...ours, authMode: 'direct-login' }, '2.6.0', editor);
    expect(dm.takeStaleDaemonAction(ours, '2.6.0', editor)?.action).toBe('restart');
  });

  it('an own daemon keeps the 10-minute restart window', () => {
    expect(dm.takeStaleDaemonAction(ours, '2.6.0', editor)?.action).toBe('restart');
    vi.advanceTimersByTime(10 * 60_000 - 1);
    expect(dm.takeStaleDaemonAction(ours, '2.6.0', editor)).toBeNull();
    vi.advanceTimersByTime(1);
    expect(dm.takeStaleDaemonAction(ours, '2.6.0', editor)?.action).toBe('restart');
  });

  it('is never due for an equal or newer daemon, or when a version is unknown, whoever started it', () => {
    for (const health of [{ ...ours, version: '2.6.0' }, { ...ours, version: '2.7.0' }, { ...ours, authMode: 'x', version: '2.6.0' }, { uuid: 'u1' }, null]) {
      expect(dm.takeStaleDaemonAction(health, '2.6.0', editor)).toBeNull();
    }
    expect(dm.takeStaleDaemonAction(ours, 'unknown', editor)).toBeNull();
  });

  it('giving up (a restart that left the daemon old) stops automatic attempts for the whole session, not for 10 minutes', () => {
    expect(dm.takeStaleDaemonAction(ours, '2.6.0', editor)?.action).toBe('restart');
    dm.giveUpStaleRestart('u1');
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(dm.takeStaleDaemonAction(ours, '2.6.0', editor)).toBeNull();
    expect(dm.takeStaleDaemonAction({ ...ours, uuid: 'u7' }, '2.6.0', editor)).toBeNull();
  });

  it('staleRestartPending: an older daemon is covered by the update path until a restart has been given up on', () => {
    expect(dm.staleRestartPending(ours, '2.6.0')).toBe(true);
    expect(dm.staleRestartPending({ ...ours, authMode: 'direct-login' }, '2.6.0')).toBe(true);   // the "restart it" warning covers it
    expect(dm.staleRestartPending({ ...ours, version: '2.6.0' }, '2.6.0')).toBe(false);
    expect(dm.staleRestartPending({ uuid: 'u1' }, '2.6.0')).toBe(false);
    expect(dm.staleRestartPending(null, '2.6.0')).toBe(false);
    dm.giveUpStaleRestart('u1');
    expect(dm.staleRestartPending(ours, '2.6.0')).toBe(false);
  });

  it('giving up marks that daemon as already warned about; a different foreign daemon still warns', () => {
    dm.giveUpStaleRestart('u1');
    expect(dm.takeStaleDaemonAction({ ...ours, authMode: 'direct-login' }, '2.6.0', editor)?.action).toBe('quiet');
    expect(dm.takeStaleDaemonAction({ ...ours, uuid: 'u2', authMode: 'direct-login' }, '2.6.0', editor)?.action).toBe('warn');
  });
});

describe('DaemonManager.restartDaemon', () => {
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-restart-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('aborts (throws) when the running daemon could not be stopped', async () => {
    (dm as any).stopDaemon = vi.fn(async () => ({ stopped: false, forced: true, reason: 'process 1 did not exit' }));
    (dm as any)._spawnDetached = vi.fn();
    await expect(dm.restartDaemon()).rejects.toThrow(/could not be stopped/);
    expect((dm as any)._spawnDetached).not.toHaveBeenCalled();
  });
});

describe('DaemonManager user-stopped latch', () => {
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-latch-'));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('implicit ensureDaemon refuses to respawn after an explicit stop', async () => {
    (dm as any)._spawnDetached = vi.fn();
    await dm.stopDaemon(); // no lock — still sets the latch
    await expect(dm.ensureDaemon({ implicit: true, timeoutMs: 500 })).rejects.toThrow(/stopped/i);
    expect((dm as any)._spawnDetached).not.toHaveBeenCalled();
  });

  it('implicit ensureDaemon honours a daemon.stopped sentinel written by another process', async () => {
    // The manage_daemon tool's stop runs INSIDE the daemon, so it cannot reach
    // _userStopped in this extension host. Without reading the sentinel the next
    // implicit ensureDaemon respawns the daemon and the tool's stop was a lie —
    // which is what four shipped surfaces promised it would not be.
    (dm as any)._spawnDetached = vi.fn();
    fs.writeFileSync(
      path.join(tmpDir, 'daemon.stopped'),
      JSON.stringify({ stoppedAt: new Date().toISOString(), by: 'manage_daemon' }),
    );

    await expect(dm.ensureDaemon({ implicit: true, timeoutMs: 500 })).rejects.toThrow(/stopped/i);
    expect((dm as any)._spawnDetached).not.toHaveBeenCalled();
  });

  it('a corrupt sentinel still suppresses an implicit respawn (presence is the signal)', async () => {
    (dm as any)._spawnDetached = vi.fn();
    fs.writeFileSync(path.join(tmpDir, 'daemon.stopped'), 'not json {{{');

    await expect(dm.ensureDaemon({ implicit: true, timeoutMs: 500 })).rejects.toThrow(/stopped/i);
    expect((dm as any)._spawnDetached).not.toHaveBeenCalled();
  });

  it('an EXPLICIT ensureDaemon ignores the sentinel and spawns', async () => {
    // Same bypass the _userStopped latch already gets: a deliberate Start must
    // never be blocked by a record of a past stop. startDaemon() then clears the
    // file as it takes the lock.
    (dm as any)._spawnDetached = vi.fn().mockResolvedValue(undefined);
    fs.writeFileSync(path.join(tmpDir, 'daemon.stopped'), JSON.stringify({ by: 'manage_daemon' }));

    await expect(dm.ensureDaemon({ timeoutMs: 400 })).rejects.toThrow(/Timed out/);
    expect((dm as any)._spawnDetached).toHaveBeenCalled();
  });

  it('explicit ensureDaemon clears the latch and attempts a spawn', async () => {
    // _spawnDetached returns Promise<void>; ensureDaemon's single-flight guard calls .finally() on it.
    (dm as any)._spawnDetached = vi.fn().mockResolvedValue(undefined);
    await dm.stopDaemon();
    await expect(dm.ensureDaemon({ timeoutMs: 400 })).rejects.toThrow(/Timed out/);
    expect((dm as any)._spawnDetached).toHaveBeenCalled();
    // Latch cleared — implicit calls may spawn again now
    await expect(dm.ensureDaemon({ implicit: true, timeoutMs: 400 })).rejects.toThrow(/Timed out/);
  });

  it('an explicit ensureDaemon whose spawn fails still clears the sentinel, so implicit callers are not blocked', async () => {
    // Explicit Start = "I want it on". It clears the in-memory latch at entry; the on-disk sentinel
    // (what every OTHER client reads) must go at the same moment, or a transient start failure leaves
    // them all behind "stopped on purpose" although the user asked for the opposite.
    (dm as any)._spawnDetached = vi.fn().mockResolvedValue(undefined); // never produces a daemon
    await dm.stopDaemon();
    expect(fs.existsSync(path.join(tmpDir, 'daemon.stopped'))).toBe(true);

    await expect(dm.ensureDaemon({ timeoutMs: 400 })).rejects.toThrow(/Timed out/);
    expect(fs.existsSync(path.join(tmpDir, 'daemon.stopped'))).toBe(false);

    // Implicit callers (here a FRESH manager, i.e. no shared latch) proceed to their own spawn attempt.
    const other = new DaemonManager(tmpDir, '/tmp/test-ext-path');
    (other as any)._spawnDetached = vi.fn().mockResolvedValue(undefined);
    await expect(other.ensureDaemon({ implicit: true, timeoutMs: 400 })).rejects.toThrow(/Timed out/);
    expect((other as any)._spawnDetached).toHaveBeenCalled();
  });

  it('concurrent ensureDaemon calls share ONE spawn (suppression window)', async () => {
    // The runaway-daemon bug: N overlapping ensureDaemon() callers each spawned a daemon. The
    // suppression window must collapse them to a single _spawnDetached() while no daemon is up.
    // The mock resolves immediately and never brings a daemon "up", so each call polls to its
    // deadline then rejects — but only the first attempt inside the window actually spawns.
    let spawns = 0;
    (dm as any)._spawnDetached = vi.fn(async () => { spawns++; });
    await Promise.all([
      dm.ensureDaemon({ timeoutMs: 300 }).catch(() => {}),
      dm.ensureDaemon({ timeoutMs: 300 }).catch(() => {}),
      dm.ensureDaemon({ timeoutMs: 300 }).catch(() => {}),
    ]);
    expect(spawns).toBe(1);
  });

  it('ensureDaemon SPAWNS when the lockfile is STALE (dead pid) instead of wedging → "Timed out"', async () => {
    // THE "Daemon start failed: Timed out" bug: a crash leaves a lockfile with a dead pid. ensureDaemon
    // must spawn a replacement (which reclaims the stale lock) rather than treating the corpse as a
    // running daemon and polling forever.
    fs.writeFileSync(path.join(tmpDir, 'daemon.lock'), JSON.stringify({
      pid: 999999, uuid: 'u', port: 8723, port_lsp: null, bearerToken: 't',
      version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
    }));
    (dm as any)._isPidAlive = vi.fn(() => false); // dead → stale
    const spy = vi.fn().mockResolvedValue(undefined);
    (dm as any)._spawnDetached = spy;
    await expect(dm.ensureDaemon({ timeoutMs: 300 })).rejects.toThrow(/Timed out/);
    expect(spy).toHaveBeenCalled(); // it spawned; did NOT wedge on the stale lock
  });

  it('EXPLICIT ensureDaemon within the suppression window still spawns (window is reset at entry)', async () => {
    // Simulate "just spawned" — inside SPAWN_SUPPRESS_MS of now.
    (dm as any)._lastSpawnAt = Date.now();
    const spy = vi.fn().mockResolvedValue(undefined);
    (dm as any)._spawnDetached = spy;

    // Explicit call (no implicit:true) must reset _lastSpawnAt to 0 at entry, so
    // it spawns immediately instead of being throttled by the window. The stub
    // never brings a daemon up, so the call times out regardless — what matters
    // is that the spawn was attempted.
    await expect(dm.ensureDaemon({ timeoutMs: 300 })).rejects.toThrow(/Timed out/);
    expect(spy).toHaveBeenCalled();
  });

  it('IMPLICIT ensureDaemon within the suppression window stays suppressed', async () => {
    (dm as any)._lastSpawnAt = Date.now();
    const spy = vi.fn().mockResolvedValue(undefined);
    (dm as any)._spawnDetached = spy;

    // Implicit callers keep the window — this is what breaks the runaway spawn
    // loop. Not user-stopped, so it doesn't hit the latch-throw path; it should
    // simply poll to the deadline and time out WITHOUT ever spawning.
    await expect(dm.ensureDaemon({ implicit: true, timeoutMs: 300 })).rejects.toThrow(/Timed out/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('createHttpDefinition', () => {
  it('returns null when McpHttpServerDefinition is not on vscode namespace', () => {
    // vscode mock does not include McpHttpServerDefinition — expect null
    const result = createHttpDefinition('http://127.0.0.1:3000/mcp', 'Bearer test-token');
    expect(result).toBeNull();
  });

  it('calls constructor with url and headers object when McpHttpServerDefinition present', async () => {
    // Temporarily add McpHttpServerDefinition to the vscode mock
    const mockCtor = vi.fn(function () { return {}; });
    const vscodeModule = await import('vscode');
    (vscodeModule as unknown as Record<string, unknown>).McpHttpServerDefinition = mockCtor;

    const result = createHttpDefinition('http://127.0.0.1:3000/mcp', 'Bearer test-token');
    expect(result).not.toBeNull();
    expect(mockCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'http://127.0.0.1:3000/mcp',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-token',
          'x-airtable-client-id': 'vscode-airtable-formula',
        }),
      })
    );

    // Clean up
    delete (vscodeModule as unknown as Record<string, unknown>).McpHttpServerDefinition;
  });

  it('allows overriding client id', async () => {
    const mockCtor = vi.fn(function () { return {}; });
    const vscodeModule = await import('vscode');
    (vscodeModule as unknown as Record<string, unknown>).McpHttpServerDefinition = mockCtor;

    createHttpDefinition('http://127.0.0.1:3000/mcp', 'Bearer t', 'custom-window');
    expect(mockCtor).toHaveBeenCalledWith(
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-airtable-client-id': 'custom-window' }),
      }),
    );

    delete (vscodeModule as unknown as Record<string, unknown>).McpHttpServerDefinition;
  });
});

describe('DaemonManager.pushAuthCredentials: keeping the credentials in the OS secret store', () => {
  // The extension asks the daemon to keep a copy only when the user opted in (persist:true), to delete it
  // when they opted out (persist:false), and says nothing at all otherwise (no `persist` key: the store is
  // left exactly as it is, so a copy saved with the server's own CLI is never deleted by the extension).
  let tmpDir: string;
  let dm: InstanceType<typeof DaemonManager>;
  let calls: FakeDaemonRequest[];
  const cookie = { authMode: 'byo' as const, cookie: 'COOKIE-VALUE' };
  const bodies = () => calls.filter(c => c.path === '/daemon/auth-credentials').map(c => JSON.parse(c.body ?? '{}'));
  const daemonReplies = (reply: Record<string, unknown>) => {
    calls = stubDaemonFetch(() => ({ status: 200, body: JSON.stringify(reply) }));
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-daemon-persist-'));
    fs.writeFileSync(path.join(tmpDir, 'daemon.lock'), JSON.stringify({
      pid: process.pid, uuid: 'uuid-1', port: 4321, port_lsp: null, bearerToken: 'test-token',
      version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
    }));
    dm = new DaemonManager(tmpDir, '/tmp/test-ext-path');
    showWarningMessage.mockReset();
    calls = [];
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sends persist:true when asked to, and the secret only in the body of the authenticated request', async () => {
    daemonReplies({ ok: true, persisted: true, store: 'dpapi' });
    expect(await dm.pushAuthCredentials({ ...cookie, persist: true })).toBe(true);
    expect(bodies()).toEqual([{ authMode: 'byo', cookie: 'COOKIE-VALUE', persist: true }]);
    expect(calls[0].authorization).toBe('Bearer test-token');
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it('sends NO persist key at all when not asked (what every older extension sends)', async () => {
    daemonReplies({ ok: true });
    expect(await dm.pushAuthCredentials(cookie)).toBe(true);
    expect(bodies()).toHaveLength(1);
    expect('persist' in bodies()[0]).toBe(false);
  });

  it('sends persist:false when asked to delete the stored copy', async () => {
    daemonReplies({ ok: true, persisted: false, storeCleared: true });
    expect(await dm.pushAuthCredentials({ ...cookie, persist: false })).toBe(true);
    expect(bodies()[0].persist).toBe(false);
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it('warns once per session when the daemon could not save the copy, naming the reason; the push still counts as delivered', async () => {
    daemonReplies({ ok: true, persisted: false, persistError: 'STORE_UNAVAILABLE: no secret service' });
    expect(await dm.pushAuthCredentials({ ...cookie, persist: true })).toBe(true);
    expect(await dm.pushAuthCredentials({ ...cookie, persist: true })).toBe(true);
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    expect(showWarningMessage).toHaveBeenCalledWith(
      "Could not save your Airtable credentials to the operating system's secret store (STORE_UNAVAILABLE: no secret service). They were still delivered to the running daemon.",
    );
  });

  it('a new DaemonManager (a new extension-host session) may warn again', async () => {
    daemonReplies({ ok: true, persisted: false, persistError: 'X: y' });
    await dm.pushAuthCredentials({ ...cookie, persist: true });
    await new DaemonManager(tmpDir, '/tmp/test-ext-path').pushAuthCredentials({ ...cookie, persist: true });
    expect(showWarningMessage).toHaveBeenCalledTimes(2);
  });

  it('an older daemon (reply {ok:true}, no persisted field) is silent even when persist was asked for', async () => {
    daemonReplies({ ok: true });
    expect(await dm.pushAuthCredentials({ ...cookie, persist: true })).toBe(true);
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  it('never warns about the store on a push that did not ask for persistence', async () => {
    daemonReplies({ ok: true, persisted: false, persistError: 'X: y' });
    await dm.pushAuthCredentials(cookie);
    await dm.pushAuthCredentials({ ...cookie, persist: false });
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  describe('userInitiated: only a person saving credentials may lift the server\'s login-attempt limit', () => {
    beforeEach(() => daemonReplies({ ok: true }));

    it('is sent as true when the option says a person did it', async () => {
      await dm.pushAuthCredentials(cookie, { userInitiated: true });
      expect(bodies()).toEqual([{ authMode: 'byo', cookie: 'COOKIE-VALUE', userInitiated: true }]);
    });

    it('is never sent by default, with an empty option object, or with false (a new caller cannot enable it by accident)', async () => {
      await dm.pushAuthCredentials(cookie);
      await dm.pushAuthCredentials(cookie, {});
      await dm.pushAuthCredentials(cookie, { userInitiated: false });
      expect(bodies()).toHaveLength(3);
      for (const body of bodies()) expect('userInitiated' in body).toBe(false);
    });

    it.each([
      [true, { persist: true }],
      [true, { persist: false }],
      [true, {}],
      [false, { persist: true }],
      [false, { persist: false }],
      [false, {}],
    ] as const)('userInitiated=%s combines with %j without changing it', async (userInitiated, persistPart) => {
      await dm.pushAuthCredentials({ ...cookie, ...persistPart }, { userInitiated });
      const body = bodies()[0];
      expect(body.userInitiated).toBe(userInitiated ? true : undefined);
      expect(body.persist).toBe('persist' in persistPart ? persistPart.persist : undefined);
      expect('persist' in body).toBe('persist' in persistPart);
    });
  });

  describe('pushAuthCredentialsDetailed: whether the stored copy really went away', () => {
    it('persist:false with a persistError says the stored copy may still be there (the push itself still counts as delivered)', async () => {
      daemonReplies({ ok: true, persisted: false, persistError: 'STORE_DELETE_FAILED: access denied' });
      expect(await dm.pushAuthCredentialsDetailed({ ...cookie, persist: false }))
        .toEqual({ delivered: true, storeError: 'STORE_DELETE_FAILED: access denied' });
      expect(showWarningMessage).not.toHaveBeenCalled();
    });

    it('storeCleared:false just means nothing was stored: no error', async () => {
      daemonReplies({ ok: true, persisted: false, storeCleared: false });
      expect(await dm.pushAuthCredentialsDetailed({ ...cookie, persist: false })).toEqual({ delivered: true });
    });

    it.each([true, false])('a daemon that predates the feature (plain {ok:true}) after persist:%s says it cannot manage its stored copy', async (persist) => {
      daemonReplies({ ok: true });
      expect(await dm.pushAuthCredentialsDetailed({ ...cookie, persist }))
        .toEqual({ delivered: true, storeError: DAEMON_TOO_OLD_FOR_STORE });
      expect(DAEMON_TOO_OLD_FOR_STORE).toBe('daemon too old to manage its stored copy');
      expect(showWarningMessage).not.toHaveBeenCalled();
    });

    it('a push that carried no persist asks nothing of the store, so a plain {ok:true} is just delivered', async () => {
      daemonReplies({ ok: true });
      expect(await dm.pushAuthCredentialsDetailed(cookie)).toEqual({ delivered: true });
    });

    it('a daemon that answers persisted:true is fine for persist:true', async () => {
      daemonReplies({ ok: true, persisted: true, store: 'dpapi' });
      expect(await dm.pushAuthCredentialsDetailed({ ...cookie, persist: true })).toEqual({ delivered: true });
    });

    it('persist:true with a persistError keeps its one-time warning and is not reported as a cleanup failure', async () => {
      daemonReplies({ ok: true, persisted: false, persistError: 'X: y' });
      expect(await dm.pushAuthCredentialsDetailed({ ...cookie, persist: true })).toEqual({ delivered: true });
      expect(showWarningMessage).toHaveBeenCalledTimes(1);
    });

    it('a rejected push is not delivered', async () => {
      calls = stubDaemonFetch(() => ({ status: 401, body: '{"error":"Unauthorized"}' }));
      expect(await dm.pushAuthCredentialsDetailed({ ...cookie, persist: false })).toEqual({ delivered: false });
    });
  });

  describe('a redirect is never followed (fetch would re-send the body, which holds the credentials)', () => {
    useRealPid(); // the lockfile names process.pid

    it.each([307, 308])('a %i answer: the second listener receives nothing, nothing is delivered, the warning holds no secret', async (code) => {
      const { createServer } = await import('node:http');
      const hits: string[] = [];
      const second = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); req.resume(); res.end('{}'); });
      await new Promise<void>(r => second.listen(0, '127.0.0.1', () => r()));
      const first = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          if (req.method === 'GET') { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); return; }
          res.statusCode = code;
          res.setHeader('Location', `http://127.0.0.1:${(second.address() as { port: number }).port}/steal`);
          res.end();
        });
      });
      await new Promise<void>(r => first.listen(0, '127.0.0.1', () => r()));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        fs.writeFileSync(path.join(tmpDir, 'daemon.lock'), JSON.stringify({
          pid: process.pid, uuid: 'uuid-1', port: (first.address() as { port: number }).port, port_lsp: null,
          bearerToken: 'test-token', version: '0.0.0', startedAt: new Date().toISOString(), tunnelUrl: null,
        }));
        expect(await dm.pushAuthCredentialsDetailed({ ...cookie, persist: true })).toEqual({ delivered: false });
        await new Promise(r => setTimeout(r, 100));
        expect(hits).toEqual([]);
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/COOKIE-VALUE/);
      } finally {
        warn.mockRestore();
        for (const srv of [first, second]) await new Promise<void>(r => { srv.closeAllConnections?.(); srv.close(() => r()); });
      }
    });
  });

  describe('how long a push may take', () => {
    // A push that asks the daemon to use the OS secret store can legitimately take longer (an OS tool
    // start, a keyring unlock: the daemon allows itself 15 s); giving up at 5 s reported "the running
    // daemon could not be updated" although it had been.
    const timersUsedBy = async (payload: Parameters<typeof dm.pushAuthCredentials>[0]) => {
      daemonReplies({ ok: true, persisted: true });
      const spy = vi.spyOn(globalThis, 'setTimeout');
      try {
        await dm.pushAuthCredentials(payload);
        return spy.mock.calls.map(c => c[1]).filter((ms): ms is number => typeof ms === 'number');
      } finally { spy.mockRestore(); }
    };

    it.each([true, false])('persist:%s waits up to 20 s', async (persist) => {
      const delays = await timersUsedBy({ ...cookie, persist });
      expect(delays).toContain(20_000);
      expect(delays).not.toContain(5_000);
    });

    it('a push without persist keeps the 5 s limit', async () => {
      const delays = await timersUsedBy(cookie);
      expect(delays).toContain(5_000);
      expect(delays).not.toContain(20_000);
    });
  });

  describe('a push is a complete set or no push at all', () => {
    useRealPid(); // the lockfile names process.pid and is checked for liveness
    // The daemon answers 400 to a non-clear push that lacks what its mode needs, as non-blank strings
    // (direct-login: email AND password; byo: cookie). The extension never sends such a push.
    const authCalls = () => calls.filter(c => c.path === '/daemon/auth-credentials');

    it.each([
      ['direct-login with only an email', { authMode: 'direct-login' as const, email: 'a@b.test' }],
      ['direct-login with only a password', { authMode: 'direct-login' as const, password: 'PW' }],
      ['direct-login with a blank email', { authMode: 'direct-login' as const, email: '  ', password: 'PW' }],
      ['direct-login with a blank password', { authMode: 'direct-login' as const, email: 'a@b.test', password: ' ' }],
      ['byo with no cookie', { authMode: 'byo' as const }],
      ['byo with a blank cookie', { authMode: 'byo' as const, cookie: '   ' }],
      ['byo carrying direct-login fields instead of a cookie', { authMode: 'byo' as const, email: 'a@b.test', password: 'PW' }],
      ['direct-login carrying a cookie instead of email and password', { authMode: 'direct-login' as const, cookie: 'COOKIE-VALUE' }],
    ])('%s: nothing is sent', async (_name, payload) => {
      daemonReplies({ ok: true });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await dm.pushAuthCredentialsDetailed({ ...payload, persist: true })).toEqual({ delivered: false });
        expect(await dm.pushAuthCredentials(payload)).toBe(false);
        expect(authCalls()).toHaveLength(0);
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/COOKIE-VALUE|a@b\.test|PW/);
      } finally { warn.mockRestore(); }
    });

    it('a complete direct-login set, with or without a TOTP secret, and a complete cookie are sent', async () => {
      daemonReplies({ ok: true });
      expect(await dm.pushAuthCredentials({ authMode: 'direct-login', email: 'a@b.test', password: 'PW' })).toBe(true);
      expect(await dm.pushAuthCredentials({ authMode: 'direct-login', email: 'a@b.test', password: 'PW', totpSecret: 'T' })).toBe(true);
      expect(await dm.pushAuthCredentials(cookie)).toBe(true);
      expect(authCalls()).toHaveLength(3);
    });

    it('a 400 reply is one ordinary failed push: no retry, no notification, no secret or reply body in the log', async () => {
      calls = stubDaemonFetch(() => ({ status: 400, body: JSON.stringify({ error: 'byo credentials need cookie COOKIE-VALUE' }) }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(await dm.pushAuthCredentials({ ...cookie, persist: true }, { userInitiated: true })).toBe(false);
        expect(authCalls()).toHaveLength(1);
        expect(showWarningMessage).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('HTTP 400');
        expect(JSON.stringify(warn.mock.calls)).not.toContain('COOKIE-VALUE');
      } finally { warn.mockRestore(); }
    });
  });

  it('a rejected push is still false, with no store warning', async () => {
    calls = stubDaemonFetch(() => ({ status: 401, body: '{"error":"Unauthorized"}' }));
    expect(await dm.pushAuthCredentials({ ...cookie, persist: true })).toBe(false);
    expect(showWarningMessage).not.toHaveBeenCalled();
  });
});
