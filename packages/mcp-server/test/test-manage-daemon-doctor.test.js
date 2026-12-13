// manage_daemon action="doctor": every check in each of its states, through injected
// `deps` only. No daemon, no OS secret store, no browser, no network: the real
// collaborators (getDaemonStatus, the credential slots, the filesystem) are replaced
// by fakes, so each state is reachable on any machine.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { manageDaemon, MANAGE_DAEMON_ACTIONS } from '../src/daemon/manage.js';
import { challengeAdvice } from '../src/challenge-advice.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

const CONFIG_DIR = process.platform === 'win32' ? 'C:\\Users\\someone\\.airtable-user-mcp' : '/home/someone/.airtable-user-mcp';
const ENTRY = process.platform === 'win32' ? 'C:\\ext\\dist\\mcp\\index.mjs' : '/ext/dist/mcp/index.mjs';
const BEARER = 'BEARER-TOKEN-MUST-NEVER-APPEAR';
const NEEDS_FIX = /^(warn|fail)$/;

// Secrets that are placed everywhere the doctor could read; none may reach its answer.
const LEAKS = ['leak-me@example.test', 'LEAK-PASSWORD-123', 'LEAK-TOTP-SECRET', 'LEAK-COOKIE-VALUE', 'LEAK-CSRF', BEARER];

const ids = ['lockfile', 'daemon', 'spawn-entry', 'version', 'stop-sentinel', 'config', 'credentials', 'session'];

const noDaemon = () => ({ running: false, healthy: false, stale: false, healed: false, record: null, health: null });
const healthyDaemon = (over = {}, health = {}) => ({
  running: true, healthy: true, stale: false, healed: false,
  record: {
    pid: 4242, uuid: 'u-daemon', port: 8723, version: '2.6.0', bearerToken: BEARER,
    startedAt: new Date(Date.now() - 90_000).toISOString(), tunnelUrl: null, ...over,
  },
  health: { ok: true, uuid: 'u-daemon', authMode: 'direct-login', httpClient: 'fetch', ...health },
});

const goodStore = { state: 'loaded', backend: 'dpapi', reason: null };

const enoent = () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); };
/** A readFile fake: `name` (login.json / credentials.json) holds `content` (an object is written as JSON); every other path is absent. */
const plainFile = (name, content) => (p) => {
  if (!String(p).endsWith(name)) return enoent();
  return typeof content === 'string' ? content : JSON.stringify(content);
};
const PLAIN_LOGIN = { email: 'leak-me@example.test', password: 'LEAK-PASSWORD-123', totpSecret: 'LEAK-TOTP-SECRET' };
const budgetOk = () => ({ recentFailures: 0, exhaustedUntil: null, notBefore: null });

/** Everything the doctor reads, all fake, all healthy by default (direct-login, credentials in the store). */
function makeDeps(over = {}) {
  const calls = { check: 0, prime: 0 };
  const deps = {
    configDir: CONFIG_DIR,
    origin: 'local',
    version: '2.6.0',
    env: { AIRTABLE_AUTH_MODE: 'direct-login' },
    auth: {
      isSessionDead: () => false,
      getLastTrip: () => null,
      getBreakerRetryAt: () => null,
      getLoginGuardState: () => ({ state: 'ok', failures: 0, lastCode: null, lastAt: null, retryAt: null }),
      checkSessionHealth: async () => { calls.check++; return { valid: true, userId: 'usrSECRETISH' }; },
    },
    getDaemonStatus: async () => healthyDaemon(),
    runtime: { uuid: 'u-daemon' },
    resolveEntry: () => ENTRY,
    readStopSentinel: () => null,
    getInjectedCredentials: () => null,
    primeStoredCredentials: async () => { calls.prime++; return goodStore; },
    getStoredCredentials: () => ({ email: 'leak-me@example.test', password: 'LEAK-PASSWORD-123', totpSecret: 'LEAK-TOTP-SECRET' }),
    getStoredCredentialsStatus: () => goodStore,
    fileExists: () => false,
    readFile: enoent,
    readLoginBudgetState: budgetOk,
    getProfileDir: () => `${CONFIG_DIR}/.chrome-profile`,
    ...over,
  };
  return { deps, calls };
}

// The holder check in manage.js needs record.pid === process.pid, so a "daemon in another
// process" is simply a record with a different pid (4242) and the holder is a record with ours.
const asHolder = (over = {}) => healthyDaemon({ pid: process.pid, ...over });

async function doctor(over = {}, params = {}) {
  const { deps, calls } = makeDeps(over);
  const out = await manageDaemon({ action: 'doctor', ...params }, deps);
  return { out, calls, check: (id) => out.checks.find((c) => c.id === id) };
}

describe('manage_daemon doctor: shape', () => {
  it('doctor is a listed action', () => {
    assert.ok(MANAGE_DAEMON_ACTIONS.includes('doctor'));
  });

  it('answers the eight checks in the fixed order, each with id, label, status, detail', async () => {
    const { out } = await doctor({ getDaemonStatus: async () => asHolder() });
    assert.equal(out.action, 'doctor');
    assert.deepEqual(out.checks.map((c) => c.id), ids);
    for (const c of out.checks) {
      assert.equal(typeof c.label, 'string');
      assert.ok(c.label.length > 0);
      assert.ok(['pass', 'warn', 'fail', 'skip'].includes(c.status), c.status);
      assert.equal(typeof c.detail, 'string');
      assert.ok(c.detail.length > 0, `${c.id} has no detail`);
    }
  });

  it('a fix is present for warn and fail and absent for pass (skip may carry one)', async () => {
    for (const over of [
      { getDaemonStatus: async () => asHolder() },
      { getDaemonStatus: async () => noDaemon() },
      { env: { AIRTABLE_AUTH_MODE: 'browser' }, fileExists: () => false },
    ]) {
      const { out } = await doctor(over);
      for (const c of out.checks) {
        if (NEEDS_FIX.test(c.status)) assert.ok(c.fix && c.fix.length > 0, `${c.id} ${c.status} must say what to do`);
        if (c.status === 'pass') assert.equal(c.fix, undefined, `${c.id} passed and must carry no fix`);
      }
    }
  });

  it('is JSON-serialisable and round-trips', async () => {
    const { out } = await doctor({ getDaemonStatus: async () => asHolder() });
    assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
  });
});

describe('manage_daemon doctor: ok and summary', () => {
  it('every check passing: ok true, "All checks passed." (needs a daemon in another process with the same settings, and probe)', async () => {
    const { out } = await doctor({ getDaemonStatus: async () => healthyDaemon(), runtime: null }, { probe: true });
    assert.deepEqual(out.checks.map((c) => c.status), ids.map(() => 'pass'));
    assert.equal(out.ok, true);
    assert.equal(out.summary, 'All checks passed.');
  });

  it('a skipped check is never "passed": "No problems found." names what was not tested', async () => {
    const { out } = await doctor({ getDaemonStatus: async () => asHolder() });
    // config (this process is the daemon) and session (no probe) are skips; the rest pass
    assert.deepEqual(out.checks.map((c) => c.status), ['pass', 'pass', 'pass', 'pass', 'pass', 'skip', 'pass', 'skip']);
    assert.equal(out.ok, true);
    assert.equal(out.summary, 'No problems found. Not tested: Daemon configuration, Airtable session.');
  });

  it('one failure: ok false, "1 problem(s): <label>."', async () => {
    const { out, check } = await doctor({
      getDaemonStatus: async () => asHolder(),
      resolveEntry: () => { throw Object.assign(new Error('Cannot find the daemon entry point. Tried: /a, /b'), { code: 'DAEMON_ENTRY_NOT_FOUND' }); },
    });
    assert.equal(out.ok, false);
    assert.equal(out.summary, `1 problem(s): ${check('spawn-entry').label}. Not tested: Daemon configuration, Airtable session.`);
  });

  it('failures plus warnings: both are counted, labels of the failures only', async () => {
    const { out, check } = await doctor({
      getDaemonStatus: async () => noDaemon(), // daemon: warn
      env: { AIRTABLE_AUTH_MODE: 'browser' },
      fileExists: () => false, // credentials (profile): fail
    });
    assert.equal(check('daemon').status, 'warn');
    assert.equal(check('credentials').status, 'fail');
    assert.equal(out.ok, false);
    assert.equal(out.summary, `1 problem(s): ${check('credentials').label}. 1 warning(s): ${check('daemon').label}. Not tested: ${['version', 'config', 'session'].map((id) => check(id).label).join(', ')}.`);
  });

  it('two failures list both labels', async () => {
    const { out, check } = await doctor({
      getDaemonStatus: async () => asHolder(),
      env: { AIRTABLE_AUTH_MODE: 'browser' },
      fileExists: () => false,
      resolveEntry: () => { throw Object.assign(new Error('no'), { code: 'DAEMON_ENTRY_NOT_FOUND' }); },
    });
    assert.equal(out.summary, `2 problem(s): ${check('spawn-entry').label}, ${check('credentials').label}. Not tested: ${check('config').label}, ${check('session').label}.`);
  });

  it('only warnings: ok stays true and the warning count is appended', async () => {
    const { out } = await doctor({ getDaemonStatus: async () => noDaemon() });
    assert.equal(out.ok, true);
    assert.equal(out.summary, 'No problems found. 1 warning(s): Shared daemon. Not tested: Server version, Daemon configuration, Airtable session.');
  });
});

describe('manage_daemon doctor: lockfile', () => {
  const cases = [
    ['absent', noDaemon(), 'pass', /no daemon is registered/i],
    ['valid and healthy', healthyDaemon(), 'pass', /valid/i],
    ['valid, daemon not answering, not stale', { ...healthyDaemon(), healthy: false, health: null }, 'pass', /valid/i],
    ['stale (the process is gone)', { running: false, healthy: false, stale: true, record: healthyDaemon().record, health: null }, 'warn', /stale/i],
    ['unparsable and old', { running: false, healthy: false, stale: true, record: null, health: null }, 'warn', /cannot be (read|parsed)|unparsable|not valid/i],
    ['unparsable but being written', { running: true, healthy: false, stale: false, record: null, health: null }, 'warn', /being written|cannot be (read|parsed)/i],
  ];
  for (const [name, state, status, detail] of cases) {
    it(name, async () => {
      const { check } = await doctor({ getDaemonStatus: async () => state });
      assert.equal(check('lockfile').status, status);
      assert.match(check('lockfile').detail, detail);
      if (status === 'warn') assert.match(check('lockfile').fix, /action="start"/);
    });
  }

  it('the diagnosis never asks for the lockfile to be reclaimed', async () => {
    let seen;
    await doctor({ getDaemonStatus: async (o) => { seen = o; return noDaemon(); } });
    assert.equal(seen.reclaimStale, undefined, 'a diagnosis must not mutate');
  });
});

describe('manage_daemon doctor: daemon', () => {
  it('healthy, this process is the daemon: pass with pid, port, uptime', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => asHolder() });
    assert.equal(check('daemon').status, 'pass');
    assert.ok(check('daemon').detail.includes(`pid ${process.pid}`), check('daemon').detail);
    assert.match(check('daemon').detail, /port 8723/);
    assert.match(check('daemon').detail, /up (1m|90s|1 minute)/i);
    assert.match(check('daemon').detail, /this process is the daemon/i);
  });

  it('healthy, this process is an in-process server next to it: pass, says so', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => healthyDaemon(), runtime: null });
    assert.equal(check('daemon').status, 'pass');
    assert.match(check('daemon').detail, /pid 4242/);
    assert.match(check('daemon').detail, /in-process server/i);
  });

  it('running but not healthy: warn, fix restart', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => ({ ...healthyDaemon(), healthy: false, health: null }) });
    assert.equal(check('daemon').status, 'warn');
    assert.match(check('daemon').detail, /not (healthy|answering)/i);
    assert.match(check('daemon').fix, /action="restart"/);
  });

  it('running but closing: warn, says it is shutting down', async () => {
    const { check } = await doctor({
      getDaemonStatus: async () => ({ ...healthyDaemon({}, { closing: true }), healthy: false }),
    });
    assert.equal(check('daemon').status, 'warn');
    assert.match(check('daemon').detail, /shutting down|closing/i);
    assert.ok(check('daemon').fix.length > 0);
  });

  it('not running: warn, this process serves in-process, fix start', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => noDaemon() });
    assert.equal(check('daemon').status, 'warn');
    assert.match(check('daemon').detail, /in-process/i);
    assert.match(check('daemon').fix, /action="start"/);
  });
});

describe('manage_daemon doctor: spawn-entry', () => {
  it('an existing path: pass, the path is named', async () => {
    const { check } = await doctor({});
    assert.equal(check('spawn-entry').status, 'pass');
    assert.ok(check('spawn-entry').detail.includes(ENTRY));
  });

  it('DAEMON_ENTRY_NOT_FOUND: fail, the tried paths are listed, fix says reinstall/update', async () => {
    const { check } = await doctor({
      resolveEntry: () => { throw Object.assign(new Error('Cannot find the daemon entry point. Tried: /a/index.mjs, /b/index.js'), { code: 'DAEMON_ENTRY_NOT_FOUND' }); },
    });
    assert.equal(check('spawn-entry').status, 'fail');
    assert.match(check('spawn-entry').detail, /\/a\/index\.mjs, \/b\/index\.js/);
    assert.match(check('spawn-entry').fix, /reinstall|update/i);
  });
});

describe('manage_daemon doctor: version', () => {
  const run = (mine, theirs, over = {}) => doctor({
    version: mine,
    getDaemonStatus: async () => healthyDaemon({ version: theirs }),
    ...over,
  });

  it('equal: pass', async () => {
    assert.equal((await run('2.6.0', '2.6.0')).check('version').status, 'pass');
  });

  it('daemon older and owned by another process: warn, restart it from the app that owns it (never restart it from here)', async () => {
    const { check } = await run('2.6.1', '2.5.9');
    assert.equal(check('version').status, 'warn');
    assert.match(check('version').detail, /2\.6\.1/);
    assert.match(check('version').detail, /2\.5\.9/);
    assert.equal(
      check('version').fix,
      'The daemon is older than this client. Restart it from the application that owns it (the Airtable Formula extension restarts an outdated daemon by itself).',
    );
    assert.doesNotMatch(check('version').fix, /action="restart"/);
  });

  it('this process IS the daemon and its record is older: restarting it is safe, so the fix says action="restart"', async () => {
    const { check } = await doctor({ version: '2.6.1', getDaemonStatus: async () => asHolder({ version: '2.5.9' }) });
    assert.equal(check('version').status, 'warn');
    assert.match(check('version').fix, /action="restart"/);
  });

  it('daemon newer: warn, update this client', async () => {
    const { check } = await run('2.5.0', '2.6.0');
    assert.equal(check('version').status, 'warn');
    assert.match(check('version').detail, /older/i);
    assert.match(check('version').fix, /update/i);
    assert.doesNotMatch(check('version').fix, /restart/);
  });

  it('compares numbers, not strings (2.10.0 is newer than 2.9.0)', async () => {
    const { check } = await run('2.9.0', '2.10.0');
    assert.match(check('version').detail, /older/i);
  });

  it('no daemon: skip', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => noDaemon() });
    assert.equal(check('version').status, 'skip');
  });

  it('a version that cannot be compared: skip, not a guess', async () => {
    const { check } = await run('unknown', '2.6.0');
    assert.equal(check('version').status, 'skip');
  });
});

describe('manage_daemon doctor: stop-sentinel', () => {
  const sentinel = { stoppedAt: '2026-12-10T09:30:00.000Z', pid: 1, uuid: 'x', by: 'extension', reason: null };

  it('absent: pass', async () => {
    assert.equal((await doctor({})).check('stop-sentinel').status, 'pass');
  });

  it('present, no healthy daemon: warn, who and when, fix start', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => noDaemon(), readStopSentinel: () => sentinel });
    assert.equal(check('stop-sentinel').status, 'warn');
    assert.match(check('stop-sentinel').detail, /editor extension/);
    assert.match(check('stop-sentinel').detail, /2026-12-10T09:30:00\.000Z/);
    assert.match(check('stop-sentinel').fix, /action="start"/);
  });

  for (const [by, text] of [['cli', /CLI/], ['manage_daemon', /manage_daemon/], ['somebody', /somebody/]]) {
    it(`names who stopped it (by=${by})`, async () => {
      const { check } = await doctor({ getDaemonStatus: async () => noDaemon(), readStopSentinel: () => ({ ...sentinel, by }) });
      assert.match(check('stop-sentinel').detail, text);
    });
  }

  it('present with a healthy daemon: pass, a live daemon outranks it', async () => {
    const { check } = await doctor({ readStopSentinel: () => sentinel });
    assert.equal(check('stop-sentinel').status, 'pass');
    assert.match(check('stop-sentinel').detail, /outranks|running/i);
  });

  it('present but the daemon is only running, not healthy: warn', async () => {
    const { check } = await doctor({
      getDaemonStatus: async () => ({ ...healthyDaemon(), healthy: false, health: null }),
      readStopSentinel: () => sentinel,
    });
    assert.equal(check('stop-sentinel').status, 'warn');
  });
});

describe('manage_daemon doctor: config', () => {
  it('a daemon in another process with the same settings: pass', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => healthyDaemon(), runtime: null });
    assert.equal(check('config').status, 'pass');
  });

  it('a different auth mode: warn, both are named, fix says restart from the right app', async () => {
    const { check } = await doctor({
      getDaemonStatus: async () => healthyDaemon({}, { authMode: 'browser' }),
      runtime: null,
    });
    assert.equal(check('config').status, 'warn');
    assert.match(check('config').detail, /authMode/);
    assert.match(check('config').detail, /browser/);
    assert.match(check('config').detail, /direct-login/);
    assert.match(check('config').fix, /restart/i);
  });

  it('a different http client: warn', async () => {
    const { check } = await doctor({
      getDaemonStatus: async () => healthyDaemon({}, { httpClient: 'impit' }),
      runtime: null,
    });
    assert.equal(check('config').status, 'warn');
    assert.match(check('config').detail, /httpClient/);
  });

  it('a daemon that does not report a field is not a mismatch', async () => {
    const { check } = await doctor({
      getDaemonStatus: async () => ({ ...healthyDaemon(), health: { ok: true, uuid: 'u-daemon' } }),
      runtime: null,
    });
    assert.notEqual(check('config').status, 'warn');
  });

  it('this process IS the daemon: skip (nothing to compare)', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => asHolder() });
    assert.equal(check('config').status, 'skip');
  });

  it('no daemon: skip', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => noDaemon() });
    assert.equal(check('config').status, 'skip');
  });
});

describe('manage_daemon doctor: credentials (direct-login and byo)', () => {
  const full = { email: 'leak-me@example.test', password: 'LEAK-PASSWORD-123', totpSecret: 'LEAK-TOTP-SECRET' };

  it('only the secret store has them: pass, names the operating system secret store', async () => {
    const { check } = await doctor({});
    assert.equal(check('credentials').status, 'pass');
    assert.match(check('credentials').detail, /operating system's secret store/);
    assert.match(check('credentials').detail, /dpapi/);
  });

  it('they were delivered to this daemon in memory: pass, names the daemon\'s memory (the editor or "credentials set" delivers it)', async () => {
    const { check } = await doctor({ getInjectedCredentials: () => full });
    assert.equal(check('credentials').status, 'pass');
    assert.ok(check('credentials').detail.includes('will come from this daemon\'s memory (delivered by the editor or by "credentials set")'), check('credentials').detail);
    assert.ok(!check('credentials').detail.includes('the editor (in memory)'), 'the old label is gone');
  });

  it('the environment has them: pass, names the variables (never the values)', async () => {
    const { check } = await doctor({
      getStoredCredentials: () => null,
      getStoredCredentialsStatus: () => ({ state: 'empty', backend: 'dpapi', reason: null }),
      env: { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_EMAIL: 'leak-me@example.test', AIRTABLE_PASSWORD: 'LEAK-PASSWORD-123' },
    });
    assert.equal(check('credentials').status, 'pass');
    assert.match(check('credentials').detail, /AIRTABLE_EMAIL/);
    assert.match(check('credentials').detail, /AIRTABLE_PASSWORD/);
  });

  it('only a plaintext file: pass but warn-worthy, so warn, with the move-it fix', async () => {
    const { check } = await doctor({
      getStoredCredentials: () => null,
      getStoredCredentialsStatus: () => ({ state: 'empty', backend: 'dpapi', reason: null }),
      readFile: plainFile('login.json', PLAIN_LOGIN),
    });
    assert.equal(check('credentials').status, 'warn');
    assert.match(check('credentials').detail, /login\.json/);
    assert.match(check('credentials').fix, /credentials set/);
    assert.match(check('credentials').fix, /delete/i);
  });

  it('a plaintext file next to the secret store: still warn', async () => {
    const { check } = await doctor({ readFile: plainFile('login.json', PLAIN_LOGIN) });
    assert.equal(check('credentials').status, 'warn');
  });

  const noStore = {
    getStoredCredentials: () => null,
    getStoredCredentialsStatus: () => ({ state: 'empty', backend: 'dpapi', reason: null }),
  };
  for (const [name, content, why] of [
    ['not JSON', 'this is not json {', /not valid JSON/i],
    ['JSON but not an object', '"just a string"', /not a JSON object/i],
    ['an object without the password', { email: 'leak-me@example.test' }, /password/],
    ['an empty email', { email: '  ', password: 'LEAK-PASSWORD-123' }, /email/],
    ['a number where a string belongs', { email: 'leak-me@example.test', password: 12345 }, /password/],
  ]) {
    it(`a plaintext login.json that is ${name} is NOT a source: warn says so, and with no other source the check fails`, async () => {
      const { check } = await doctor({ ...noStore, readFile: plainFile('login.json', content) });
      assert.equal(check('credentials').status, 'fail');
      assert.match(check('credentials').detail, /login\.json: present but unusable/);
      assert.match(check('credentials').detail, why);
      assert.ok(!/12345|leak-me|LEAK-PASSWORD/.test(JSON.stringify(check('credentials'))), 'no value of the file may appear');
    });

    it(`...and next to a working source it is a warning, not a pass (${name})`, async () => {
      const { check } = await doctor({ readFile: plainFile('login.json', content) });
      assert.equal(check('credentials').status, 'warn');
      assert.match(check('credentials').detail, /operating system's secret store/);
      assert.match(check('credentials').detail, /login\.json: present but unusable/);
      assert.match(check('credentials').fix, /login\.json/);
    });
  }

  it('a plaintext file that cannot be read (permission) is reported as unusable, not as absent', async () => {
    const { check } = await doctor({
      ...noStore,
      readFile: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
    });
    assert.equal(check('credentials').status, 'fail');
    assert.match(check('credentials').detail, /login\.json: present but unusable \(cannot be read\)/);
  });

  it('a complete plaintext file is a source; the detail names the file and never a value', async () => {
    const { check } = await doctor({ ...noStore, readFile: plainFile('login.json', PLAIN_LOGIN) });
    assert.equal(check('credentials').status, 'warn');
    assert.match(check('credentials').detail, /will come from the plaintext file login\.json/);
    assert.ok(!/leak-me|LEAK-/.test(JSON.stringify(check('credentials'))));
  });

  it('the secret store is unreadable but another source has them: warn, save them again', async () => {
    const { check } = await doctor({
      getInjectedCredentials: () => full,
      getStoredCredentials: () => null,
      getStoredCredentialsStatus: () => ({ state: 'unreadable', backend: 'dpapi', reason: 'the stored value could not be decrypted' }),
    });
    assert.equal(check('credentials').status, 'warn');
    assert.match(check('credentials').fix, /save them again|credentials set/i);
  });

  for (const state of ['empty', 'unavailable', 'failed', 'unreadable']) {
    it(`no source and the store is ${state}: fail with the exact fix text`, async () => {
      const { check } = await doctor({
        getStoredCredentials: () => null,
        getStoredCredentialsStatus: () => ({ state, backend: 'secret-service', reason: state === 'empty' ? null : 'secret-tool is not installed' }),
      });
      assert.equal(check('credentials').status, 'fail');
      assert.ok(check('credentials').fix.includes(
        'Save them once with "npx airtable-user-mcp credentials set", or turn on "Keep credentials for the daemon" in the Airtable Formula extension\'s settings, or open the editor so it can deliver them to the daemon.',
      ));
      assert.ok(check('credentials').detail.includes(state), check('credentials').detail);
    });
  }

  it('the store reason is reported when it explains the failure', async () => {
    const { check } = await doctor({
      getStoredCredentials: () => null,
      getStoredCredentialsStatus: () => ({ state: 'unavailable', backend: 'secret-service', reason: 'secret-tool is not installed' }),
    });
    assert.match(check('credentials').detail, /secret-tool is not installed/);
    assert.match(check('credentials').detail, /secret-service/);
  });

  it('byo: a cookie in the store passes; the same store holding only email/password does not', async () => {
    const byo = { env: { AIRTABLE_AUTH_MODE: 'byo' } };
    const ok = await doctor({ ...byo, getStoredCredentials: () => ({ cookie: 'LEAK-COOKIE-VALUE' }) });
    assert.equal(ok.check('credentials').status, 'pass');
    const no = await doctor({ ...byo }); // default fake store holds email/password only
    assert.equal(no.check('credentials').status, 'fail');
  });

  it('byo: names AIRTABLE_COOKIE, and credentials.json as the plaintext file', async () => {
    const env = { AIRTABLE_AUTH_MODE: 'byo', AIRTABLE_COOKIE: 'LEAK-COOKIE-VALUE', AIRTABLE_CSRF: 'LEAK-CSRF' };
    const { check } = await doctor({ env, readFile: plainFile('credentials.json', { cookie: 'LEAK-COOKIE-VALUE' }) });
    assert.match(check('credentials').detail, /AIRTABLE_COOKIE/);
    assert.match(check('credentials').detail, /credentials\.json/);
    assert.equal(check('credentials').status, 'warn');
  });

  it('primes the secret store once and reads its status afterwards', async () => {
    const order = [];
    const { check } = await doctor({
      primeStoredCredentials: async () => { order.push('prime'); return goodStore; },
      getStoredCredentialsStatus: () => { order.push('status'); return goodStore; },
    });
    assert.equal(check('credentials').status, 'pass');
    assert.deepEqual(order.slice(0, 2), ['prime', 'status']);
    assert.equal(order.filter((o) => o === 'prime').length, 1);
  });
});

describe('manage_daemon doctor: credentials (browser)', () => {
  const browser = { env: {} }; // no AIRTABLE_AUTH_MODE: the default is browser
  const EXISTS = 'The browser profile exists; whether a login was completed in it is not known without probe=true.';

  it('the profile directory exists: only a warning, because a browser launch alone creates it', async () => {
    const asked = [];
    const { check } = await doctor({ ...browser, fileExists: (p) => { asked.push(p); return true; } });
    assert.equal(check('credentials').status, 'warn');
    assert.equal(check('credentials').detail, EXISTS);
    assert.match(check('credentials').fix, /probe=true/);
    assert.ok(asked.some((p) => p.includes('.chrome-profile')));
  });

  it('with probe=true the session check answers that question, so the profile check passes', async () => {
    const { check } = await doctor({ ...browser, fileExists: () => true }, { probe: true });
    assert.equal(check('credentials').status, 'pass');
    assert.match(check('credentials').detail, /session check/);
    assert.equal(check('session').status, 'pass');
  });

  it('the profile directory is missing: fail, fix is login', async () => {
    const { check } = await doctor({ ...browser, fileExists: () => false });
    assert.equal(check('credentials').status, 'fail');
    assert.match(check('credentials').fix, /npx airtable-user-mcp login/);
  });

  it('does not touch the secret store in browser mode', async () => {
    const { calls } = await doctor({ ...browser, fileExists: () => true });
    assert.equal(calls.prime, 0);
  });
});

describe('manage_daemon doctor: session', () => {
  const SKIP_TEXT = 'Not tested. Call manage_daemon with action="doctor" and probe=true to test the login now.';
  const authWith = (over) => ({
    isSessionDead: () => false,
    getLastTrip: () => null,
    getBreakerRetryAt: () => null,
    getLoginGuardState: () => ({ state: 'ok', failures: 0, lastCode: null, lastAt: null, retryAt: null }),
    checkSessionHealth: async () => { throw new Error('must not be called'); },
    ...over,
  });

  it('nothing known and no probe: skip with the exact text, and nothing is sent', async () => {
    const { check, calls } = await doctor({});
    assert.equal(check('session').status, 'skip');
    assert.ok(check('session').detail.startsWith(SKIP_TEXT), check('session').detail);
    assert.equal(calls.check, 0);
  });

  it('breaker latched: fail with the reason and Airtable\'s captured body, and when it retries', async () => {
    const { check, calls } = await doctor({
      auth: authWith({
        isSessionDead: () => true,
        getLastTrip: () => ({ status: 401, reason: 'auth-401-persist', body: '{"error":"AUTHENTICATION_REQUIRED"}' }),
        getBreakerRetryAt: () => '2026-12-10T10:00:00.000Z',
      }),
    });
    assert.equal(check('session').status, 'fail');
    assert.match(check('session').detail, /auth-401-persist/);
    assert.match(check('session').detail, /AUTHENTICATION_REQUIRED/);
    assert.match(check('session').detail, /2026-12-10T10:00:00\.000Z/);
    assert.match(check('session').fix, /check them and save them again/i);
    assert.equal(calls.check, 0);
  });

  it('breaker latched by throttling (429/503): the fix is to wait, not to re-enter credentials', async () => {
    const { check } = await doctor({
      auth: authWith({
        isSessionDead: () => true,
        getLastTrip: () => ({ status: 429, reason: 'throttled', body: null }),
        getBreakerRetryAt: () => '2026-12-10T10:00:00.000Z',
      }),
    });
    assert.equal(check('session').status, 'fail');
    assert.match(check('session').fix, /wait|retr/i);
    assert.doesNotMatch(check('session').fix, /Ask the user to (check|save|copy)/i);
  });

  for (const state of ['rejected', 'blocked']) {
    it(`login guard ${state}: fail, quotes the guard's code, fix says re-enter the credentials`, async () => {
      const { check } = await doctor({
        auth: authWith({ getLoginGuardState: () => ({ state, failures: 3, lastCode: 'DIRECT_LOGIN_REJECTED', lastAt: '2026-12-10T09:00:00.000Z', retryAt: null }) }),
      });
      assert.equal(check('session').status, 'fail');
      assert.match(check('session').detail, /DIRECT_LOGIN_REJECTED/);
      assert.match(check('session').fix, /check them and save them again/i);
    });
  }

  for (const state of ['backing-off', 'challenged']) {
    it(`login guard ${state}: warn, says until when`, async () => {
      const { check } = await doctor({
        auth: authWith({ getLoginGuardState: () => ({ state, failures: 1, lastCode: 'DIRECT_LOGIN_NETWORK', lastAt: '2026-12-10T09:00:00.000Z', retryAt: '2026-12-10T09:15:00.000Z' }) }),
      });
      assert.equal(check('session').status, 'warn');
      assert.match(check('session').detail, /2026-12-10T09:15:00\.000Z/);
    });
  }

  it('the login guard is only read in direct-login (it is null in the other modes)', async () => {
    const { check } = await doctor({
      env: { AIRTABLE_AUTH_MODE: 'byo' },
      auth: authWith({ getLoginGuardState: () => null }),
    });
    assert.equal(check('session').status, 'skip');
  });

  it('a daemon in another process holds the session attached clients use: the detail says so', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => healthyDaemon(), runtime: null });
    assert.match(check('session').detail, /This process serves in-process; the daemon in pid 4242 holds the session that attached clients use\./);
  });

  it('that sentence is absent when this process is the daemon', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => asHolder() });
    assert.doesNotMatch(check('session').detail, /serves in-process/);
  });

  it('probe false never calls the session check; probe true calls it exactly once', async () => {
    const off = await doctor({}, { probe: false });
    assert.equal(off.calls.check, 0);
    const on = await doctor({}, { probe: true });
    assert.equal(on.calls.check, 1);
  });

  it('probe true, valid: pass', async () => {
    const { check } = await doctor({}, { probe: true });
    assert.equal(check('session').status, 'pass');
    assert.doesNotMatch(check('session').detail, /usrSECRETISH/, 'the user id is not echoed');
  });

  it('probe true, invalid: fail with the reason from the check', async () => {
    const { check } = await doctor({
      auth: authWith({ checkSessionHealth: async () => ({ valid: false, status: 401, error: 'Airtable answered 401 (no valid session)' }) }),
    }, { probe: true });
    assert.equal(check('session').status, 'fail');
    assert.match(check('session').detail, /Airtable answered 401/);
    assert.ok(check('session').fix.length > 0);
  });

  it('probe true works in browser mode too (the description says it can open a browser)', async () => {
    const { calls, check } = await doctor({ env: {}, fileExists: () => true }, { probe: true });
    assert.equal(calls.check, 1);
    assert.equal(check('session').status, 'pass');
  });

  it('probe true with a latched breaker still reports the breaker if the check fails', async () => {
    const { check } = await doctor({
      auth: authWith({
        isSessionDead: () => true,
        getLastTrip: () => ({ status: 403, reason: 'auth-403-persist', body: null }),
        checkSessionHealth: async () => ({ valid: false, error: 'SESSION_INVALID: latched' }),
      }),
    }, { probe: true });
    assert.equal(check('session').status, 'fail');
    assert.match(check('session').detail, /SESSION_INVALID: latched/);
  });

  it('no auth object: skip with a reason', async () => {
    const { check } = await doctor({ auth: null }, { probe: true });
    assert.equal(check('session').status, 'skip');
  });
});

describe('manage_daemon doctor: a check that cannot run is a skip, and the action still answers', () => {
  const boom = () => { throw new Error('exploded for the test'); };
  const cases = [
    ['lockfile', { getDaemonStatus: async () => boom() }],
    ['daemon', { getDaemonStatus: async () => boom() }],
    ['spawn-entry', { resolveEntry: () => { throw new Error('exploded for the test'); } }],
    ['stop-sentinel', { readStopSentinel: boom }],
    ['credentials', { primeStoredCredentials: async () => boom(), getInjectedCredentials: boom }],
    ['session', { auth: { isSessionDead: boom, getLastTrip: boom, getBreakerRetryAt: boom, getLoginGuardState: boom } }],
  ];
  for (const [id, over] of cases) {
    it(`${id}`, async () => {
      const { out, check } = await doctor(over);
      assert.deepEqual(out.checks.map((c) => c.id), ids);
      if (id === 'spawn-entry') {
        // A resolver that throws something other than DAEMON_ENTRY_NOT_FOUND could not run.
        assert.equal(check(id).status, 'skip');
      } else if (id !== 'session') {
        assert.ok(['skip', 'warn', 'pass'].includes(check(id).status));
      }
      assert.notEqual(check(id).status, 'fail', `${id} must not fail because the check itself broke`);
      assert.doesNotThrow(() => JSON.stringify(out));
    });
  }

  it('a probe whose session check throws is a skip', async () => {
    const { check } = await doctor({
      auth: { ...makeDeps().deps.auth, checkSessionHealth: async () => { throw new Error('exploded for the test'); } },
    }, { probe: true });
    assert.equal(check('session').status, 'skip');
    assert.match(check('session').detail, /exploded for the test/);
  });
});

describe('manage_daemon doctor: tunnel callers', () => {
  const tunnel = {
    origin: 'tunnel',
    getDaemonStatus: async () => asHolder({ port: 8723 }),
    readStopSentinel: () => ({ stoppedAt: '2026-12-10T09:30:00.000Z', pid: 777, uuid: 'u-old', by: 'cli', reason: null }),
    readFile: plainFile('login.json', PLAIN_LOGIN),
  };

  it('is answered (doctor is not a local-only action), with no path, pid or config dir anywhere', async () => {
    const { out } = await doctor(tunnel);
    assert.equal(out.refused, undefined);
    const text = JSON.stringify(out);
    const escaped = (value) => JSON.stringify(value).slice(1, -1); // how a path appears inside JSON text
    for (const needle of [CONFIG_DIR, ENTRY, String(process.pid), '8723', 'u-daemon', 'u-old']) {
      assert.ok(!text.includes(escaped(needle)), `a tunnel caller must not see ${needle}`);
    }
    assert.ok(!/\.airtable-user-mcp/.test(text));
  });

  it('keeps the verdicts and the fixes that need no host detail', async () => {
    const { out, check } = await doctor(tunnel);
    assert.equal(check('spawn-entry').status, 'pass');
    assert.equal(check('credentials').status, 'warn');
    assert.equal(out.checks.length, ids.length);
  });

  it('a missing entry file reports no tried paths to a tunnel caller', async () => {
    const { check } = await doctor({
      ...tunnel,
      resolveEntry: () => { throw Object.assign(new Error('Cannot find the daemon entry point. Tried: /secret/path/a, /secret/path/b'), { code: 'DAEMON_ENTRY_NOT_FOUND' }); },
    });
    assert.equal(check('spawn-entry').status, 'fail');
    assert.ok(!check('spawn-entry').detail.includes('/secret/path'));
  });

  it('M8: the free-text stop reason is blanked for a tunnel caller (and shown to a local one)', async () => {
    const sentinel = { stoppedAt: '2026-12-10T09:30:00.000Z', pid: 1, uuid: 'x', by: 'manage_daemon', reason: 'moving /home/someone/secret-project' };
    const remote = await doctor({ ...tunnel, getDaemonStatus: async () => noDaemon(), readStopSentinel: () => sentinel });
    assert.equal(remote.check('stop-sentinel').status, 'warn');
    assert.ok(!JSON.stringify(remote.out).includes('secret-project'));
    const local = await doctor({ getDaemonStatus: async () => noDaemon(), readStopSentinel: () => sentinel });
    assert.match(local.check('stop-sentinel').detail, /secret-project/);
  });

  it('a store reason that names a path is withheld too', async () => {
    const { out } = await doctor({
      ...tunnel,
      getStoredCredentials: () => null,
      getStoredCredentialsStatus: () => ({ state: 'unavailable', backend: 'dpapi', reason: `Windows PowerShell 5.1 was not found at ${CONFIG_DIR}\\powershell.exe` }),
      fileExists: () => false,
    });
    assert.ok(!JSON.stringify(out).includes(JSON.stringify(CONFIG_DIR).slice(1, -1)));
  });
});

describe('manage_daemon doctor: a client that runs without the daemon by configuration (AIRTABLE_NO_DAEMON)', () => {
  const NO_DAEMON_TEXT = 'This client runs without the shared daemon by configuration (AIRTABLE_NO_DAEMON).';
  const env = { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_NO_DAEMON: '1' };
  const sentinel = { stoppedAt: '2026-12-10T09:30:00.000Z', pid: 1, uuid: 'x', by: 'cli', reason: null };

  for (const [name, status] of [
    ['no daemon', noDaemon()],
    ['a daemon in another process', healthyDaemon({ version: '2.5.0' })],
  ]) {
    it(`${name}: daemon, version, config and stop-sentinel are skips with the configuration sentence and no fix`, async () => {
      const { check } = await doctor({ env, getDaemonStatus: async () => status, readStopSentinel: () => sentinel, runtime: null });
      for (const id of ['daemon', 'version', 'config', 'stop-sentinel']) {
        assert.equal(check(id).status, 'skip', id);
        assert.equal(check(id).detail, NO_DAEMON_TEXT, id);
        assert.equal(check(id).fix, undefined, id);
      }
    });
  }

  it('the other checks are unaffected, and nothing tells the model to start or restart a daemon', async () => {
    const { out, check } = await doctor({ env, getDaemonStatus: async () => noDaemon(), readStopSentinel: () => sentinel });
    assert.equal(check('spawn-entry').status, 'pass');
    assert.equal(check('credentials').status, 'pass');
    assert.ok(!/action="(start|restart)"/.test(JSON.stringify(out.checks.filter((c) => c.id !== 'lockfile' && c.id !== 'stop-sentinel'))));
  });

  it('a process that IS the daemon reports normally even with the variable set (the daemon was started by a CLI that had it)', async () => {
    const { check } = await doctor({ env, getDaemonStatus: async () => asHolder() });
    assert.equal(check('daemon').status, 'pass');
  });

  it('without the variable nothing changes', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => noDaemon() });
    assert.equal(check('daemon').status, 'warn');
  });
});

describe('manage_daemon doctor: the session fix matches the cause', () => {
  const NETWORK = 'This is a network problem (proxy, TLS inspection, DNS), not a login problem: check HTTPS_PROXY / NODE_EXTRA_CA_CERTS and the connection; the credentials do not need to be re-entered.';
  // The doctor's daemon in these rows reports httpClient "fetch"; the doctor spells no command line.
  const CHALLENGE = `Airtable is challenging automated logins from this machine. ${challengeAdvice('fetch', { command: false })}`;
  const RETRY_AT = '2026-12-10T10:00:00.000Z';
  // No fix may carry a command line that re-saves credentials, or advise restarting for a login problem.
  const FORBIDDEN = /credentials set|npx airtable-user-mcp|action="restart"|restart the daemon/i;

  const auth = (over) => ({
    isSessionDead: () => false, getLastTrip: () => null, getBreakerRetryAt: () => null,
    getLoginGuardState: () => ({ state: 'ok', failures: 0, lastCode: null, lastAt: null, retryAt: null }),
    checkSessionHealth: async () => ({ valid: true }),
    ...over,
  });
  const breaker = (trip) => auth({ isSessionDead: () => true, getLastTrip: () => trip, getBreakerRetryAt: () => RETRY_AT });
  const probeFails = (error, status) => auth({ checkSessionHealth: async () => ({ valid: false, status, error }) });
  const guard = (state, lastCode, retryAt = null) => auth({ getLoginGuardState: () => ({ state, failures: 2, lastCode, lastAt: '2026-12-10T09:00:00.000Z', retryAt }) });

  const SAVE = /check them and save them again/i;
  const rows = [
    // [name, auth, params, expected status, fix matcher (RegExp | exact string)]
    ['breaker, status 0 (proxy / CA failure)', breaker({ status: 0, reason: 'network', body: 'unable to verify the first certificate' }), {}, 'fail', NETWORK],
    ['breaker, reason network/page-eval', breaker({ status: null, reason: 'network/page-eval', body: null }), {}, 'fail', NETWORK],
    ['breaker, 429', breaker({ status: 429, reason: 'throttle', body: null }), {}, 'fail', /wait for the limit to reset/i],
    ['breaker, 503', breaker({ status: 503, reason: 'throttle', body: null }), {}, 'fail', /wait for the limit to reset/i],
    ['breaker, 401', breaker({ status: 401, reason: 'auth-401', body: '{"error":"AUTHENTICATION_REQUIRED"}' }), {}, 'fail', SAVE],
    ['breaker, persistent 403', breaker({ status: 403, reason: 'auth-403-persist', body: null }), {}, 'fail', SAVE],
    ['probe: DIRECT_LOGIN_NETWORK', probeFails('DIRECT_LOGIN_NETWORK: could not reach Airtable to log in (fetch failed).'), { probe: true }, 'fail', NETWORK],
    ['probe: LOGIN_CHALLENGED', probeFails('LOGIN_CHALLENGED: Airtable showed a verification page.'), { probe: true }, 'fail', CHALLENGE],
    ['probe: DIRECT_LOGIN_CHALLENGED', probeFails('DIRECT_LOGIN_CHALLENGED: challenge'), { probe: true }, 'fail', CHALLENGE],
    ['probe: DIRECT_LOGIN_NO_CSRF (bot challenge page)', probeFails('DIRECT_LOGIN_NO_CSRF: no csrfToken on the login page'), { probe: true }, 'fail', CHALLENGE],
    ['probe: CREDENTIALS_REJECTED', probeFails('CREDENTIALS_REJECTED: Airtable rejected them'), { probe: true }, 'fail', SAVE],
    ['probe: LOGIN_BLOCKED', probeFails('LOGIN_BLOCKED: blocked'), { probe: true }, 'fail', SAVE],
    ['probe: DIRECT_LOGIN_BAD_CREDENTIALS', probeFails('DIRECT_LOGIN_BAD_CREDENTIALS: wrong password'), { probe: true }, 'fail', SAVE],
    ['probe: DIRECT_LOGIN_2FA_REQUIRED', probeFails('DIRECT_LOGIN_2FA_REQUIRED: needs a code'), { probe: true }, 'fail', SAVE],
    ['probe: DIRECT_LOGIN_2FA_REJECTED', probeFails('DIRECT_LOGIN_2FA_REJECTED: wrong code'), { probe: true }, 'fail', SAVE],
    ['probe: DIRECT_LOGIN_TOTP_SECRET_INVALID', probeFails('DIRECT_LOGIN_TOTP_SECRET_INVALID: bad secret'), { probe: true }, 'fail', SAVE],
    ['probe: LOGIN_BUDGET_EXHAUSTED', probeFails('LOGIN_BUDGET_EXHAUSTED: too many'), { probe: true }, 'fail', /nothing lifts this earlier/i],
    ['probe: LOGIN_BACKOFF', probeFails('LOGIN_BACKOFF: wait 15s'), { probe: true }, 'fail', /Do not repeat the call before then/],
    ['probe: HTTP 429', probeFails('Airtable answered 429', 429), { probe: true }, 'fail', /wait for the limit to reset/i],
    ['probe: HTTP 401, no code', probeFails('Airtable answered 401', 401), { probe: true }, 'fail', SAVE],
    ['probe: unrecognised reason', probeFails('something odd happened'), { probe: true }, 'fail', /could not be classified/i],
    ['guard rejected (CREDENTIALS_REJECTED)', guard('rejected', 'CREDENTIALS_REJECTED'), {}, 'fail', SAVE],
    ['guard blocked', guard('blocked', 'LOGIN_BLOCKED'), {}, 'fail', SAVE],
    ['guard challenged', guard('challenged', 'LOGIN_CHALLENGED', RETRY_AT), {}, 'warn', CHALLENGE],
    ['guard backing-off after a network failure', guard('backing-off', 'DIRECT_LOGIN_NETWORK', RETRY_AT), {}, 'warn', NETWORK],
    ['guard backing-off', guard('backing-off', 'LOGIN_BACKOFF', RETRY_AT), {}, 'warn', /next one is allowed after 2026-12-10T10:00:00\.000Z/],
  ];
  for (const [name, a, params, status, fix] of rows) {
    it(name, async () => {
      const { check } = await doctor({ auth: a }, params);
      assert.equal(check('session').status, status, JSON.stringify(check('session')));
      if (typeof fix === 'string') assert.equal(check('session').fix, fix);
      else assert.match(check('session').fix, fix);
      assert.doesNotMatch(check('session').fix, FORBIDDEN);
    });
  }

  it('the old wrong advice is gone from every row (no shell command, no restart)', async () => {
    for (const [, a, params] of rows) {
      const { check } = await doctor({ auth: a }, params);
      assert.doesNotMatch(check('session').fix ?? '', FORBIDDEN);
    }
  });

  it('the throttle fix says until when the breaker retries', async () => {
    const { check } = await doctor({ auth: breaker({ status: 429, reason: 'throttle', body: null }) });
    assert.ok(check('session').fix.includes(RETRY_AT), check('session').fix);
  });

  it('browser and byo get the same cause-specific fix (a network failure is not a login problem in any mode)', async () => {
    for (const mode of ['byo', 'browser']) {
      const { check } = await doctor({ env: { AIRTABLE_AUTH_MODE: mode }, fileExists: () => true, auth: breaker({ status: 0, reason: 'network', body: null }) });
      assert.equal(check('session').fix, NETWORK, mode);
    }
  });
});

describe('manage_daemon doctor: the persisted login budget', () => {
  const run = (state, over = {}) => doctor({ readLoginBudgetState: async () => state, ...over });

  it('exhausted: fail with the count and the time, in a process whose in-memory guard is empty', async () => {
    const { check } = await run({ recentFailures: 5, exhaustedUntil: '2026-12-10T10:30:00.000Z', notBefore: null });
    assert.equal(check('session').status, 'fail');
    assert.match(check('session').detail, /5 Airtable login attempts from this machine failed in the last hour; no further attempts before 2026-12-10T10:30:00\.000Z\./);
    assert.match(check('session').fix, /2026-12-10T10:30:00\.000Z/);
    assert.match(check('session').fix, /nothing lifts this earlier/i);
    assert.doesNotMatch(check('session').fix, /credentials set|restart/i);
  });

  it('notBefore in the future: warn with the time', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const { check } = await run({ recentFailures: 2, exhaustedUntil: null, notBefore: soon });
    assert.equal(check('session').status, 'warn');
    assert.ok(check('session').detail.includes(soon));
  });

  it('notBefore from a CHALLENGE: warn naming the bot protection; the fix fits the HTTP client (fetch offers impit, impit does not)', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const state = { recentFailures: 0, exhaustedUntil: null, notBefore: soon, notBeforeKind: 'challenged' };
    const fetchRun = await run(state);
    const c1 = fetchRun.check('session');
    assert.equal(c1.status, 'warn');
    assert.match(c1.detail, /bot protection challenged a login attempt from this machine/);
    assert.ok(c1.detail.includes(soon));
    assert.match(c1.fix, /Options: AIRTABLE_HTTP_CLIENT=impit \(Chrome TLS impersonation\)/);
    assert.match(c1.fix, /AIRTABLE_AUTH_MODE=byo/);
    assert.match(c1.fix, /AIRTABLE_AUTH_MODE=browser/);
    assert.match(c1.fix, /Report this to the user/);
    assert.doesNotMatch(c1.fix, /credentials set|npx airtable-user-mcp|action="restart"|restart the daemon/i);
    assert.doesNotMatch(c1.fix, /retry/i);
    const impitRun = await run(state, { getDaemonStatus: async () => healthyDaemon({}, { httpClient: 'impit' }) });
    const c2 = impitRun.check('session');
    assert.match(c2.fix, /AIRTABLE_HTTP_CLIENT=impit is already in use and did not get past the challenge/);
    assert.doesNotMatch(c2.fix, /Options: AIRTABLE_HTTP_CLIENT=impit/);
    // An older kind of wait (or an old file without the word) keeps the generic wording.
    const plain = await run({ ...state, notBeforeKind: null });
    assert.match(plain.check('session').detail, /^The next login attempt is not allowed before /);
    assert.match(plain.check('session').fix, /next one is allowed after/);
  });

  it('notBefore already past: not reported', async () => {
    const { check } = await run({ recentFailures: 2, exhaustedUntil: null, notBefore: new Date(Date.now() - 60_000).toISOString() });
    assert.equal(check('session').status, 'skip');
  });

  it('no recent failures: nothing to report', async () => {
    const { check } = await run({ recentFailures: 0, exhaustedUntil: null, notBefore: null });
    assert.equal(check('session').status, 'skip');
  });

  it('is asked with the config dir and a clock, and only in direct-login', async () => {
    const asked = [];
    await run({ recentFailures: 0, exhaustedUntil: null, notBefore: null }, { readLoginBudgetState: async (o) => { asked.push(o); return budgetOk(); } });
    assert.equal(asked.length, 1);
    assert.equal(asked[0].configDir, CONFIG_DIR);
    assert.equal(typeof asked[0].now, 'number');
    const byo = [];
    await doctor({ env: { AIRTABLE_AUTH_MODE: 'byo' }, readLoginBudgetState: async () => { byo.push(1); return budgetOk(); } });
    assert.equal(byo.length, 0);
  });

  it('not reading it needs no network and no probe', async () => {
    const { calls } = await run({ recentFailures: 5, exhaustedUntil: '2026-12-10T10:30:00.000Z', notBefore: null });
    assert.equal(calls.check, 0);
  });

  it('a budget that cannot be read does not hide what is known: the rest is reported and the failure is noted', async () => {
    const { check } = await doctor({
      readLoginBudgetState: async () => { throw new Error('login budget state is not available in this build'); },
      auth: { isSessionDead: () => true, getLastTrip: () => ({ status: 0, reason: 'network', body: null }), getBreakerRetryAt: () => null, getLoginGuardState: () => null },
    });
    assert.equal(check('session').status, 'fail');
    assert.match(check('session').detail, /login budget could not be read: login budget state is not available in this build/);
  });

  it('a budget that cannot be read and nothing else known stays a skip', async () => {
    const { check } = await doctor({ readLoginBudgetState: async () => { throw new Error('nope'); } });
    assert.equal(check('session').status, 'skip');
    assert.match(check('session').detail, /Not tested\./);
    assert.match(check('session').detail, /could not be read: nope/);
  });
});

describe('manage_daemon doctor: no credential value is ever in the answer', () => {
  const scan = (out) => {
    const text = JSON.stringify(out);
    for (const secret of LEAKS) assert.ok(!text.includes(secret), `the doctor leaked ${secret}`);
    assert.ok(!/bearerToken/i.test(text));
  };

  it('every source present at once, local caller', async () => {
    const { out } = await doctor({
      getInjectedCredentials: () => ({ email: 'leak-me@example.test', password: 'LEAK-PASSWORD-123', totpSecret: 'LEAK-TOTP-SECRET', cookie: 'LEAK-COOKIE-VALUE', csrf: 'LEAK-CSRF' }),
      env: { AIRTABLE_AUTH_MODE: 'direct-login', AIRTABLE_EMAIL: 'leak-me@example.test', AIRTABLE_PASSWORD: 'LEAK-PASSWORD-123', AIRTABLE_TOTP_SECRET: 'LEAK-TOTP-SECRET', AIRTABLE_COOKIE: 'LEAK-COOKIE-VALUE', AIRTABLE_CSRF: 'LEAK-CSRF' },
      readFile: plainFile('login.json', PLAIN_LOGIN),
    }, { probe: true });
    scan(out);
  });

  it('byo, tunnel caller, store reason, latched breaker', async () => {
    const { out } = await doctor({
      origin: 'tunnel',
      env: { AIRTABLE_AUTH_MODE: 'byo', AIRTABLE_COOKIE: 'LEAK-COOKIE-VALUE', AIRTABLE_CSRF: 'LEAK-CSRF' },
      getStoredCredentials: () => ({ cookie: 'LEAK-COOKIE-VALUE', csrf: 'LEAK-CSRF' }),
      auth: { isSessionDead: () => true, getLastTrip: () => ({ status: 403, reason: 'x', body: '{"e":"y"}' }), getBreakerRetryAt: () => null, getLoginGuardState: () => null },
    });
    scan(out);
  });

  it('a daemon record carrying a bearer token', async () => {
    const { out } = await doctor({ getDaemonStatus: async () => healthyDaemon(), runtime: null });
    scan(out);
  });
});

describe('manage_daemon doctor: a fix that names a control action also names a way without the "daemon" category', () => {
  // The default profile (safe-write) refuses start/restart/stop; only status and doctor are always on.
  const sentinel = { by: 'extension', stoppedAt: '2026-12-10T09:30:00.000Z', reason: null };
  const staleRecord = healthyDaemon().record;
  const scenarios = {
    'stale lockfile': { getDaemonStatus: async () => ({ running: false, healthy: false, stale: true, record: staleRecord, health: null }) },
    'lockfile being written': { getDaemonStatus: async () => ({ running: true, healthy: false, stale: false, record: null, health: null }) },
    'unparsable lockfile': { getDaemonStatus: async () => ({ running: false, healthy: false, stale: true, record: null, health: null }) },
    'daemon shutting down': { getDaemonStatus: async () => ({ ...healthyDaemon({}, { closing: true }), healthy: false }) },
    'daemon not healthy': { getDaemonStatus: async () => ({ ...healthyDaemon(), healthy: false, health: null }) },
    'no daemon': { getDaemonStatus: async () => noDaemon() },
    'no daemon, stopped on purpose': { getDaemonStatus: async () => noDaemon(), readStopSentinel: () => sentinel },
    'older daemon this process holds': { getDaemonStatus: async () => asHolder({ version: '2.0.0' }) },
  };
  for (const [name, over] of Object.entries(scenarios)) {
    it(`${name}`, async () => {
      const { out } = await doctor(over);
      const fixes = out.checks.map((c) => c.fix).filter((f) => typeof f === 'string' && /action="(start|restart|stop)"/.test(f));
      assert.ok(fixes.length > 0, 'the scenario must produce a fix that names a control action');
      for (const fix of fixes) {
        assert.match(fix, /needs the "daemon" tool category/, fix);
        assert.match(fix, /npx airtable-user-mcp daemon (start|stop)/, fix);
      }
    });
  }

  it('a restart fix names stop THEN start, because the CLI has no restart', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => ({ ...healthyDaemon(), healthy: false, health: null }) });
    assert.match(check('daemon').fix, /npx airtable-user-mcp daemon stop`? then `?npx airtable-user-mcp daemon start/);
  });

  it('the deliberate-stop fix still leads with asking the user and adds the dashboard button', async () => {
    const { check } = await doctor({ getDaemonStatus: async () => noDaemon(), readStopSentinel: () => sentinel });
    assert.match(check('stop-sentinel').fix, /^Ask the user before starting it again\. To start it: manage_daemon with action="start" \(needs the "daemon" tool category; otherwise `npx airtable-user-mcp daemon start`\), or the Start button in the editor's Airtable dashboard\.$/);
  });
});
