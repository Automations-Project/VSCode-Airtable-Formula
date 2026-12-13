import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AirtableAuth } from '../src/auth.js';
import { resetSessionCacheForTest, saveCachedSession, readSessionCacheInfo, SESSION_CACHE_FILE } from '../src/session-cache.js';
import { isolateCredentials } from './isolate-credentials.js';
import { createFakeSessionStore } from './fake-session-store.js';

/**
 * The opt-in session cache in AirtableAuth (direct-login only). Every login is a fake `directLogin`, every
 * Airtable answer comes from a fake transport, the secret store is an in-memory fake and the home is a
 * temp directory: nothing here reaches airtable.com or any real store.
 */

isolateCredentials();

const EMAIL = 'Cache.User@Example.TEST';
const EMAIL_NORM = 'cache.user@example.test';
const PROBE = '/v0.3/getUserProperties';

let store;
let lines; // stderr lines of the session-cache module
let errLines; // console.error of auth.js
let origConsoleError;
let savedMode;
let guardFile;

beforeEach(() => {
  savedMode = process.env.AIRTABLE_AUTH_MODE;
  process.env.AIRTABLE_AUTH_MODE = 'direct-login';
  process.env.AIRTABLE_EMAIL = EMAIL;
  process.env.AIRTABLE_PASSWORD = 'fake-password-not-real';
  store = createFakeSessionStore();
  lines = [];
  resetSessionCacheForTest({ ...store.deps, stderr: (l) => lines.push(l) });
  errLines = [];
  origConsoleError = console.error;
  console.error = (...a) => { errLines.push(a.join(' ')); };
  guardFile = () => path.join(process.env.AIRTABLE_USER_MCP_HOME, 'login-guard.json');
});
afterEach(() => {
  console.error = origConsoleError;
  if (savedMode === undefined) delete process.env.AIRTABLE_AUTH_MODE; else process.env.AIRTABLE_AUTH_MODE = savedMode;
});

const home = () => process.env.AIRTABLE_USER_MCP_HOME;
const pointer = () => path.join(home(), SESSION_CACHE_FILE);
const setMode = (v) => { process.env.AIRTABLE_SESSION_CACHE = v; };

/** A fake login that counts, and mints a distinct session each time. */
function makeLogin() {
  const f = { calls: [], n: 0 };
  f.fn = async (args) => {
    f.calls.push(args);
    f.n++;
    return { cookieHeader: `brwConn=login-cookie-${f.n}`, csrfToken: `csrf-${f.n}`, userId: `usrLOGIN${f.n}` };
  };
  return f;
}

/** A fake Airtable API: `probe` answers getUserProperties (a function of the request), `api` everything else. */
function makeTransport() {
  const t = {
    requests: [],
    probe: () => ({ status: 200, body: '{}' }),
    api: () => ({ status: 200, body: '{}' }),
    async request(req) {
      t.requests.push(req);
      const isProbe = req.url.endsWith(PROBE);
      const r = isProbe ? t.probe(req, t.requests.filter((x) => x.url.endsWith(PROBE)).length) : t.api(req);
      if (r instanceof Error) throw r;
      return r;
    },
    probes() { return t.requests.filter((x) => x.url.endsWith(PROBE)); },
  };
  return t;
}

function makeAuth(login = makeLogin(), transport = makeTransport()) {
  const auth = new AirtableAuth({ directLogin: login.fn });
  auth._httpTransport = transport;
  const sleeps = [];
  auth._rlSleep = async (ms) => { sleeps.push(ms); };
  auth._sleeps = sleeps;
  return { auth, login, transport };
}

const cookieOf = (auth) => auth._credentials?.cookieHeader;

describe('switch off: nothing changes', () => {
  it('a login saves nothing, starts no store call, and a second instance logs in again', async () => {
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    assert.equal(a.login.n, 1);
    assert.deepEqual(store.calls, []);
    assert.ok(!fs.existsSync(pointer()));
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'off', state: 'off', reason: null });

    const b = makeAuth();
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 1, 'the second instance had to log in');
    assert.deepEqual(store.calls, []);
    assert.equal(b.transport.probes().length, 0);
  });

  it('an off value ("off", "0", "false") behaves the same, and an unknown value is off with one stderr line', async () => {
    for (const v of ['off', '0', 'false', 'maybe']) {
      setMode(v);
      const a = makeAuth();
      await a.auth.ensureLoggedIn();
      assert.equal(a.login.n, 1);
    }
    assert.deepEqual(store.calls, []);
    assert.ok(!fs.existsSync(pointer()));
    assert.equal(lines.filter((l) => l.includes('unknown value')).length, 1);
  });

  it('the recovery paths are untouched: a 401 re-logs in with no probe and no store call', async () => {
    const a = makeAuth();
    let n = 0;
    a.transport.api = () => (++n === 1 ? { status: 401, body: '' } : { status: 200, body: '{}' });
    await a.auth.ensureLoggedIn();
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 2);
    assert.equal(a.transport.probes().length, 0);
    assert.deepEqual(store.calls, []);
  });

  it('browser and byo modes ignore the switch: state off', () => {
    setMode('file');
    for (const mode of ['browser', 'byo']) {
      process.env.AIRTABLE_AUTH_MODE = mode;
      const auth = new AirtableAuth();
      assert.deepEqual(auth.getSessionCacheState(), { mode: 'off', state: 'off', reason: null });
    }
  });
});

describe('switch on: save, then restore without a login', () => {
  it('secret-store with a working store: first instance logs in once and saves; the second restores', async () => {
    setMode('secret-store');
    const a = makeAuth();
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'secret-store', state: 'none', reason: null });
    await a.auth.ensureLoggedIn();
    assert.equal(a.login.n, 1);
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'secret-store', state: 'saved', reason: null });
    assert.equal(a.transport.probes().length, 0, 'a login is not probed');
    assert.deepEqual(readSessionCacheInfo({ configDir: home() }).backend, 'secret-store');
    assert.equal(store.items.get(home()).email, EMAIL_NORM, 'bound to the normalized e-mail');

    const b = makeAuth();
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 0, 'directLogin was NOT called');
    assert.equal(cookieOf(b.auth), 'brwConn=login-cookie-1');
    assert.equal(b.auth.csrfToken, 'csrf-1');
    assert.equal(b.auth.userId, 'usrLOGIN1');
    assert.equal(b.auth.isLoggedIn, true);
    assert.deepEqual(b.auth.getSessionCacheState(), { mode: 'secret-store', state: 'restored', reason: null });
    assert.equal(b.transport.probes().length, 1);
    assert.equal(b.transport.probes()[0].headers.Cookie, 'brwConn=login-cookie-1');
    assert.ok(errLines.some((l) => l.includes('reusing the saved session')));
  });

  it('file with a store that is unavailable: the private file; the second instance restores', async () => {
    setMode('file');
    store.fail.write = 'SECURE_STORE_UNAVAILABLE';
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'file', state: 'saved', reason: null });
    assert.equal(readSessionCacheInfo({ configDir: home() }).backend, 'file');

    const b = makeAuth();
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 0);
    assert.equal(cookieOf(b.auth), 'brwConn=login-cookie-1');
    assert.equal(b.auth.getSessionCacheState().state, 'restored');
  });

  it('the restored session carries the next API call (cookie and csrf)', async () => {
    setMode('secret-store');
    await makeAuth().auth.ensureLoggedIn();
    const b = makeAuth();
    await b.auth.get('/v0.3/things', 'app1');
    const call = b.transport.requests.find((r) => r.url.includes('/v0.3/things'));
    assert.equal(call.headers.Cookie, 'brwConn=login-cookie-1');
  });

  it('the headline: a login would be refused (a challenged wait), a saved session still restores, the guard file is untouched', async () => {
    setMode('secret-store');
    await makeAuth().auth.ensureLoggedIn(); // saves

    const guard = { v: 1, rejected: [], notBefore: Date.now() + 60 * 60_000, notBeforeKind: 'challenged' };
    fs.writeFileSync(guardFile(), JSON.stringify(guard));
    const before = fs.readFileSync(guardFile());

    // Sanity: with no saved session a login in this state is refused, so the test proves something.
    const pristine = makeAuth();
    store.items.clear();
    fs.rmSync(pointer());
    await assert.rejects(pristine.auth.ensureLoggedIn(), (e) => e.code === 'LOGIN_BACKOFF' || /LOGIN_BACKOFF/.test(e.message));
    assert.equal(pristine.login.n, 0);

    // Save again (the guard file stays as written), then restore under the same wait.
    await saveCachedSession({
      configDir: home(), mode: 'secret-store',
      session: { email: EMAIL_NORM, cookieHeader: 'brwConn=saved-before', csrfToken: 'csrf-s', userId: 'usrS' },
    });
    const b = makeAuth();
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 0);
    assert.equal(cookieOf(b.auth), 'brwConn=saved-before');
    assert.equal(b.auth.getSessionCacheState().state, 'restored');
    const res = await b.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.ok(fs.readFileSync(guardFile()).equals(before), 'login-guard.json is byte-identical');
  });

  it('restoring never calls the login guard', async () => {
    setMode('secret-store');
    await makeAuth().auth.ensureLoggedIn();
    const b = makeAuth();
    const seen = [];
    for (const m of ['check', 'recordSuccess', 'recordFailure']) {
      const orig = b.auth._loginGuard[m].bind(b.auth._loginGuard);
      b.auth._loginGuard[m] = (...a) => { seen.push(m); return orig(...a); };
    }
    await b.auth.ensureLoggedIn();
    assert.deepEqual(seen, []);
  });
});

describe('the probe verdicts', () => {
  async function saved() {
    setMode('secret-store');
    await makeAuth().auth.ensureLoggedIn();
    store.calls.length = 0;
  }

  it('401: the saved copy is deleted and a login runs (the new session is saved)', async () => {
    await saved();
    const b = makeAuth();
    b.transport.probe = () => ({ status: 401, body: '{}' });
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 1);
    assert.equal(cookieOf(b.auth), 'brwConn=login-cookie-1'); // b's own login
    assert.equal(b.auth.getSessionCacheState().state, 'saved');
    assert.equal(store.items.get(home()).cookieHeader, 'brwConn=login-cookie-1');
    assert.ok(errLines.some((l) => l.includes('no longer accepted')));
  });

  it('403 then 200: restored, one sleep through _rlSleep, two probe requests', async () => {
    await saved();
    const b = makeAuth();
    b.transport.probe = (req, n) => (n === 1 ? { status: 403, body: '' } : { status: 200, body: '{}' });
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 0);
    assert.equal(b.transport.probes().length, 2);
    assert.equal(b.auth._sleeps.length, 1);
    assert.ok(b.auth._sleeps[0] >= 1000 && b.auth._sleeps[0] < 2500, `sleep ${b.auth._sleeps[0]}`);
    assert.equal(b.auth.getSessionCacheState().state, 'restored');
  });

  for (const second of [401, 403]) {
    it(`403 then ${second}: refused, deleted, a login runs`, async () => {
      await saved();
      const b = makeAuth();
      b.transport.probe = (req, n) => ({ status: n === 1 ? 403 : second, body: '' });
      await b.auth.ensureLoggedIn();
      assert.equal(b.login.n, 1);
      assert.equal(b.transport.probes().length, 2);
      assert.equal(b.auth._sleeps.length, 1);
      assert.equal(store.items.get(home()).cookieHeader, 'brwConn=login-cookie-1');
    });
  }

  it('403 then something else: unknown', async () => {
    await saved();
    const b = makeAuth();
    b.transport.probe = (req, n) => (n === 1 ? { status: 403, body: '' } : { status: 500, body: '' });
    await assert.rejects(b.auth.ensureLoggedIn(), /^Error: SESSION_INVALID: the saved session could not be checked/);
    assert.equal(b.login.n, 0);
  });

  const unknowns = [
    ['status 0', () => ({ status: 0, body: '', error: 'fetch failed: UNABLE_TO_VERIFY_LEAF_SIGNATURE' }), /not an expired login|could not be reached|network/i],
    ['status 500', () => ({ status: 500, body: 'oops' }), /500/],
    ['status 429', () => ({ status: 429, body: '' }), /429/],
    ['a throwing transport', () => new Error('socket hang up'), /./],
  ];
  for (const [label, probe, detail] of unknowns) {
    it(`${label}: SESSION_INVALID is thrown, no login, the saved copy stays, _credentials unchanged`, async () => {
      await saved();
      const b = makeAuth();
      b.transport.probe = probe;
      b.auth._credentials = null;
      const err = await b.auth.ensureLoggedIn().then(() => null, (e) => e);
      assert.ok(err, 'rejected');
      assert.match(err.message, /^SESSION_INVALID: the saved session could not be checked/);
      assert.match(err.message, detail);
      assert.match(err.message, /kept/);
      assert.match(err.message, /no login was attempted/);
      assert.equal(b.login.n, 0);
      assert.equal(b.auth._credentials, null);
      assert.ok(fs.existsSync(pointer()));
      assert.ok(store.items.has(home()));
      assert.ok(store.calls.every((c) => c[0] !== 'delete'));
    });
  }

  it('an unchecked session during recovery leaves the working credentials in place', async () => {
    await saved();
    const b = makeAuth();
    await b.auth.ensureLoggedIn(); // restores
    const before = b.auth._credentials;
    b.transport.api = () => ({ status: 0, body: '', error: 'ECONNRESET' });
    b.transport.probe = () => ({ status: 503, body: '' });
    await assert.rejects(b.auth.get('/v0.3/x', 'app1'), /SESSION_INVALID: the saved session could not be checked/);
    assert.equal(b.auth._credentials, before);
    assert.equal(b.login.n, 0);
  });
});

describe('the e-mail binding', () => {
  it('saved under one e-mail, credentials now another: not used, deleted, login runs, new session saved under the new e-mail', async () => {
    setMode('secret-store');
    await makeAuth().auth.ensureLoggedIn();
    process.env.AIRTABLE_EMAIL = 'someone.else@example.test';
    const b = makeAuth();
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 1);
    assert.equal(b.transport.probes().length, 0, 'the other account\'s session is never sent anywhere');
    assert.equal(store.items.get(home()).email, 'someone.else@example.test');
    assert.equal(b.auth.getSessionCacheState().state, 'saved');
  });

  it('an injected login with no credentials saves nothing and reports not-saved', async () => {
    setMode('secret-store');
    delete process.env.AIRTABLE_EMAIL;
    delete process.env.AIRTABLE_PASSWORD;
    const a = makeAuth();
    a.auth._directLogin = async () => ({ cookieHeader: 'c=1', csrfToken: 't', userId: 'u' }); // brings its own credentials
    // resolveCredentialsWithGrace waits for the push grace window only when one is armed (none here)
    await a.auth.ensureLoggedIn();
    assert.deepEqual(store.calls, []);
    assert.equal(a.auth.getSessionCacheState().state, 'not-saved');
  });
});

describe('recovery with the cache on', () => {
  async function loggedIn() {
    setMode('secret-store');
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    return a;
  }

  it('Airtable answers 401 on an API call: the saved copy of that session is deleted WITHOUT a probe, one login, the new session saved', async () => {
    const a = await loggedIn();
    let n = 0;
    a.transport.api = () => (++n === 1 ? { status: 401, body: '' } : { status: 200, body: '{}' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.transport.probes().length, 0, 'no probe request');
    assert.equal(a.login.n, 2);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-2');
    assert.equal(store.items.get(home()).cookieHeader, 'brwConn=login-cookie-2');
    assert.equal(a.auth.getSessionCacheState().state, 'saved');
  });

  it('a persisting 403 is a refusal too: same, no probe', async () => {
    const a = await loggedIn();
    let n = 0;
    a.transport.api = () => (++n <= 2 ? { status: 403, body: '' } : { status: 200, body: '{}' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.transport.probes().length, 0);
    assert.equal(a.login.n, 2);
  });

  it('a transport error (no HTTP answer): the saved session is probed, answers 200, no login, the call is retried', async () => {
    const a = await loggedIn();
    let n = 0;
    a.transport.api = () => (++n === 1 ? { status: 0, body: '', error: 'ECONNRESET' } : { status: 200, body: '{}' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1, 'no second login');
    assert.equal(a.transport.probes().length, 1);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-1');
    assert.equal(n, 2, 'the call was retried');
    assert.equal(a.auth.getSessionCacheState().state, 'restored');
  });

  it('a request that throws counts as no HTTP answer as well', async () => {
    const a = await loggedIn();
    let n = 0;
    a.auth._rawApiCall = async function (...args) {
      if (args[1] === PROBE) return { status: 200, body: '{}' };
      if (++n === 1) throw new Error('HTTP request exceeded 15s');
      return { status: 200, body: '{}' };
    };
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1);
  });

  it('a different saved session (another process logged in meanwhile): probed and adopted, no login', async () => {
    const a = await loggedIn();
    await saveCachedSession({
      configDir: home(), mode: 'secret-store',
      session: { email: EMAIL_NORM, cookieHeader: 'brwConn=other-process', csrfToken: 'csrf-o', userId: 'usrO' },
    });
    let n = 0;
    a.transport.api = () => (++n === 1 ? { status: 401, body: '' } : { status: 200, body: '{}' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1);
    assert.equal(a.transport.probes().length, 1);
    assert.equal(cookieOf(a.auth), 'brwConn=other-process');
    assert.equal(a.auth.csrfToken, 'csrf-o');
  });

  it('a recovery login that is refused by the guard leaves the refused copy deleted and throws the guard error', async () => {
    const a = await loggedIn();
    fs.writeFileSync(guardFile(), JSON.stringify({ v: 1, rejected: [], notBefore: Date.now() + 3_600_000, notBeforeKind: 'challenged' }));
    a.transport.api = () => ({ status: 401, body: '' });
    const err = await a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);
    assert.ok(err);
    assert.match(String(err.code ?? err.message), /LOGIN_BACKOFF/);
    assert.equal(a.login.n, 1);
    assert.ok(!fs.existsSync(pointer()));
  });
});

describe('saving can fail without failing the login', () => {
  it('a failing store: the login works, state not-saved with the code, one stderr line, no file', async () => {
    setMode('file');
    store.fail.write = 'SECURE_STORE_FAILED';
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    assert.equal(a.auth.isLoggedIn, true);
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'file', state: 'not-saved', reason: 'SECURE_STORE_FAILED' });
    assert.ok(!fs.existsSync(pointer()));
    assert.equal(lines.filter((l) => l.includes('SECURE_STORE_FAILED')).length, 1);
  });

  it('secret-store mode on a machine with no store: not-saved, and the line names the file value', async () => {
    setMode('secret-store');
    store.fail.write = 'SECURE_STORE_UNAVAILABLE';
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' });
    assert.ok(lines.some((l) => l.includes('AIRTABLE_SESSION_CACHE=file')));
  });
});

describe('concurrency', () => {
  it('two concurrent _mintDirectSession() calls share one load and one login', async () => {
    setMode('secret-store');
    const a = makeAuth();
    const [x, y] = await Promise.all([a.auth._mintDirectSession(), a.auth._mintDirectSession()]);
    assert.equal(x, y);
    assert.equal(a.login.n, 1);
    assert.equal(store.calls.filter((c) => c[0] === 'write').length, 1);

    const b = makeAuth();
    const [p, q] = await Promise.all([b.auth._mintDirectSession(), b.auth._mintDirectSession()]);
    assert.equal(p, q);
    assert.equal(b.login.n, 0);
    assert.equal(store.calls.filter((c) => c[0] === 'read').length, 1, 'one load');
    assert.equal(b.transport.probes().length, 1, 'one probe');
  });
});

describe('nothing secret is printed', () => {
  it('no cookie, csrf token or e-mail in any stderr or console line of a whole run', async () => {
    setMode('secret-store');
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    const b = makeAuth();
    b.transport.probe = (req, n) => ({ status: n === 1 ? 403 : 401, body: '' });
    await b.auth.ensureLoggedIn();
    store.fail.write = 'SECURE_STORE_UNAVAILABLE';
    const c = makeAuth();
    c.transport.probe = () => ({ status: 401, body: '' });
    await c.auth.ensureLoggedIn();
    process.env.AIRTABLE_EMAIL = 'x.other@example.test';
    await makeAuth().auth.ensureLoggedIn();
    const text = [...lines, ...errLines].join('\n');
    for (const secret of ['login-cookie', 'csrf-1', 'csrf-2', EMAIL, EMAIL_NORM, 'x.other@example.test', 'fake-password']) {
      assert.ok(!text.includes(secret), `leaked ${secret}`);
    }
    assert.ok(lines.length + errLines.length > 0);
  });
});
