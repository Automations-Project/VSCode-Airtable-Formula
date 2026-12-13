// manage_daemon action="status" / "doctor": the opt-in session cache (AIRTABLE_SESSION_CACHE).
// `status` shows session.sessionCache = { mode, state, reason, backend, savedAt, note } from the auth
// object's memory (getSessionCacheState) plus ONE injected read of the small pointer file
// (readSessionCacheInfo); `doctor`'s session check gains one sentence. Everything is injected: no
// daemon, no secret store, no network, no real config dir.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { manageDaemon } from '../src/daemon/manage.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

const CONFIG_DIR = process.platform === 'win32' ? 'C:\\Users\\someone\\.airtable-user-mcp' : '/home/someone/.airtable-user-mcp';
const noDaemon = () => ({ running: false, healthy: false, stale: false, healed: false, record: null, health: null });
const enoent = () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); };

const SAVED_INFO = { present: true, backend: 'secret-store', savedAt: '2026-12-13T09:00:00.000Z' };
const NO_INFO = { present: false, backend: null, savedAt: null };

function authWith(cacheState, over = {}) {
  return {
    isSessionDead: () => false,
    getLastTrip: () => null,
    getBusyState: () => ({ busy: false }),
    getBreakerRetryAt: () => null,
    getLoginGuardState: () => ({ state: 'ok', failures: 0, lastCode: null, lastAt: null, retryAt: null }),
    getSessionCacheState: () => cacheState,
    checkSessionHealth: async () => { throw new Error('must not be called'); },
    ...over,
  };
}

function makeDeps(over = {}) {
  const calls = { info: [], prime: 0, check: 0 };
  const deps = {
    configDir: CONFIG_DIR,
    origin: 'local',
    version: '2.7.4',
    env: { AIRTABLE_AUTH_MODE: 'direct-login' },
    auth: authWith({ mode: 'secret-store', state: 'none', reason: null }),
    getDaemonStatus: async () => noDaemon(),
    runtime: null,
    resolveEntry: () => '/ext/dist/mcp/index.mjs',
    readStopSentinel: () => null,
    getInjectedCredentials: () => null,
    getStoredCredentials: () => null,
    getStoredCredentialsStatus: () => ({ state: 'not-read', backend: 'secret-service', reason: null }),
    primeStoredCredentials: async () => { calls.prime++; return { state: 'not-read' }; },
    fileExists: () => false,
    readFile: enoent,
    readLoginBudgetState: async () => ({ recentFailures: 0, exhaustedUntil: null, notBefore: null }),
    readSessionCacheInfo: async (o) => { calls.info.push(o); return SAVED_INFO; },
    ...over,
  };
  return { deps, calls };
}

const status = async (over = {}, params = {}) => {
  const { deps, calls } = makeDeps(over);
  const out = await manageDaemon({ action: 'status', ...params }, deps);
  return { out, calls };
};
const doctor = async (over = {}, params = {}) => {
  const { deps, calls } = makeDeps(over);
  const out = await manageDaemon({ action: 'doctor', ...params }, deps);
  return { out, calls, check: (id) => out.checks.find((c) => c.id === id) };
};

describe('status: session.sessionCache', () => {
  it('direct-login: mode, state and reason from the auth memory, backend and savedAt from the one injected read', async () => {
    const { out, calls } = await status();
    const sc = out.session.sessionCache;
    assert.equal(sc.mode, 'secret-store');
    assert.equal(sc.state, 'none');
    assert.equal(sc.reason, null);
    assert.equal(sc.backend, 'secret-store');
    assert.equal(sc.savedAt, '2026-12-13T09:00:00.000Z');
    assert.equal(typeof sc.note, 'string');
    assert.ok(sc.note.length > 0);
    assert.deepEqual(Object.keys(sc).sort(), ['backend', 'mode', 'note', 'reason', 'savedAt', 'state']);
    assert.equal(calls.info.length, 1);
    assert.equal(calls.info[0].configDir, CONFIG_DIR);
  });

  it('is null in browser and byo mode, and neither the auth state nor the reader is consulted', async () => {
    for (const env of [{}, { AIRTABLE_AUTH_MODE: 'browser' }, { AIRTABLE_AUTH_MODE: 'byo' }]) {
      let asked = 0;
      const { out, calls } = await status({
        env,
        auth: authWith({ mode: 'file', state: 'saved', reason: null }, { getSessionCacheState: () => { asked++; return { mode: 'file', state: 'saved', reason: null }; } }),
      });
      assert.equal(out.session.sessionCache, null, JSON.stringify(env));
      assert.equal(calls.info.length, 0);
      assert.equal(asked, 0);
    }
  });

  const STATES = [
    ['off', { mode: 'off', state: 'off', reason: null }, NO_INFO, /off/i],
    ['none', { mode: 'secret-store', state: 'none', reason: null }, SAVED_INFO, /nothing|not yet|has not/i],
    ['restored', { mode: 'secret-store', state: 'restored', reason: null }, SAVED_INFO, /saved session/i],
    ['saved', { mode: 'file', state: 'saved', reason: null }, { present: true, backend: 'file', savedAt: '2026-12-13T09:05:00.000Z' }, /saved/i],
    ['not-saved', { mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' }, NO_INFO, /not saved|was not saved/i],
  ];
  for (const [name, state, info, note] of STATES) {
    it(`state ${name}: reported with its own note`, async () => {
      const { out } = await status({ auth: authWith(state), readSessionCacheInfo: async () => info });
      const sc = out.session.sessionCache;
      assert.equal(sc.state, state.state);
      assert.equal(sc.mode, state.mode);
      assert.equal(sc.reason, state.reason);
      assert.equal(sc.backend, info.backend);
      assert.equal(sc.savedAt, info.savedAt);
      assert.match(sc.note, note);
    });
  }

  it('the notes are distinct per state', async () => {
    const notes = new Set();
    for (const [, state, info] of STATES) {
      const { out } = await status({ auth: authWith(state), readSessionCacheInfo: async () => info });
      notes.add(out.session.sessionCache.note);
    }
    assert.equal(notes.size, STATES.length);
  });

  it('not-saved with SECURE_STORE_UNAVAILABLE under secret-store names the file value; a note never says it resets or bypasses a limit', async () => {
    const { out } = await status({ auth: authWith({ mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' }), readSessionCacheInfo: async () => NO_INFO });
    assert.match(out.session.sessionCache.note, /SECURE_STORE_UNAVAILABLE/);
    assert.match(out.session.sessionCache.note, /AIRTABLE_SESSION_CACHE=file/);
    for (const [, state, info] of STATES) {
      const r = await status({ auth: authWith(state), readSessionCacheInfo: async () => info });
      assert.doesNotMatch(r.out.session.sessionCache.note, /reset|bypass|shorten|limit/i);
    }
  });

  it('a pointer that exists but cannot be read: present with no backend still reports (backend null)', async () => {
    const { out } = await status({ readSessionCacheInfo: async () => ({ present: true, backend: null, savedAt: null }) });
    assert.equal(out.session.sessionCache.backend, null);
    assert.equal(out.session.sessionCache.savedAt, null);
    assert.equal(out.session.sessionCache.state, 'none');
  });

  const LEFTOVER = 'The session cache is off, but a session saved earlier is still on this machine: the next daemon start removes it, and so do "credentials clear" and "logout".';
  const OFF_NOTE = 'The session cache is off: each new server process logs in again.';

  it('off with a saved session still on the machine: the note says so and what removes it', async () => {
    for (const info of [SAVED_INFO, { present: true, backend: 'file', savedAt: '2026-12-13T09:05:00.000Z' }, { present: true, backend: null, savedAt: null }]) {
      const { out } = await status({ auth: authWith({ mode: 'off', state: 'off', reason: null }), readSessionCacheInfo: async () => info });
      assert.equal(out.session.sessionCache.state, 'off');
      assert.equal(out.session.sessionCache.note, LEFTOVER, JSON.stringify(info));
    }
  });

  it('off with nothing saved (or no reader): the note for off stays as it is', async () => {
    for (const readSessionCacheInfo of [async () => NO_INFO, undefined, async () => { throw new Error('x'); }]) {
      const { out } = await status({ auth: authWith({ mode: 'off', state: 'off', reason: null }), readSessionCacheInfo });
      assert.equal(out.session.sessionCache.note, OFF_NOTE);
    }
  });

  it('the leftover note is only for state off: a session saved while the cache is on keeps its own note', async () => {
    const { out } = await status({ auth: authWith({ mode: 'secret-store', state: 'saved', reason: null }), readSessionCacheInfo: async () => SAVED_INFO });
    assert.notEqual(out.session.sessionCache.note, LEFTOVER);
    assert.doesNotMatch(out.session.sessionCache.note, /still on this machine/);
  });

  it('savedAt is passed on only when it parses as a date', async () => {
    for (const [savedAt, expected] of [
      ['2026-12-13T09:00:00.000Z', '2026-12-13T09:00:00.000Z'],
      ['not a date', null], ['', null], ['<script>', null], ['/home/someone/.airtable-user-mcp', null], [12345, null], [null, null],
    ]) {
      const { out } = await status({ readSessionCacheInfo: async () => ({ present: true, backend: 'file', savedAt }) });
      assert.equal(out.session.sessionCache.savedAt, expected, String(savedAt));
    }
  });

  it('a reason that is not an upper-case code is never echoed: reason and note say UNKNOWN', async () => {
    const leaky = 'could not write C:\\Users\\someone\\.airtable-user-mcp for brwConn=SECRET';
    const { out } = await status({ auth: authWith({ mode: 'file', state: 'not-saved', reason: leaky }), readSessionCacheInfo: async () => NO_INFO });
    const sc = out.session.sessionCache;
    assert.equal(sc.reason, 'UNKNOWN');
    assert.match(sc.note, /\(UNKNOWN\)/);
    assert.ok(!JSON.stringify(out).includes('SECRET') && !JSON.stringify(sc).includes('someone'));
    for (const reason of ['lower_case', 'WITH SPACE', '', 'X'.repeat(80), 42]) {
      const r = await status({ auth: authWith({ mode: 'file', state: 'not-saved', reason }), readSessionCacheInfo: async () => NO_INFO });
      assert.equal(r.out.session.sessionCache.reason, 'UNKNOWN', String(reason));
    }
  });

  it('status starts no OS tool: only the injected reader runs, the secret-store slot is never primed', async () => {
    const { calls } = await status();
    assert.equal(calls.prime, 0);
    assert.equal(calls.info.length, 1);
  });

  it('survives the tunnel redaction: still reported, and it holds no path, e-mail, cookie or account id', async () => {
    const { out } = await status({ origin: 'tunnel' });
    const sc = out.session.sessionCache;
    assert.equal(sc.state, 'none');
    assert.equal(sc.backend, 'secret-store');
    assert.equal(out.configDir, null);
    const text = JSON.stringify(sc);
    assert.ok(!text.includes(CONFIG_DIR) && !/session-cache\.json|\.airtable-user-mcp|@|cookie|csrf/i.test(text), text);
  });

  it('is null (and status still answers) when the auth object has no getSessionCacheState or it throws', async () => {
    const plain = authWith(null);
    delete plain.getSessionCacheState;
    const missing = await status({ auth: plain });
    assert.equal(missing.out.ok, true);
    assert.equal(missing.out.session.sessionCache, null);
    const broken = await status({ auth: authWith(null, { getSessionCacheState: () => { throw new Error('boom'); } }) });
    assert.equal(broken.out.ok, true);
    assert.equal(broken.out.session.sessionCache, null);
  });

  it('a missing or throwing reader leaves backend and savedAt null; mode, state and reason still show', async () => {
    for (const readSessionCacheInfo of [undefined, async () => { throw new Error('not available in this build'); }]) {
      const { out } = await status({ readSessionCacheInfo });
      const sc = out.session.sessionCache;
      assert.equal(out.ok, true);
      assert.equal(sc.state, 'none');
      assert.equal(sc.backend, null);
      assert.equal(sc.savedAt, null);
    }
  });
});

describe('doctor: the session check and the session cache', () => {
  const SKIP_TEXT = 'Not tested. Call manage_daemon with action="doctor" and probe=true to test the login now.';

  it('restored: one sentence says this process runs on a saved session and made no login; the status stays skip', async () => {
    const { check, calls } = await doctor({ auth: authWith({ mode: 'secret-store', state: 'restored', reason: null }) });
    assert.equal(check('session').status, 'skip');
    assert.ok(check('session').detail.startsWith(SKIP_TEXT), check('session').detail);
    assert.match(check('session').detail, /runs on a saved session and made no login/);
    assert.equal(calls.check, 0);
    assert.equal(calls.info.length, 0, 'doctor reads the in-memory state only');
  });

  it('not-saved: the reason code is named; SECURE_STORE_UNAVAILABLE under secret-store names the file value', async () => {
    const { check } = await doctor({ auth: authWith({ mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' }) });
    assert.match(check('session').detail, /not saved \(SECURE_STORE_UNAVAILABLE\)/);
    assert.match(check('session').detail, /AIRTABLE_SESSION_CACHE=file/);
    assert.equal(check('session').status, 'skip');
  });

  it('not-saved with another reason, or under mode file: the code, and no hint about the file value', async () => {
    const a = await doctor({ auth: authWith({ mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_FAILED' }) });
    assert.match(a.check('session').detail, /not saved \(SECURE_STORE_FAILED\)/);
    assert.doesNotMatch(a.check('session').detail, /AIRTABLE_SESSION_CACHE=file/);
    const b = await doctor({ auth: authWith({ mode: 'file', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' }) });
    assert.doesNotMatch(b.check('session').detail, /AIRTABLE_SESSION_CACHE=file/);
  });

  it('off, none and saved add nothing; browser and byo add nothing', async () => {
    for (const state of [
      { mode: 'off', state: 'off', reason: null },
      { mode: 'secret-store', state: 'none', reason: null },
      { mode: 'file', state: 'saved', reason: null },
    ]) {
      const { check } = await doctor({ auth: authWith(state) });
      assert.ok(check('session').detail.startsWith(SKIP_TEXT));
      assert.doesNotMatch(check('session').detail, /saved session|not saved/i, JSON.stringify(state));
    }
    for (const env of [{}, { AIRTABLE_AUTH_MODE: 'byo' }]) {
      const { check } = await doctor({ env, auth: authWith({ mode: 'file', state: 'restored', reason: null }) });
      assert.doesNotMatch(check('session').detail, /saved session/i);
    }
  });

  it('statuses and fixes are unchanged: a warn / fail keeps its status, and no fix is a command that saves credentials', async () => {
    const withCache = { mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' };
    const latched = { isSessionDead: () => true, getLastTrip: () => ({ status: 401, reason: 'auth-401-persist', body: null }), getBreakerRetryAt: () => '2026-12-10T10:00:00.000Z' };
    const base = await doctor({ auth: authWith({ mode: 'off', state: 'off', reason: null }, latched) });
    const cached = await doctor({ auth: authWith(withCache, latched) });
    assert.equal(cached.check('session').status, base.check('session').status);
    assert.equal(cached.check('session').fix, base.check('session').fix);
    assert.equal(cached.out.ok, base.out.ok);
    assert.match(cached.check('session').detail, /not saved \(SECURE_STORE_UNAVAILABLE\)/);
    assert.doesNotMatch(cached.check('session').fix, /credentials set/);
  });

  it('a tunnel caller gets the same sentence; it holds no path, e-mail or cookie', async () => {
    const { check } = await doctor({ origin: 'tunnel', auth: authWith({ mode: 'secret-store', state: 'restored', reason: null }) });
    assert.match(check('session').detail, /runs on a saved session/);
    assert.ok(!check('session').detail.includes(CONFIG_DIR));
  });

  it('getSessionCacheState that throws or is missing never breaks the doctor', async () => {
    const broken = await doctor({ auth: authWith(null, { getSessionCacheState: () => { throw new Error('boom'); } }) });
    assert.equal(broken.check('session').status, 'skip');
    const plain = authWith(null);
    delete plain.getSessionCacheState;
    const missing = await doctor({ auth: plain });
    assert.equal(missing.check('session').status, 'skip');
  });
});
