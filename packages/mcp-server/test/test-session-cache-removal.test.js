import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { removeSavedCredentials, runCredentialsCommand } from '../src/credentials-cli.js';
import { startDaemonServer } from '../src/daemon/server.js';
import { resetSessionCacheForTest, saveCachedSession, deleteCachedSession, SESSION_CACHE_FILE } from '../src/session-cache.js';
import { createFakeSessionStore } from './fake-session-store.js';
import { isolateCredentials } from './isolate-credentials.js';
import { keepEventLoopAlive } from './keep-alive.js';

keepEventLoopAlive();
isolateCredentials();

/**
 * Where the saved login session is removed: `credentials clear`, `logout` (removeSavedCredentials),
 * the daemon's `clear` push, and the daemon's start when the switch is off. Every store is a fake.
 */

let home;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'atmcp-sessrm-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const storeError = (code, message = 'fake') => Object.assign(new Error(message), { code });

function fakeSecureStore(over = {}) {
  return {
    describe: async () => ({ backend: 'dpapi', available: true, reason: null }),
    read: async () => null,
    write: async () => ({ backend: 'dpapi' }),
    delete: async () => over.deleted ?? false,
  };
}

/** A session-cache `delete` that records its calls. */
function fakeSessionCache(over = {}) {
  const calls = [];
  return {
    calls,
    delete: async (opts) => {
      calls.push(opts);
      if (over.throws) throw over.throws;
      return over.result ?? { removed: false };
    },
  };
}

async function runCli(argv, over = {}) {
  const out = [];
  const err = [];
  const sessionCache = over.sessionCache ?? fakeSessionCache();
  const result = await runCredentialsCommand(argv, {
    secureStore: over.secureStore ?? fakeSecureStore(),
    sessionCache,
    getDaemonStatus: async () => ({ running: false, healthy: false, record: null, health: null }),
    daemonRequest: async () => { throw new Error('no daemon'); },
    readLoginBudgetState: async () => null,
    stdin: Readable.from([]),
    stdout: { write: (s) => out.push(String(s)) },
    stderr: { write: (s) => err.push(String(s)) },
    isTTY: true,
    env: {},
    home,
  });
  return { ...result, out: out.join(''), err: err.join(''), sessionCache };
}

const LEAKY = 'brwConn=FAKE-COOKIE-IN-AN-ERROR-MESSAGE-9876 and user.leak@example.test';
const leaky = (code) => Object.assign(new Error(`store said: ${LEAKY}`), { code });

describe('an unavailable store is silent and a failed store is reported without a secret (all three removal paths)', () => {
  it('credentials clear: UNAVAILABLE thrown by the store: no line, exit 0; FAILED: the code only, exit 1', async () => {
    const quiet = await runCli(['clear'], { sessionCache: fakeSessionCache({ throws: leaky('SECURE_STORE_UNAVAILABLE') }) });
    // a THROWN UNAVAILABLE (a store this machine does not have) is silent too: exit 0 and no error line
    assert.equal(quiet.exitCode, 0);
    assert.equal(quiet.err, '');
    assert.ok(!(quiet.out + quiet.err).includes('FAKE-COOKIE'));
    const quiet2 = await runCli(['clear'], { sessionCache: fakeSessionCache({ result: { removed: false, error: 'SECURE_STORE_UNAVAILABLE' } }) });
    assert.equal(quiet2.exitCode, 0);
    assert.equal(quiet2.err, '');
    const failed = await runCli(['clear'], { sessionCache: fakeSessionCache({ throws: leaky('SECURE_STORE_FAILED') }) });
    assert.equal(failed.exitCode, 1);
    assert.match(failed.err, /SECURE_STORE_FAILED/);
    assert.ok(!(failed.out + failed.err).includes('FAKE-COOKIE'));
    assert.ok(!(failed.out + failed.err).includes('user.leak@example.test'));
  });

  it('logout: UNAVAILABLE is silent and ok; FAILED is a warning with the code and no secret, ok: false', async () => {
    const run = async (sessionCache) => {
      const out = [];
      const result = await removeSavedCredentials({ secureStore: fakeSecureStore(), sessionCache, stdout: { write: (s) => out.push(s) }, home });
      return { result, out: out.join('') };
    };
    const quiet = await run(fakeSessionCache({ result: { removed: false, error: 'SECURE_STORE_UNAVAILABLE' } }));
    assert.equal(quiet.result.ok, true);
    assert.equal(quiet.out, '');
    const quietThrown = await run(fakeSessionCache({ throws: leaky('SECURE_STORE_UNAVAILABLE') }));
    assert.equal(quietThrown.result.ok, true);
    assert.equal(quietThrown.out, '');
    const failed = await run(fakeSessionCache({ throws: leaky('SECURE_STORE_FAILED') }));
    assert.equal(failed.result.ok, false);
    assert.match(failed.out, /SECURE_STORE_FAILED/);
    assert.ok(!failed.out.includes('FAKE-COOKIE') && !failed.out.includes('user.leak@example.test'));
  });
});

describe('a saved session in the plaintext file that cannot be removed is reported even on a machine with no secret store (M-1)', () => {
  const eacces = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  /** A real deleteCachedSession over a file-backed pointer it cannot unlink, next to a store that is UNAVAILABLE. */
  async function stuck() {
    const store = createFakeSessionStore();
    store.fail.write = 'SECURE_STORE_UNAVAILABLE';
    resetSessionCacheForTest(store.deps);
    await saveCachedSession({ configDir: home, mode: 'file', session: { email: 'a@example.test', cookieHeader: 'c=fake-cookie-1', csrfToken: 't', userId: 'u' } });
    assert.ok(fs.existsSync(path.join(home, SESSION_CACHE_FILE)));
    const deps = { deleteSecure: async () => { throw storeError('SECURE_STORE_UNAVAILABLE'); }, fs: { unlinkSync: eacces, rmSync: eacces } };
    return { delete: (opts) => deleteCachedSession({ ...opts, deps }) };
  }

  it('credentials clear: exit 1 and "could not remove the saved login session"', async () => {
    const r = await runCli(['clear'], { sessionCache: await stuck() });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /Could not remove the saved login session: FILE_WRITE_FAILED/);
  });

  it('logout: ok false and a warning naming the saved login session', async () => {
    const out = [];
    const r = await removeSavedCredentials({ secureStore: fakeSecureStore(), sessionCache: await stuck(), stdout: { write: (s) => out.push(s) }, home });
    assert.equal(r.ok, false);
    assert.match(out.join(''), /the saved login session could not be removed \(FILE_WRITE_FAILED\)/);
  });
});

describe('credentials clear removes the saved login session', () => {
  it('always asks with force: true for this home, whatever the switch says', async () => {
    const r = await runCli(['clear']);
    assert.deepEqual(r.sessionCache.calls, [{ configDir: home, force: true }]);
    assert.equal(r.exitCode, 0);
    assert.equal(r.out, 'Nothing was saved.\n', 'nothing extra is printed when nothing was removed');
  });

  it('prints one line when a session was removed', async () => {
    const r = await runCli(['clear'], { sessionCache: fakeSessionCache({ result: { removed: true } }) });
    assert.equal(r.exitCode, 0);
    assert.match(r.out, /Removed the saved login session\.\n/);
  });

  it('a failure is reported with its code, exit 1, and the credentials removal still ran', async () => {
    const r = await runCli(['clear'], {
      secureStore: fakeSecureStore({ deleted: true }),
      sessionCache: fakeSessionCache({ result: { removed: false, error: 'SECURE_STORE_FAILED' } }),
    });
    assert.equal(r.exitCode, 1);
    assert.match(r.out, /Removed the saved credentials/);
    assert.match(r.err, /Could not remove the saved login session: SECURE_STORE_FAILED/);
  });

  it('a store this machine does not have is not a failure for the session', async () => {
    const r = await runCli(['clear'], { sessionCache: fakeSessionCache({ result: { removed: false, error: 'SECURE_STORE_UNAVAILABLE' } }) });
    assert.equal(r.exitCode, 0);
    assert.equal(r.err, '');
  });

  it('the session is still removed when removing the credentials failed', async () => {
    const secureStore = { ...fakeSecureStore(), delete: async () => { throw storeError('SECURE_STORE_FAILED'); } };
    const r = await runCli(['clear'], { secureStore });
    assert.equal(r.exitCode, 1);
    assert.equal(r.sessionCache.calls.length, 1);
  });

  it('a throwing session removal is a failure line, never a crash', async () => {
    const r = await runCli(['clear'], { sessionCache: fakeSessionCache({ throws: new Error('boom with no secret') }) });
    assert.equal(r.exitCode, 1);
    assert.match(r.err, /Could not remove the saved login session/);
  });
});

describe('logout (removeSavedCredentials) removes the saved login session', () => {
  const deps = (sessionCache, secureStore = fakeSecureStore()) => {
    const out = [];
    return { out, d: { secureStore, sessionCache, stdout: { write: (s) => out.push(s) }, home } };
  };

  it('asks with force: true; prints nothing when nothing was removed; the result keeps its shape', async () => {
    const sc = fakeSessionCache();
    const { out, d } = deps(sc);
    assert.deepEqual(await removeSavedCredentials(d), { ok: true, removed: false });
    assert.deepEqual(sc.calls, [{ configDir: home, force: true }]);
    assert.equal(out.join(''), '');
  });

  it('prints a line when a session was removed', async () => {
    const { out, d } = deps(fakeSessionCache({ result: { removed: true } }));
    assert.equal((await removeSavedCredentials(d)).ok, true);
    assert.match(out.join(''), /Saved login session removed\./);
  });

  it('a failed removal: a warning naming "credentials clear", ok: false', async () => {
    const { out, d } = deps(fakeSessionCache({ result: { removed: false, error: 'SECURE_STORE_FAILED' } }));
    const r = await removeSavedCredentials(d);
    assert.equal(r.ok, false);
    assert.match(out.join(''), /Warning: the saved login session could not be removed \(SECURE_STORE_FAILED\).*credentials clear/);
  });

  it('an unavailable store is not a failure', async () => {
    const { out, d } = deps(fakeSessionCache({ result: { removed: false, error: 'SECURE_STORE_UNAVAILABLE' } }));
    assert.equal((await removeSavedCredentials(d)).ok, true);
    assert.equal(out.join(''), '');
  });

  it('works for real over the temp home: the pointer and the (fake) store item go', async () => {
    const store = createFakeSessionStore();
    resetSessionCacheForTest(store.deps);
    await saveCachedSession({
      configDir: home, mode: 'secret-store',
      session: { email: 'a@example.test', cookieHeader: 'c=fake-cookie-1', csrfToken: 't', userId: 'u' },
    });
    assert.ok(fs.existsSync(path.join(home, SESSION_CACHE_FILE)));
    const out = [];
    const r = await removeSavedCredentials({ secureStore: fakeSecureStore(), stdout: { write: (s) => out.push(s) }, home });
    assert.equal(r.ok, true);
    assert.ok(!fs.existsSync(path.join(home, SESSION_CACHE_FILE)));
    assert.ok(!store.items.has(home));
  });
});

// ---------------------------------------------------------------------------
// The daemon
// ---------------------------------------------------------------------------

describe('the daemon', () => {
  let srv;
  let savedAuthMode;
  beforeEach(() => { savedAuthMode = process.env.AIRTABLE_AUTH_MODE; });
  afterEach(async () => {
    if (srv) await srv.stop().catch(() => {});
    srv = null;
    if (savedAuthMode === undefined) delete process.env.AIRTABLE_AUTH_MODE; else process.env.AIRTABLE_AUTH_MODE = savedAuthMode;
  });

  const post = (body) => fetch(`http://127.0.0.1:${srv.port}/daemon/auth-credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${srv.bearerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (res) => ({ status: res.status, body: await res.json() }));

  function sessionCacheFake({ info = { present: false, backend: null, savedAt: null }, result = { removed: false }, never = false } = {}) {
    const f = { deletes: [], infos: [] };
    f.readInfo = (opts) => { f.infos.push(opts); return info; };
    f.delete = (opts) => {
      f.deletes.push(opts);
      return never ? new Promise(() => {}) : Promise.resolve(result);
    };
    return f;
  }

  describe('POST /daemon/auth-credentials { clear: true }', () => {
    it('also removes the saved login session (force: true), and the reply keeps its usual shape', async () => {
      const sc = sessionCacheFake({ result: { removed: true } });
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore({ deleted: true }), sessionCache: sc });
      sc.deletes.length = 0;
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, cleared: true, storeCleared: true });
      assert.deepEqual(sc.deletes, [{ configDir: home, force: true }]);
    });

    it('clear: true abandons a session that is being set up, once, BEFORE the first reset; a normal push does not', async () => {
      const { AirtableAuth } = await import('../src/auth.js');
      const auth = new AirtableAuth({ idleParkMs: 0, killBrowserTree: async () => ({ killed: false, pids: [] }) });
      const seen = [];
      const original = auth.abandonSession.bind(auth);
      auth.abandonSession = () => { seen.push({ loggedInAtCall: auth.isLoggedIn, generation: auth._sessionGeneration }); return original(); };
      srv = await startDaemonServer({ port: 0, configDir: home, auth, secureStore: fakeSecureStore(), sessionCache: sessionCacheFake() });
      auth.isLoggedIn = true;
      auth._credentials = { cookieHeader: 'brw=live', csrfToken: 'T' };
      const push = await post({ authMode: 'direct-login', email: 'a@example.test', password: 'fake-password-123' });
      assert.equal(push.status, 200);
      assert.deepEqual(seen, [], 'a normal credential push does not abandon');
      auth.isLoggedIn = true;
      auth._credentials = { cookieHeader: 'brw=live', csrfToken: 'T' };
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].loggedInAtCall, true, 'called before the first resetAuthSession()');
      assert.equal(auth._sessionGeneration, seen[0].generation + 1);
      assert.equal(auth.isLoggedIn, false);
    });

    it('resets the auth session after the saved session was removed too (a call that logged in during that await is not left running)', async () => {
      const { AirtableAuth } = await import('../src/auth.js');
      const auth = new AirtableAuth({ idleParkMs: 0, killBrowserTree: async () => ({ killed: false, pids: [] }) });
      const sc = sessionCacheFake();
      sc.delete = async (opts) => {
        sc.deletes.push(opts);
        await new Promise((r) => setTimeout(r, 20));
        auth.isLoggedIn = true;
        auth._credentials = { cookieHeader: 'brw=built-meanwhile', csrfToken: 'LATE' };
        auth.csrfToken = 'LATE';
        return { removed: true };
      };
      srv = await startDaemonServer({ port: 0, configDir: home, auth, secureStore: fakeSecureStore(), sessionCache: sc });
      sc.deletes.length = 0;
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.equal(sc.deletes.length, 1);
      assert.equal(auth.isLoggedIn, false);
      assert.equal(auth._credentials, null);
      assert.equal(auth.csrfToken, null);
    });

    it('a failed session removal is reported as persistError (a code), status 200', async () => {
      const sc = sessionCacheFake({ result: { removed: false, error: 'SECURE_STORE_FAILED' } });
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.equal(r.body.cleared, true);
      assert.match(r.body.persistError, /SECURE_STORE_FAILED/);
    });

    it('a store that throws with a secret in its message: the reply carries the code only', async () => {
      const sc = sessionCacheFake();
      sc.delete = async () => { throw leaky('SECURE_STORE_FAILED'); };
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.match(r.body.persistError, /SECURE_STORE_FAILED/);
      const text = JSON.stringify(r.body);
      assert.ok(!text.includes('FAKE-COOKIE') && !text.includes('user.leak@example.test'));
    });

    it('a plaintext file that cannot be removed next to an UNAVAILABLE store: the reply carries FILE_WRITE_FAILED in persistError', async () => {
      const eacces = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
      const store = createFakeSessionStore();
      store.fail.write = 'SECURE_STORE_UNAVAILABLE';
      resetSessionCacheForTest(store.deps);
      await saveCachedSession({ configDir: home, mode: 'file', session: { email: 'a@example.test', cookieHeader: 'c=fake-cookie-1', csrfToken: 't', userId: 'u' } });
      const deps = { deleteSecure: async () => { throw storeError('SECURE_STORE_UNAVAILABLE'); }, fs: { unlinkSync: eacces, rmSync: eacces } };
      const sc = sessionCacheFake();
      sc.delete = (opts) => deleteCachedSession({ ...opts, deps });
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.match(r.body.persistError, /FILE_WRITE_FAILED/);
    });

    it('an UNAVAILABLE store that throws is not reported either', async () => {
      const sc = sessionCacheFake();
      sc.delete = async () => { throw leaky('SECURE_STORE_UNAVAILABLE'); };
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      const r = await post({ clear: true });
      assert.equal(r.body.persistError, undefined);
    });

    it('an unavailable store is not reported', async () => {
      const sc = sessionCacheFake({ result: { removed: false, error: 'SECURE_STORE_UNAVAILABLE' } });
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      const r = await post({ clear: true });
      assert.equal(r.body.persistError, undefined);
    });

    it('a push of new credentials (not clear) does not touch the saved session', async () => {
      const sc = sessionCacheFake();
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      sc.deletes.length = 0;
      const r = await post({ authMode: 'direct-login', email: 'a@example.test', password: 'fake-password-123' });
      assert.equal(r.status, 200);
      assert.deepEqual(sc.deletes, []);
    });
  });

  describe('at start: opting out removes the saved session', () => {
    const PRESENT = { present: true, backend: 'secret-store', savedAt: '2026-12-13T10:00:00.000Z' };

    it('switch off (the default): a saved session is removed, without waiting for it, with one stderr line', async () => {
      const lines = [];
      const orig = console.error;
      console.error = (...a) => { lines.push(a.join(' ')); };
      try {
        const sc = sessionCacheFake({ info: PRESENT, never: true }); // a removal that never finishes
        srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
        assert.deepEqual(sc.deletes, [{ configDir: home }], 'removed without force');
        assert.ok(lines.some((l) => /saved login session/.test(l) && /removed/.test(l)));
      } finally {
        console.error = orig;
      }
    });

    it('switch off and nothing saved: nothing is removed', async () => {
      const sc = sessionCacheFake();
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      assert.deepEqual(sc.deletes, []);
    });

    it('switch on and direct-login: the saved session is kept', async () => {
      process.env.AIRTABLE_SESSION_CACHE = 'secret-store';
      process.env.AIRTABLE_AUTH_MODE = 'direct-login';
      const sc = sessionCacheFake({ info: PRESENT });
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      assert.deepEqual(sc.deletes, []);
    });

    it('switch on but another auth mode: this daemon will not use it, so it is removed', async () => {
      process.env.AIRTABLE_SESSION_CACHE = 'secret-store';
      process.env.AIRTABLE_AUTH_MODE = 'byo';
      const sc = sessionCacheFake({ info: PRESENT });
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      assert.deepEqual(sc.deletes, [{ configDir: home }]);
    });

    it('a throwing removal or info read never fails the start', async () => {
      const sc = sessionCacheFake({ info: PRESENT });
      sc.delete = () => { throw new Error('boom'); };
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc });
      assert.ok(srv.port > 0);
      await srv.stop();
      const sc2 = sessionCacheFake();
      sc2.readInfo = () => { throw new Error('boom'); };
      srv = await startDaemonServer({ port: 0, configDir: home, secureStore: fakeSecureStore(), sessionCache: sc2 });
      assert.ok(srv.port > 0);
    });
  });
});
