import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import { startDaemonServer } from '../src/daemon/server.js';
import { rotateToken } from '../src/daemon/token.js';
import {
  getInjectedCredentials,
  clearInjectedCredentials,
  getStoredCredentials,
  getStoredCredentialsStatus,
  setStoredCredentials,
  setInjectedCredentials,
  resetStoredCredentialsForTest,
  armPushGrace,
  waitForPushGrace,
} from '../src/daemon/cred-store.js';
import { keepEventLoopAlive } from './keep-alive.js';
import { resetSessionCacheForTest } from '../src/session-cache.js';
import { createFakeSessionStore } from './fake-session-store.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

keepEventLoopAlive();
// The saved-session item is removed by the clear / logout paths this file drives: keep it on a fake store.
resetSessionCacheForTest(createFakeSessionStore().deps);

let tmpDir;
let server;

before(async () => {
  tmpDir = join(tmpdir(), 'test-airtable-daemon-server-' + process.pid);
  mkdirSync(tmpDir, { recursive: true });
  server = await startDaemonServer({ port: 0, configDir: tmpDir });
});

after(async () => {
  if (server) {
    await server.stop().catch(() => {});
    server = null;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('startDaemonServer', () => {
  it('startDaemonServer is a function', () => {
    assert.strictEqual(typeof startDaemonServer, 'function');
  });

  it('binds on a port and returns object with .bearerToken getter and .stop()', () => {
    assert.ok(server, 'server should be defined');
    assert.ok(typeof server.port === 'number' && server.port > 0, `expected port > 0, got ${server.port}`);
    assert.ok(typeof server.bearerToken === 'string' && server.bearerToken.length > 0, 'bearerToken should be non-empty string');
    assert.strictEqual(typeof server.stop, 'function');
  });
});

describe('GET /daemon/health', () => {
  it('returns 200 with uptime JSON when correct bearer token provided', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/health`, {
      headers: { 'Authorization': `Bearer ${server.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.pid, process.pid);
    assert.ok(typeof body.uptimeMs === 'number', 'uptimeMs should be a number');
    // Phase 3: pageBusy snapshot is always present (idle when no auth yet).
    assert.ok(body.pageBusy && typeof body.pageBusy === 'object');
    assert.equal(typeof body.pageBusy.busy, 'boolean');
    assert.equal(typeof body.pageBusy.queued, 'number');
  });

  it('pageBusy reflects shared auth scheduler when options.auth is provided', async () => {
    const { AirtableAuth } = await import('../src/auth.js');
    const { PageScheduler } = await import('../src/page-scheduler.js');
    const tmpShared = join(tmpdir(), 'test-airtable-shared-auth-' + process.pid + '-' + Date.now());
    mkdirSync(tmpShared, { recursive: true });
    const scheduler = new PageScheduler({ maxQueue: 8 });
    const sharedAuth = new AirtableAuth({
      profileDir: join(tmpShared, 'profile'),
      idleParkMs: 0,
      scheduler,
      killBrowserTree: async () => ({ killed: false, pids: [] }),
    });
    const s = await startDaemonServer({
      port: 0,
      configDir: tmpShared,
      auth: sharedAuth,
    });
    try {
      // Hold exclusive work so health can observe active tool label.
      let release;
      const gate = new Promise((r) => { release = r; });
      const work = sharedAuth._enqueue(async () => {
        await gate;
        return 'ok';
      }, 'held');
      // Ambient tool context would set real names; fallback label is fine for this test.
      await new Promise((r) => setTimeout(r, 20));
      const response = await fetch(`http://127.0.0.1:${s.port}/daemon/health`, {
        headers: { Authorization: `Bearer ${s.bearerToken}` },
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.pageBusy.busy, true);
      assert.ok(body.pageBusy.active, 'expected active exclusive op on shared auth');
      assert.equal(body.pageBusy.active.tool, 'held');
      release();
      await work;
    } finally {
      await s.stop().catch(() => {});
      rmSync(tmpShared, { recursive: true, force: true });
    }
  });

  it('returns 401 when Authorization header is missing', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/health`);
    assert.strictEqual(response.status, 401);
    const body = await response.json();
    assert.strictEqual(body.error, 'Unauthorized');
  });

  it('accepts the token as ?token= query param (claude.ai secret-URL path)', async () => {
    const response = await fetch(
      `http://127.0.0.1:${server.port}/daemon/health?token=${encodeURIComponent(server.bearerToken)}`
    );
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
    // Secret rode the URL — response must be uncacheable and never leak via Referer.
    assert.strictEqual(response.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(response.headers.get('cache-control'), 'no-store');
  });

  it('returns 401 when ?token= is wrong', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/health?token=wrong-token`);
    assert.strictEqual(response.status, 401);
  });
});

describe('GET /daemon/session-health', () => {
  let s2;
  let tmp2;

  before(async () => {
    tmp2 = join(tmpdir(), 'test-airtable-session-health-' + process.pid);
    mkdirSync(tmp2, { recursive: true });
    // Inject the session check so the endpoint never launches a real browser.
    s2 = await startDaemonServer({
      port: 0,
      configDir: tmp2,
      getSessionHealth: async () => ({ valid: true, userId: 'usr123' }),
    });
  });

  after(async () => {
    if (s2) await s2.stop().catch(() => {});
    rmSync(tmp2, { recursive: true, force: true });
  });

  it('returns 401 when Authorization header is missing', async () => {
    const response = await fetch(`http://127.0.0.1:${s2.port}/daemon/session-health`);
    assert.strictEqual(response.status, 401);
  });

  it('reuses the shared browser and returns the injected session health', async () => {
    const response = await fetch(`http://127.0.0.1:${s2.port}/daemon/session-health`, {
      headers: { 'Authorization': `Bearer ${s2.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.valid, true);
    assert.strictEqual(body.userId, 'usr123');
  });
});

describe('POST /daemon/release-browser', () => {
  it('returns 401 when Authorization header is missing', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/release-browser`, { method: 'POST' });
    assert.strictEqual(response.status, 401);
  });

  it('returns ok:true with a valid bearer token (idempotent when no browser is open)', async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/release-browser`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${server.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
  });
});

describe('POST /daemon/auth-credentials', () => {
  const url = () => `http://127.0.0.1:${server.port}/daemon/auth-credentials`;
  const authed = (body) => ({
    method: 'POST',
    headers: { 'Authorization': `Bearer ${server.bearerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  after(() => clearInjectedCredentials());

  it('returns 401 when Authorization header is missing (and does not touch the store)', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authMode: 'byo', cookie: 'brw=should-not-store' }),
    });
    assert.strictEqual(response.status, 401);
    assert.equal(getInjectedCredentials(), null); // unauthorized request never stored creds
  });

  it('stores byo creds in memory and returns ok:true with a valid token', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({ authMode: 'byo', cookie: 'brw=1; sess=abc', csrf: 'CSRF-99' }));
    assert.strictEqual(response.status, 200);
    const body = await response.json();
    assert.strictEqual(body.ok, true);
    // setInjectedCredentials was called with the pushed creds.
    const stored = getInjectedCredentials();
    assert.equal(stored.authMode, 'byo');
    assert.equal(stored.cookie, 'brw=1; sess=abc');
    assert.equal(stored.csrf, 'CSRF-99');
  });

  it('stores direct-login creds (email/password/totpSecret) in memory', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({
      authMode: 'direct-login', email: 'u@x.com', password: 'p', totpSecret: 'JBSWY3DPEHPK3PXP',
    }));
    assert.strictEqual(response.status, 200);
    const stored = getInjectedCredentials();
    assert.equal(stored.authMode, 'direct-login');
    assert.equal(stored.email, 'u@x.com');
    assert.equal(stored.password, 'p');
    assert.equal(stored.totpSecret, 'JBSWY3DPEHPK3PXP');
  });

  it('rejects an invalid authMode with 400 (store unchanged)', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({ authMode: 'browser', cookie: 'brw=x' }));
    assert.strictEqual(response.status, 400);
    const body = await response.json();
    assert.strictEqual(body.ok, false);
    assert.equal(getInjectedCredentials(), null); // invalid request never stored creds
  });

  it('rejects a non-string secret field with 400', async () => {
    clearInjectedCredentials();
    const response = await fetch(url(), authed({ authMode: 'byo', cookie: 12345 }));
    assert.strictEqual(response.status, 400);
    assert.equal(getInjectedCredentials(), null);
  });
});

/**
 * The operating system's secret store is opt-in. Every test below injects a fake
 * (options.secureStore) and a real AirtableAuth on a temp profile; nothing here can
 * reach the real store. Values are fake.
 */
describe('POST /daemon/auth-credentials — secure store (persist / clear)', () => {
  const DL = { authMode: 'direct-login', email: 'user@example.test', password: 'not-a-real-password', totpSecret: 'FAKETOTPSECRET234' };
  const BYO = { authMode: 'byo', cookie: 'brw=fake; __Host-airtable-session=not-a-real-cookie', csrf: 'FAKE-CSRF-TOKEN' };
  const SECRET_NEEDLES = [DL.password, DL.totpSecret, BYO.cookie, BYO.csrf];
  let dir, srv, auth, fake, replies;

  function makeFake({ writeError = null, deleteError = null, deleteResult = true, backend = 'dpapi' } = {}) {
    const f = {
      calls: [],
      writeError, deleteError, deleteResult, backend,
      async read(arg) { f.calls.push(['read', arg]); return null; },
      async write(creds, arg) {
        f.calls.push(['write', structuredClone(creds), arg]);
        if (f.writeError) throw f.writeError;
        return { backend: f.backend };
      },
      async delete(arg) {
        f.calls.push(['delete', arg]);
        if (f.deleteError) throw f.deleteError;
        return f.deleteResult;
      },
      async describe(arg) { f.calls.push(['describe', arg]); return { backend: f.backend, available: true, reason: null }; },
    };
    return f;
  }
  const secureError = (code, message) => Object.assign(new Error(message), { code });

  async function boot(fakeOptions) {
    dir = join(tmpdir(), 'test-airtable-persist-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2));
    mkdirSync(dir, { recursive: true });
    const { AirtableAuth } = await import('../src/auth.js');
    auth = new AirtableAuth({
      profileDir: join(dir, 'profile'),
      idleParkMs: 0,
      killBrowserTree: async () => ({ killed: false, pids: [] }),
    });
    fake = makeFake(fakeOptions);
    srv = await startDaemonServer({ port: 0, configDir: dir, auth, secureStore: fake });
    replies = [];
  }
  const post = async (body) => {
    const response = await fetch(`http://127.0.0.1:${srv.port}/daemon/auth-credentials`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${srv.bearerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    replies.push(text);
    return { status: response.status, body: JSON.parse(text) };
  };
  const health = async () => {
    const response = await fetch(`http://127.0.0.1:${srv.port}/daemon/health`, { headers: { Authorization: `Bearer ${srv.bearerToken}` } });
    return response.json();
  };
  /** Make the auth object look like a live session, with a latched breaker. */
  function dirtyAuth() {
    auth.isLoggedIn = true;
    auth._credentials = { cookieHeader: 'brw=stale', csrfToken: 'STALE' };
    auth.csrfToken = 'STALE';
    auth._sessionDead = true;
    auth._recoveryStreak = 5;
  }

  beforeEach(async () => {
    clearInjectedCredentials();
    resetStoredCredentialsForTest();
    await boot();
  });
  afterEach(async () => {
    if (srv) await srv.stop().catch(() => {});
    srv = null;
    rmSync(dir, { recursive: true, force: true });
    clearInjectedCredentials();
    resetStoredCredentialsForTest();
  });

  function assertNoSecretInReplies() {
    for (const text of replies) for (const needle of SECRET_NEEDLES) assert.ok(!text.includes(needle), 'a reply carried a credential value');
  }

  describe('persist absent (older extensions)', () => {
    it('replies exactly { ok: true } and never calls the secure store', async () => {
      const r = await post(DL);
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true });
      assert.deepEqual(fake.calls, []);
      assert.equal(getInjectedCredentials().email, DL.email);
      assert.equal(getStoredCredentials(), null);
    });
  });

  describe('persist: true', () => {
    it('writes exactly the pushed fields, sets both slots, and replies { ok, persisted, store }', async () => {
      dirtyAuth();
      const r = await post({ ...DL, persist: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, persisted: true, store: 'dpapi' });
      const writes = fake.calls.filter((c) => c[0] === 'write');
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0][1], DL);
      assert.equal(writes[0][2].configDir, dir);
      assert.equal(getInjectedCredentials().password, DL.password);
      assert.deepEqual(getStoredCredentials(), DL);
      assert.equal(getStoredCredentialsStatus().state, 'loaded');
      // the existing reset still happens
      assert.equal(auth._credentials, null);
      assert.equal(auth.isSessionDead(), false);
      assertNoSecretInReplies();
    });

    it('writes only the fields that were present', async () => {
      await post({ ...BYO, persist: true });
      const write = fake.calls.find((c) => c[0] === 'write');
      assert.deepEqual(Object.keys(write[1]).sort(), ['authMode', 'cookie', 'csrf']);
      assert.deepEqual(write[1], BYO);
    });

    it('a failed write still sets the credentials in memory and says why, with status 200', async () => {
      fake.writeError = secureError('SECURE_STORE_UNAVAILABLE', 'secret-tool is not installed\nsecond line');
      dirtyAuth();
      const r = await post({ ...DL, persist: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, persisted: false, persistError: 'SECURE_STORE_UNAVAILABLE: secret-tool is not installed' });
      assert.equal(getInjectedCredentials().password, DL.password);
      assert.equal(auth._credentials, null);
      assert.equal(getStoredCredentials(), null);
      assertNoSecretInReplies();
    });

    it('an error without a code is reported as SECURE_STORE_FAILED', async () => {
      fake.writeError = new Error('disk full');
      const r = await post({ ...DL, persist: true });
      assert.deepEqual(r.body, { ok: true, persisted: false, persistError: 'SECURE_STORE_FAILED: disk full' });
    });

    it('credentials that were persisted resolve from the stored slot once the push is forgotten', async () => {
      await post({ ...DL, persist: true });
      clearInjectedCredentials();
      assert.equal(getStoredCredentials().email, DL.email);
    });
  });

  describe('persist: false', () => {
    it('sets the credentials in memory, deletes the store and empties the stored slot', async () => {
      setStoredCredentials({ authMode: 'direct-login', email: 'old@example.test', password: 'old-not-a-real-password' });
      const r = await post({ ...DL, persist: false });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, persisted: false, storeCleared: true });
      assert.equal(fake.calls.filter((c) => c[0] === 'write').length, 0);
      assert.equal(fake.calls.filter((c) => c[0] === 'delete').length, 1);
      assert.equal(getInjectedCredentials().email, DL.email);
      assert.equal(getStoredCredentials(), null);
      assert.equal(getStoredCredentialsStatus().state, 'empty');
      assertNoSecretInReplies();
    });

    it('reports storeCleared: false when nothing was stored', async () => {
      fake.deleteResult = false;
      const r = await post({ ...DL, persist: false });
      assert.deepEqual(r.body, { ok: true, persisted: false, storeCleared: false });
    });

    it('a failed delete is reported as persistError, status 200, and the push still took effect', async () => {
      fake.deleteError = secureError('SECURE_STORE_FAILED', 'could not remove credentials.secure: EBUSY');
      const r = await post({ ...DL, persist: false });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, persisted: false, persistError: 'SECURE_STORE_FAILED: could not remove credentials.secure: EBUSY' });
      assert.equal(getInjectedCredentials().email, DL.email);
    });
  });

  describe('clear: true', () => {
    it('forgets everything: both slots, the store, and the auth object', async () => {
      await post({ ...DL, persist: true });
      dirtyAuth();
      fake.calls.length = 0;
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, cleared: true, storeCleared: true });
      assert.equal(getInjectedCredentials(), null);
      assert.equal(getStoredCredentials(), null);
      assert.equal(getStoredCredentialsStatus().state, 'empty');
      assert.deepEqual(fake.calls.map((c) => c[0]), ['delete']);
      // the reset the push route already did
      assert.equal(auth.isLoggedIn, false);
      assert.equal(auth._credentials, null);
      assert.equal(auth.csrfToken, null);
      assert.equal(auth.isSessionDead(), false);
      assert.equal(auth._recoveryStreak, 0);
      assertNoSecretInReplies();
    });

    it('resets the auth session AGAIN after the saved credentials were removed (a call that built a session during the awaits is not left running)', async () => {
      dirtyAuth();
      // A tool call that arrives while the store delete is awaited logs in and leaves a live session behind.
      fake.delete = async (arg) => {
        fake.calls.push(['delete', arg]);
        await new Promise((r) => setTimeout(r, 20));
        dirtyAuth();
        auth._credentials = { cookieHeader: 'brw=built-meanwhile', csrfToken: 'LATE' };
        return true;
      };
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.equal(auth.isLoggedIn, false);
      assert.equal(auth._credentials, null);
      assert.equal(auth.csrfToken, null);
      assert.equal(auth.isSessionDead(), false);
    });

    it('needs no authMode and no credential fields', async () => {
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.equal(r.body.cleared, true);
    });

    it('reports storeCleared: false when nothing was stored', async () => {
      fake.deleteResult = false;
      const r = await post({ clear: true });
      assert.deepEqual(r.body, { ok: true, cleared: true, storeCleared: false });
    });

    it('a waiter on the push grace is released, not left hanging', async () => {
      armPushGrace(5000);
      const waiting = waitForPushGrace();
      const t0 = Date.now();
      await post({ clear: true });
      await waiting;
      assert.ok(Date.now() - t0 < 1000, 'the waiter was still waiting for the grace window');
      // and the window is closed for the next caller too
      const t1 = Date.now();
      await waitForPushGrace();
      assert.ok(Date.now() - t1 < 250);
    });

    it('a failed delete is reported as persistError (status 200), the memory is cleared anyway', async () => {
      setInjectedCredentials(DL);
      fake.deleteError = secureError('SECURE_STORE_FAILED', 'EBUSY');
      const r = await post({ clear: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true, cleared: true, storeCleared: false, persistError: 'SECURE_STORE_FAILED: EBUSY' });
      assert.equal(getInjectedCredentials(), null);
    });

    it('clear together with credential fields is a 400 and touches nothing', async () => {
      setInjectedCredentials(DL);
      for (const extra of [{ authMode: 'byo' }, { cookie: 'brw=1' }, { csrf: 'C' }, { email: 'u@example.test' }, { password: 'p' }, { totpSecret: 'T' }, { persist: true }]) {
        const r = await post({ clear: true, ...extra });
        assert.equal(r.status, 400, JSON.stringify(Object.keys(extra)));
        assert.equal(r.body.ok, false);
      }
      assert.deepEqual(fake.calls, []);
      assert.equal(getInjectedCredentials().email, DL.email);
    });

    it('clear must be a boolean', async () => {
      const r = await post({ clear: 'yes' });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, 'clear must be a boolean');
    });

    it('clear: false is an ordinary push (authMode still required)', async () => {
      const bad = await post({ clear: false });
      assert.equal(bad.status, 400);
      const ok = await post({ ...DL, clear: false });
      assert.deepEqual(ok.body, { ok: true });
    });
  });

  describe('validation', () => {
    it('a non-boolean persist is a 400, and nothing is stored or called', async () => {
      for (const persist of ['true', 1, null, {}, []]) {
        const r = await post({ ...DL, persist });
        assert.equal(r.status, 400, String(persist));
        assert.equal(r.body.error, 'persist must be a boolean');
      }
      assert.deepEqual(fake.calls, []);
      assert.equal(getInjectedCredentials(), null);
    });

    it('an invalid authMode is still a 400 with persist set', async () => {
      const r = await post({ authMode: 'browser', cookie: 'brw=x', persist: true });
      assert.equal(r.status, 400);
      assert.deepEqual(fake.calls, []);
    });
  });

  describe('userInitiated', () => {
    let noted;
    beforeEach(() => {
      noted = 0;
      auth.noteUserSuppliedCredentials = () => { noted += 1; };
    });

    it('true: the auth object is told exactly once, after the reset', async () => {
      let sawResetAtNote = null;
      auth.noteUserSuppliedCredentials = () => { noted += 1; sawResetAtNote = auth._credentials === null && auth.isSessionDead() === false; };
      dirtyAuth();
      const r = await post({ ...DL, userInitiated: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true });
      assert.equal(noted, 1);
      assert.equal(sawResetAtNote, true);
      assert.deepEqual(fake.calls, []);
    });

    it('absent or false: never called', async () => {
      await post(DL);
      await post({ ...DL, userInitiated: false });
      await post({ ...DL, persist: true });
      await post({ clear: true });
      assert.equal(noted, 0);
    });

    it('combines with persist: true and persist: false', async () => {
      const a = await post({ ...DL, persist: true, userInitiated: true });
      assert.deepEqual(a.body, { ok: true, persisted: true, store: 'dpapi' });
      assert.equal(noted, 1);
      const b = await post({ ...DL, persist: false, userInitiated: true });
      assert.deepEqual(b.body, { ok: true, persisted: false, storeCleared: true });
      assert.equal(noted, 2);
    });

    it('is still called when the store write fails (the push itself worked)', async () => {
      fake.writeError = secureError('SECURE_STORE_FAILED', 'nope');
      const r = await post({ ...DL, persist: true, userInitiated: true });
      assert.equal(r.status, 200);
      assert.equal(r.body.persisted, false);
      assert.equal(noted, 1);
    });

    it('an auth object without the method: nothing happens, the push succeeds', async () => {
      delete auth.noteUserSuppliedCredentials;
      const r = await post({ ...DL, userInitiated: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true });
      assert.equal(getInjectedCredentials().email, DL.email);
    });

    it('a method that throws does not fail the push', async () => {
      auth.noteUserSuppliedCredentials = () => { throw new Error('guard store unreadable'); };
      const r = await post({ ...DL, userInitiated: true });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { ok: true });
    });

    it('a non-boolean value is a 400 and nothing is stored or called', async () => {
      for (const userInitiated of ['true', 1, null, {}, []]) {
        const r = await post({ ...DL, userInitiated });
        assert.equal(r.status, 400, String(userInitiated));
        assert.equal(r.body.error, 'userInitiated must be a boolean');
      }
      assert.equal(noted, 0);
      assert.equal(getInjectedCredentials(), null);
    });

    it('with clear: true it is a 400 (clearing is not a reason to allow more attempts)', async () => {
      setInjectedCredentials(DL);
      for (const userInitiated of [true, false]) {
        const r = await post({ clear: true, userInitiated });
        assert.equal(r.status, 400);
        assert.equal(r.body.ok, false);
      }
      assert.equal(noted, 0);
      assert.deepEqual(fake.calls, []);
      assert.equal(getInjectedCredentials().email, DL.email);
    });
  });

  describe('a push must carry what its mode needs (nothing is changed otherwise)', () => {
    const DL_MSG = 'direct-login credentials need email and password';
    const BYO_MSG = 'byo credentials need cookie';
    const PRIOR = { authMode: 'direct-login', email: 'prior@example.test', password: 'prior-not-a-real-password' };
    let noted;

    beforeEach(() => {
      noted = 0;
      auth.noteUserSuppliedCredentials = () => { noted += 1; };
      setInjectedCredentials(PRIOR);
      setStoredCredentials(PRIOR);
      dirtyAuth();
      fake.calls.length = 0;
    });

    const cases = [
      ['direct-login with no fields', { authMode: 'direct-login' }, DL_MSG],
      ['direct-login with email only', { authMode: 'direct-login', email: 'user@example.test' }, DL_MSG],
      ['direct-login with password only', { authMode: 'direct-login', password: 'not-a-real-password' }, DL_MSG],
      ['direct-login with a blank email', { authMode: 'direct-login', email: '   ', password: 'not-a-real-password' }, DL_MSG],
      ['direct-login with a blank password', { authMode: 'direct-login', email: 'user@example.test', password: '' }, DL_MSG],
      ['direct-login with only a cookie', { authMode: 'direct-login', cookie: 'brw=1' }, DL_MSG],
      ['direct-login with only a totp secret', { authMode: 'direct-login', totpSecret: 'FAKETOTPSECRET234' }, DL_MSG],
      ['byo with no fields', { authMode: 'byo' }, BYO_MSG],
      ['byo with a blank cookie', { authMode: 'byo', cookie: ' \t ' }, BYO_MSG],
      ['byo with an empty cookie', { authMode: 'byo', cookie: '' }, BYO_MSG],
      ['byo with only a csrf token', { authMode: 'byo', csrf: 'FAKE-CSRF-TOKEN' }, BYO_MSG],
      ['byo with email and password but no cookie', { authMode: 'byo', email: 'user@example.test', password: 'not-a-real-password' }, BYO_MSG],
    ];

    for (const [name, body, message] of cases) {
      for (const extra of [{}, { userInitiated: true }, { persist: true }, { persist: false }, { persist: true, userInitiated: true }]) {
        it(`${name} (${Object.keys(extra).join('+') || 'plain'}) -> 400, and NOTHING changes`, async () => {
          const r = await post({ ...body, ...extra });
          assert.equal(r.status, 400);
          assert.deepEqual(r.body, { ok: false, error: message });
          assert.deepEqual(fake.calls, [], 'the secure store was called');
          assert.deepEqual(getInjectedCredentials(), PRIOR, 'the injected slot was replaced');
          assert.deepEqual(getStoredCredentials(), PRIOR, 'the stored slot was changed');
          assert.equal(auth._credentials?.csrfToken, 'STALE', 'the auth object was reset');
          assert.equal(auth.isLoggedIn, true);
          assert.equal(auth.isSessionDead(), true);
          assert.equal(noted, 0, 'noteUserSuppliedCredentials was called');
        });
      }
    }

    it('a complete direct-login or byo push is still accepted', async () => {
      assert.equal((await post(DL)).status, 200);
      assert.equal((await post(BYO)).status, 200);
      assert.equal((await post({ authMode: 'direct-login', email: 'user@example.test', password: 'not-a-real-password' })).status, 200);
      assert.equal((await post({ authMode: 'byo', cookie: 'brw=1' })).status, 200);
    });

    it('a type error is still reported as before, also without side effects', async () => {
      const r = await post({ authMode: 'byo', cookie: 12345 });
      assert.equal(r.status, 400);
      assert.equal(r.body.error, 'cookie must be a string');
      assert.deepEqual(getInjectedCredentials(), PRIOR);
    });
  });

  describe('GET /daemon/health', () => {
    it('reports credentialStore and credentialsInjected without ever calling the secure store', async () => {
      const before = await health();
      assert.deepEqual(before.credentialStore, { state: 'not-read', backend: null, reason: null });
      assert.equal(before.credentialsInjected, false);
      await health();
      await health();
      assert.deepEqual(fake.calls, []);
    });

    it('credentialsInjected is true only for usable credentials (email+password, or a cookie), not for any object', async () => {
      const injected = async () => (await health()).credentialsInjected;
      setInjectedCredentials({ authMode: 'direct-login' });
      assert.equal(await injected(), false);
      setInjectedCredentials({ authMode: 'direct-login', email: 'user@example.test' });
      assert.equal(await injected(), false);
      setInjectedCredentials({ authMode: 'direct-login', password: 'not-a-real-password' });
      assert.equal(await injected(), false);
      setInjectedCredentials({ authMode: 'direct-login', email: '  ', password: 'not-a-real-password' });
      assert.equal(await injected(), false);
      setInjectedCredentials({ authMode: 'byo', csrf: 'FAKE-CSRF-TOKEN' });
      assert.equal(await injected(), false);
      setInjectedCredentials({ authMode: 'byo', cookie: '   ' });
      assert.equal(await injected(), false);
      setInjectedCredentials({ authMode: 'direct-login', email: 'user@example.test', password: 'not-a-real-password' });
      assert.equal(await injected(), true);
      setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
      assert.equal(await injected(), true);
      clearInjectedCredentials();
      assert.equal(await injected(), false);
    });

    it('follows the slots: injected after a push, loaded after a persisted push, empty after a clear', async () => {
      await post(DL);
      let h = await health();
      assert.equal(h.credentialsInjected, true);
      assert.equal(h.credentialStore.state, 'not-read');
      await post({ ...DL, persist: true });
      h = await health();
      assert.deepEqual(h.credentialStore, { state: 'loaded', backend: 'dpapi', reason: null });
      await post({ clear: true });
      h = await health();
      assert.equal(h.credentialsInjected, false);
      assert.equal(h.credentialStore.state, 'empty');
      assert.equal(JSON.stringify(h).includes(DL.password), false);
      assert.equal(fake.calls.filter((c) => c[0] === 'read' || c[0] === 'describe').length, 0);
    });
  });
});

describe('POST /daemon/auth-credentials — rate limit', () => {
  const DL = { authMode: 'direct-login', email: 'user@example.test', password: 'not-a-real-password' };
  const PRIOR = { authMode: 'direct-login', email: 'prior@example.test', password: 'prior-not-a-real-password' };
  let dir, srv, auth, calls, noted, clockMs;

  beforeEach(async () => {
    clearInjectedCredentials();
    resetStoredCredentialsForTest();
    dir = join(tmpdir(), 'test-airtable-ratelimit-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2));
    mkdirSync(dir, { recursive: true });
    const { AirtableAuth } = await import('../src/auth.js');
    auth = new AirtableAuth({
      profileDir: join(dir, 'profile'),
      idleParkMs: 0,
      killBrowserTree: async () => ({ killed: false, pids: [] }),
    });
    noted = 0;
    auth.noteUserSuppliedCredentials = () => { noted += 1; };
    calls = [];
    const fake = {
      read: async () => { calls.push('read'); return null; },
      write: async () => { calls.push('write'); return { backend: 'dpapi' }; },
      delete: async () => { calls.push('delete'); return true; },
      describe: async () => { calls.push('describe'); return { backend: 'dpapi', available: true, reason: null }; },
    };
    clockMs = 10_000_000;
    srv = await startDaemonServer({
      port: 0, configDir: dir, auth, secureStore: fake,
      credentialRateLimit: { max: 3, windowMs: 60_000, now: () => clockMs },
    });
  });
  afterEach(async () => {
    if (srv) await srv.stop().catch(() => {});
    srv = null;
    rmSync(dir, { recursive: true, force: true });
    clearInjectedCredentials();
    resetStoredCredentialsForTest();
  });

  const url = () => `http://127.0.0.1:${srv.port}/daemon/auth-credentials`;
  const post = (body, token) => fetch(url(), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token ?? srv.bearerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  it('the 4th request in a window gets 429 with Retry-After, and changes nothing', async () => {
    for (let i = 0; i < 3; i += 1) assert.equal((await post(DL)).status, 200);
    clockMs += 20_000;
    // dirty the world so a reset or a replaced slot would be visible
    setInjectedCredentials(PRIOR);
    auth.isLoggedIn = true;
    auth._credentials = { cookieHeader: 'brw=stale', csrfToken: 'STALE' };
    auth._sessionDead = true;
    calls.length = 0;
    noted = 0;

    const response = await post({ ...DL, persist: true, userInitiated: true });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '40');
    assert.deepEqual(await response.json(), { error: 'rate_limited', message: 'Too many credential updates; retry later.' });
    assert.deepEqual(calls, []);
    assert.deepEqual(getInjectedCredentials(), PRIOR);
    assert.equal(auth._credentials?.csrfToken, 'STALE');
    assert.equal(auth.isSessionDead(), true);
    assert.equal(noted, 0);
  });

  it('is decided before the body is validated: an invalid body over the limit is a 429, not a 400', async () => {
    for (let i = 0; i < 3; i += 1) await post(DL);
    assert.equal((await post({ authMode: 'nonsense' })).status, 429);
    assert.equal((await post({ clear: true })).status, 429);
  });

  it('every request that passed the bearer check counts, whatever its outcome', async () => {
    assert.equal((await post({ authMode: 'nonsense' })).status, 400);
    assert.equal((await post({ authMode: 'byo' })).status, 400);
    assert.equal((await post({ clear: true })).status, 200);
    assert.equal((await post(DL)).status, 429);
  });

  it('after the window the route accepts requests again (a fresh window starts)', async () => {
    for (let i = 0; i < 3; i += 1) await post(DL);
    assert.equal((await post(DL)).status, 429);
    clockMs += 59_999;
    assert.equal((await post(DL)).status, 429);
    clockMs += 1;
    assert.equal((await post(DL)).status, 200);
    assert.equal((await post(DL)).status, 200);
    assert.equal((await post(DL)).status, 200);
    assert.equal((await post(DL)).status, 429);
  });

  it('a request rejected by the bearer check is not counted', async () => {
    for (let i = 0; i < 10; i += 1) assert.equal((await post(DL, 'wrong-token')).status, 401);
    for (let i = 0; i < 3; i += 1) assert.equal((await post(DL)).status, 200);
    assert.equal((await post(DL)).status, 429);
  });

  it('other routes are unaffected, and do not count against this one', async () => {
    for (let i = 0; i < 3; i += 1) await post(DL);
    assert.equal((await post(DL)).status, 429);
    const health = await fetch(`http://127.0.0.1:${srv.port}/daemon/health`, { headers: { Authorization: `Bearer ${srv.bearerToken}` } });
    assert.equal(health.status, 200);
    const release = await fetch(`http://127.0.0.1:${srv.port}/daemon/release-browser`, { method: 'POST', headers: { Authorization: `Bearer ${srv.bearerToken}` } });
    assert.equal(release.status, 200);
  });

  it('the default is 30 requests per 60 seconds', async () => {
    const dir2 = join(tmpdir(), 'test-airtable-ratelimit-default-' + process.pid + '-' + Date.now());
    mkdirSync(dir2, { recursive: true });
    let t = 1_000;
    const s = await startDaemonServer({ port: 0, configDir: dir2, auth, secureStore: { delete: async () => false }, credentialRateLimit: { now: () => t } });
    try {
      const go = () => fetch(`http://127.0.0.1:${s.port}/daemon/auth-credentials`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${s.bearerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      });
      for (let i = 0; i < 30; i += 1) assert.equal((await go()).status, 200, `request ${i + 1}`);
      const over = await go();
      assert.equal(over.status, 429);
      assert.equal(over.headers.get('retry-after'), '60');
      t += 60_000;
      assert.equal((await go()).status, 200);
    } finally {
      await s.stop().catch(() => {});
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe('module-level rotateToken against a live server', () => {
  let s3;
  let tmp3;

  before(async () => {
    tmp3 = join(tmpdir(), 'test-airtable-token-adopt-' + process.pid);
    mkdirSync(tmp3, { recursive: true });
    s3 = await startDaemonServer({ port: 0, configDir: tmp3 });
  });

  after(async () => {
    if (s3) await s3.stop().catch(() => {});
    rmSync(tmp3, { recursive: true, force: true });
  });

  it('adopts a rotation performed through the module function, not the route', async () => {
    const before = s3.bearerToken;
    const rotated = rotateToken({ tokenPath: s3.tokenPath });
    assert.notStrictEqual(rotated.bearerToken, before, 'rotation should mint a new bearer');

    // Before the fix the server kept authenticating against `before`, so the caller
    // that just rotated could never talk to the daemon again — and getDaemonStatus,
    // whose heal path only retries with the on-disk token it already matched, was
    // stuck reporting {running:true, healthy:false} for the life of the process.
    assert.strictEqual(s3.bearerToken, rotated.bearerToken);
    const response = await fetch(`http://127.0.0.1:${s3.port}/daemon/health`, {
      headers: { Authorization: `Bearer ${rotated.bearerToken}` },
    });
    assert.strictEqual(response.status, 200);
  });

  it('stops honouring the pre-rotation bearer', async () => {
    const stale = s3.bearerToken;
    const rotated = rotateToken({ tokenPath: s3.tokenPath });
    assert.notStrictEqual(rotated.bearerToken, stale);
    const response = await fetch(`http://127.0.0.1:${s3.port}/daemon/health`, {
      headers: { Authorization: `Bearer ${stale}` },
    });
    assert.strictEqual(response.status, 401);
  });

  it('ignores a rotation of some other config dir\'s token file', async () => {
    const mine = s3.bearerToken;
    rotateToken({ tokenPath: join(tmp3, 'someone-elses.token') });
    assert.strictEqual(s3.bearerToken, mine);
  });

  it('unsubscribes on stop — a stopped server never adopts', async () => {
    const tmp4 = join(tmpdir(), 'test-airtable-token-unsub-' + process.pid);
    mkdirSync(tmp4, { recursive: true });
    const s4 = await startDaemonServer({ port: 0, configDir: tmp4 });
    const atStop = s4.bearerToken;
    await s4.stop();
    rotateToken({ tokenPath: s4.tokenPath });
    assert.strictEqual(s4.bearerToken, atStop);
    rmSync(tmp4, { recursive: true, force: true });
  });
});

describe('GET /daemon/events', () => {
  it('returns 401 when bearer token is wrong', async () => {
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${server.port}/daemon/events`, {
      headers: { 'Authorization': 'Bearer wrong-token' },
      signal: controller.signal,
    }).catch((err) => {
      if (err.name === 'AbortError') return null;
      throw err;
    });
    if (response) {
      assert.strictEqual(response.status, 401);
    }
  });
});

// In JSON-response mode the SDK never settles a pending response once its
// server is closed, so stop() used to leave an in-flight /mcp call hanging until
// the CLIENT's own header timeout (~300 s), and httpServer.close() waited on that
// socket as well. stop() now gives in-flight requests a short grace and drops
// the remaining sockets.
describe('stop() with a tool call in flight', () => {
  it('drops the in-flight connection after the grace period instead of hanging', async () => {
    const dir = join(tmpdir(), 'test-airtable-daemon-inflight-' + process.pid + '-' + Date.now());
    mkdirSync(dir, { recursive: true });
    let started;
    const toolStarted = new Promise((r) => { started = r; });
    let slowTimer;
    const s = await startDaemonServer({
      port: 0,
      configDir: dir,
      getTools: async () => [],
      stopGraceMs: 100,
      callTool: () => new Promise((resolve) => {
        started();
        slowTimer = setTimeout(() => resolve({ content: [{ type: 'text', text: 'late' }] }), 10_000);
      }),
    });
    try {
      const inflight = fetch(`http://127.0.0.1:${s.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s.bearerToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
      }).then((res) => `answered ${res.status}`, (err) => `rejected: ${err.cause?.code ?? err.message}`);

      await toolStarted;
      const t0 = Date.now();
      await s.stop();
      const outcome = await inflight;
      const ms = Date.now() - t0;
      assert.match(outcome, /^rejected/, `the client must see its connection dropped, got: ${outcome}`);
      assert.ok(ms < 3_000, `stop() and the client's failure took ${ms} ms; the call had 10 s to run and the client's own timeout is ~300 s`);
    } finally {
      clearTimeout(slowTimer);
      await s.stop().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The grace period keeps the listener open while stop() runs, with auth/client
// already torn down. A NEW call arriving then would make getClient build a fresh
// AirtableAuth, which in browser mode can launch Chromium inside the exiting
// process on the shared profile the replacement daemon needs (Chrome exit 21).
describe('stop() refuses new calls while it winds down', () => {
  it('answers a second tools/call with 503 daemon_shutting_down and never runs the tool', async () => {
    const dir = join(tmpdir(), 'test-airtable-daemon-refuse-' + process.pid + '-' + Date.now());
    mkdirSync(dir, { recursive: true });
    let toolCalls = 0;
    let started;
    const toolStarted = new Promise((r) => { started = r; });
    let slowTimer;
    const s = await startDaemonServer({
      port: 0,
      configDir: dir,
      getTools: async () => [],
      stopGraceMs: 1500,
      callTool: () => new Promise((resolve) => {
        toolCalls += 1;
        started();
        slowTimer = setTimeout(() => resolve({ content: [{ type: 'text', text: 'late' }] }), 10_000);
      }),
    });
    const post = (id) => fetch(`http://127.0.0.1:${s.port}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s.bearerToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
    });
    let stopping;
    try {
      const first = post(1).then(() => 'answered', () => 'dropped');
      await toolStarted;
      stopping = s.stop();
      await new Promise((r) => setTimeout(r, 100)); // stop() has begun: closed is set, grace is running

      const t0 = Date.now();
      const second = await post(2);
      const ms = Date.now() - t0;
      assert.equal(second.status, 503);
      assert.deepEqual(await second.json(), {
        error: 'daemon_shutting_down',
        message: 'The daemon is shutting down; retry against the new daemon.',
      });
      assert.ok(ms < 500, `the refusal took ${ms} ms; it must not wait for the grace`);
      assert.equal(toolCalls, 1, 'the tool must not run a second time in the dying daemon');

      await stopping;
      assert.equal(await first, 'dropped', 'the call that was already running keeps the old behaviour');
    } finally {
      clearTimeout(slowTimer);
      await (stopping ?? s.stop()).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A daemon that is winding down refuses new /mcp calls (503), so it must not look
// healthy to a client deciding where to send them. /daemon/health stays HTTP 200
// with its full payload (identity proofs for force-kill read uuid from it) and
// says so with `closing`.
describe('/daemon/health reports closing', () => {
  it('is false before stop() and true, still 200 with the same uuid, during the grace', async () => {
    const dir = join(tmpdir(), 'test-airtable-daemon-closing-' + process.pid + '-' + Date.now());
    mkdirSync(dir, { recursive: true });
    let started;
    const toolStarted = new Promise((r) => { started = r; });
    let slowTimer;
    const s = await startDaemonServer({
      port: 0,
      configDir: dir,
      uuid: 'closing-test-uuid',
      getTools: async () => [],
      stopGraceMs: 1500,
      callTool: () => new Promise((resolve) => {
        started();
        slowTimer = setTimeout(() => resolve({ content: [{ type: 'text', text: 'late' }] }), 10_000);
      }),
    });
    const health = () => fetch(`http://127.0.0.1:${s.port}/daemon/health`, {
      headers: { Authorization: `Bearer ${s.bearerToken}` },
    });
    let stopping;
    try {
      const before = await health();
      assert.equal(before.status, 200);
      const beforeBody = await before.json();
      assert.equal(beforeBody.ok, true);
      assert.equal(beforeBody.closing, false);

      const inflight = fetch(`http://127.0.0.1:${s.port}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s.bearerToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'slow', arguments: {} } }),
      }).then(() => 'answered', () => 'dropped');
      await toolStarted;
      stopping = s.stop();
      await new Promise((r) => setTimeout(r, 100));

      const during = await health();
      assert.equal(during.status, 200, 'the identity proof for a force-kill needs a 200 here');
      const duringBody = await during.json();
      assert.equal(duringBody.closing, true);
      assert.equal(duringBody.uuid, 'closing-test-uuid');
      assert.equal(duringBody.ok, true);

      await stopping;
      await inflight;
    } finally {
      clearTimeout(slowTimer);
      await (stopping ?? s.stop()).catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
