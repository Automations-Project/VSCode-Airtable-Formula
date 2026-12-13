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
      const r = await (isProbe ? t.probe(req, t.requests.filter((x) => x.url.endsWith(PROBE)).length) : t.api(req));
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

  it('with the switch off no file and no store function of the feature is touched at all (instrumented, anything throws)', async () => {
    const touched = [];
    const trap = (name) => () => { touched.push(name); throw new Error(`the session cache touched ${name} with the switch off`); };
    const fsTrap = {};
    for (const n of ['closeSync', 'fstatSync', 'lstatSync', 'mkdirSync', 'openSync', 'readdirSync', 'readSync', 'renameSync', 'rmSync', 'unlinkSync', 'writeSync']) fsTrap[n] = trap(`fs.${n}`);
    resetSessionCacheForTest({
      writeSecure: trap('writeSecure'), readSecure: trap('readSecure'), deleteSecure: trap('deleteSecure'),
      fs: fsTrap, stderr: (l) => lines.push(l),
    });
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    a.auth.getSessionCacheState();
    let n = 0;
    a.transport.api = () => (++n === 1 ? { status: 401, body: '' } : { status: 200, body: '{}' });
    assert.equal((await a.auth.get('/v0.3/x', 'app1')).status, 200); // a recovery login too
    assert.equal(a.login.n, 2);
    assert.deepEqual(touched, []);
    assert.deepEqual(lines, []);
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

/** The store saw a delete of the session item before the write of the next one (the refused copy really went). */
function assertDeletedBeforeWrite() {
  const names = store.calls.map((c) => c[0]);
  const del = names.indexOf('delete');
  assert.ok(del !== -1, `no delete in ${names}`);
  assert.ok(del < names.lastIndexOf('write'), `delete must come before the next write: ${names}`);
}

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
    assertDeletedBeforeWrite();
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

  for (const status of [404, 400, 410, 422]) {
    it(`any other 4xx (${status}): refused, the saved copy is deleted and a login runs`, async () => {
      await saved();
      const b = makeAuth();
      b.transport.probe = () => ({ status, body: '{}' });
      await b.auth.ensureLoggedIn();
      assert.equal(b.login.n, 1);
      assert.equal(b.transport.probes().length, 1, 'no second request for a 4xx other than 403');
      assertDeletedBeforeWrite();
      assert.equal(b.auth.getSessionCacheState().state, 'saved');
    });
  }

  it('403 then 404: refused (the table applies to the second answer too)', async () => {
    await saved();
    const b = makeAuth();
    b.transport.probe = (req, n) => ({ status: n === 1 ? 403 : 404, body: '' });
    await b.auth.ensureLoggedIn();
    assert.equal(b.login.n, 1);
    assertDeletedBeforeWrite();
  });

  const unknowns = [
    ['status 408', () => ({ status: 408, body: '' }), /408/],
    ['a redirect (302)', () => ({ status: 302, body: '' }), /302/],
    ['status 503', () => ({ status: 503, body: '' }), /503/],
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
      assert.ok(err.message.endsWith('try again shortly. If this persists, turning AIRTABLE_SESSION_CACHE off and restarting the daemon removes the saved session.'), err.message);
      assert.equal(b.login.n, 0);
      assert.equal(b.auth._credentials, null);
      assert.ok(fs.existsSync(pointer()));
      assert.ok(store.items.has(home()));
      assert.ok(store.calls.every((c) => c[0] !== 'delete'));
    });
  }

  it('an unchecked session during recovery leaves the working credentials in place', async () => {
    // (changed: a no-answer request in a process that runs on a session checks THAT session, not the saved copy,
    // so the error is the "request got no answer" one; the saved copy is neither read nor deleted)
    await saved();
    const b = makeAuth();
    await b.auth.ensureLoggedIn(); // restores
    const before = b.auth._credentials;
    store.calls.length = 0;
    b.transport.api = () => ({ status: 0, body: '', error: 'ECONNRESET' });
    b.transport.probe = () => ({ status: 503, body: '' });
    await assert.rejects(b.auth.get('/v0.3/x', 'app1'), /SESSION_INVALID: the request got no answer and the session could not be checked \(Airtable answered HTTP 503\)/);
    assert.equal(b.auth._credentials, before);
    assert.equal(b.login.n, 0);
    assert.deepEqual(store.calls, [], 'the saved copy was not touched');
    assert.ok(fs.existsSync(pointer()));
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
    assertDeletedBeforeWrite();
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

  it('a transport error (no HTTP answer): the session in use is checked (not the saved copy), answers 200, no login, the call is retried', async () => {
    const a = await loggedIn();
    let n = 0;
    a.transport.api = () => (++n === 1 ? { status: 0, body: '', error: 'ECONNRESET' } : { status: 200, body: '{}' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1, 'no second login');
    assert.equal(a.transport.probes().length, 1);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-1');
    assert.equal(n, 2, 'the call was retried');
    // this process logged in and saved this very session: confirming it is not a restore
    assert.equal(a.auth.getSessionCacheState().state, 'saved');
    assert.ok(errLines.some((l) => l.includes('the request got no answer from Airtable; the session was checked and is still accepted (no login)')));
    assert.ok(!errLines.some((l) => l.includes('the saved session was checked')), 'the saved copy was not the one checked');
    assert.ok(!errLines.some((l) => l.includes('reusing the saved session')));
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
    assert.equal(a.auth.getSessionCacheState().state, 'restored', 'a different saved session REPLACES what this process runs on');
  });

  it('the log says what is true: a refusal re-runs the login, no answer checks the session in use', async () => {
    const a = await loggedIn();
    let n = 0;
    a.transport.api = () => (++n === 1 ? { status: 401, body: '' } : { status: 200, body: '{}' });
    await a.auth.get('/v0.3/x', 'app1');
    assert.ok(errLines.some((l) => l.includes('direct-login session rejected')));
    errLines.length = 0;
    n = 0;
    a.transport.api = () => (++n === 1 ? { status: 0, body: '', error: 'ECONNRESET' } : { status: 200, body: '{}' });
    await a.auth.get('/v0.3/x', 'app1');
    assert.ok(!errLines.some((l) => l.includes('session rejected')));
    assert.ok(errLines.some((l) => l.includes('got no answer') && l.includes('the session was checked and is still accepted (no login)')));
    assert.ok(!errLines.some((l) => l.includes('Checking the saved session')), 'no saved copy is looked at while a session is in memory');
  });

  it('after a restore init says it is ready on the saved session, after a login it says complete', async () => {
    const a = await loggedIn();
    assert.ok(errLines.some((l) => l.includes('direct-login complete.')));
    assert.ok(!errLines.some((l) => l.includes('ready on the saved session')));
    errLines.length = 0;
    const b = makeAuth();
    await b.auth.ensureLoggedIn();
    assert.ok(errLines.some((l) => l.includes('direct-login ready on the saved session (no login made).')));
    assert.ok(!errLines.some((l) => l.includes('direct-login complete.')));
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

describe('the probe never touches this._credentials (M1)', () => {
  it('while the probe request is pending the credentials in use are what they were, and the request carries the candidate', async () => {
    const a = makeAuth();
    const before = { cookieHeader: 'brwConn=in-use', csrfToken: 'csrf-in-use', userId: 'usrUSE' };
    a.auth._credentials = before;
    let release;
    const gate = new Promise((r) => { release = r; });
    a.transport.probe = async () => { await gate; return { status: 200, body: '{}' }; };
    const pending = a.auth._probeSavedSession({ email: EMAIL_NORM, cookieHeader: 'brwConn=candidate', csrfToken: 'csrf-cand', userId: 'usrC' });
    await new Promise((r) => setImmediate(r));
    assert.equal(a.transport.requests.length, 1);
    assert.equal(a.transport.requests[0].headers.Cookie, 'brwConn=candidate');
    assert.equal(a.auth._credentials, before, 'unchanged while the request is pending');
    release();
    assert.equal(await pending, 'ok');
    assert.equal(a.auth._credentials, before);
  });

  it('a candidate without a csrf token does not borrow the csrf token of the session in use', async () => {
    const a = makeAuth();
    a.auth.csrfToken = 'csrf-of-another-session';
    a.auth._credentials = { cookieHeader: 'brwConn=in-use', csrfToken: 'csrf-in-use', userId: 'u' };
    const sent = [];
    a.auth._httpTransport = { request: async (req) => { sent.push(req); return { status: 200, body: '{}' }; } };
    await a.auth._rawApiCall('POST', '/v0.3/x', { a: 1 }, null, 'json', 15_000, { cookieHeader: 'brwConn=candidate', csrfToken: null, userId: null });
    assert.ok(!String(sent[0].body).includes('csrf-of-another-session') && !String(sent[0].body).includes('csrf-in-use'));
    assert.equal(sent[0].headers.Cookie, 'brwConn=candidate');
  });
});

describe('ensureSessionHealthy keeps a saved session it could not check (I1 / A9)', () => {
  async function loggedIn() {
    setMode('secret-store');
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    store.calls.length = 0;
    return a;
  }

  for (const [label, answer] of [
    ['no answer (status 0)', () => ({ status: 0, body: '', error: 'ECONNRESET' })],
    ['429', () => ({ status: 429, body: '' })],
    ['503', () => ({ status: 503, body: '' })],
    // The only case where the health check really gets an HTTP status back that is not 401: _apiCall returns it.
    ['500 (an answer with a status of its own)', () => ({ status: 500, body: '' })],
  ]) {
    it(`the health request gets ${label}: the saved copy stays and directLogin is not called again`, async () => {
      const a = await loggedIn();
      a.transport.probe = answer;
      const r = await a.auth.ensureSessionHealthy();
      assert.equal(r.healthy, false);
      assert.equal(a.login.n, 1, 'no second login');
      assert.ok(fs.existsSync(pointer()));
      assert.ok(store.items.has(home()));
      assert.ok(store.calls.every((c) => c[0] !== 'delete'), `no delete: ${JSON.stringify(store.calls)}`);
    });
  }

  it('the health request gets 401: the refused copy is deleted and a login runs', async () => {
    const a = await loggedIn();
    a.transport.probe = () => ({ status: 401, body: '' });
    await a.auth.ensureSessionHealthy();
    assert.ok(a.login.n >= 2);
    assert.ok(store.calls.some((c) => c[0] === 'delete'));
  });
});

describe('signing out while a session is being set up (M-2: abandonSession)', () => {
  const ABANDONED = /^SESSION_INVALID: signed out while the session was being set up; nothing was kept\. Call again after signing in\.$/;
  const gate = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };

  it('a login that resolves after abandonSession(): nothing saved, the error is thrown, this mint sets no credentials', async () => {
    setMode('secret-store');
    const g = gate();
    const a = makeAuth();
    const inner = a.login.fn;
    a.auth._directLogin = async (args) => { await g.promise; return inner(args); };
    const pending = a.auth.ensureLoggedIn().then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 20));
    a.auth.abandonSession();
    g.release();
    const err = await pending;
    assert.match(err.message, ABANDONED);
    assert.equal(a.login.n, 1, 'the login itself ran (it was in flight)');
    assert.equal(a.auth._credentials, null);
    assert.equal(a.auth.isLoggedIn, false);
    assert.deepEqual(store.calls.filter((c) => c[0] === 'write'), [], 'nothing was saved');
    assert.ok(!fs.existsSync(pointer()));
  });

  it('a probe that answers ok after abandonSession(): the saved session is not adopted', async () => {
    setMode('secret-store');
    await makeAuth().auth.ensureLoggedIn(); // saved
    const g = gate();
    const b = makeAuth();
    b.transport.probe = async () => { await g.promise; return { status: 200, body: '{}' }; };
    const pending = b.auth.ensureLoggedIn().then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 20));
    b.auth.abandonSession();
    g.release();
    const err = await pending;
    assert.match(err.message, ABANDONED);
    assert.equal(b.auth._credentials, null);
    assert.equal(b.login.n, 0);
  });

  it('a save that is in flight when abandonSession() is called: the saved copy is deleted afterwards (force) and the error is thrown', async () => {
    setMode('secret-store');
    const g = gate();
    resetSessionCacheForTest({
      ...store.deps,
      writeSecure: async (...args) => { await g.promise; return store.deps.writeSecure(...args); },
      stderr: (l) => lines.push(l),
    });
    const a = makeAuth();
    const pending = a.auth.ensureLoggedIn().then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 30));
    a.auth.abandonSession();
    g.release();
    const err = await pending;
    assert.match(err.message, ABANDONED);
    assert.equal(a.auth._credentials, null);
    assert.ok(!store.items.has(home()), 'the item that was written is gone');
    assert.ok(!fs.existsSync(pointer()), 'and so is the pointer');
    assert.ok(store.calls.some((c) => c[0] === 'delete'));
  });

  it('a credential push (the route resets the fields but does not abandon) during a login: the session is saved as before', async () => {
    setMode('secret-store');
    const g = gate();
    const a = makeAuth();
    const inner = a.login.fn;
    a.auth._directLogin = async (args) => { await g.promise; return inner(args); };
    const pending = a.auth.ensureLoggedIn().then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 20));
    // what POST /daemon/auth-credentials does to the auth object
    a.auth.isLoggedIn = false; a.auth._credentials = null; a.auth.csrfToken = null; a.auth.resetSessionHealth();
    g.release();
    assert.equal(await pending, null);
    assert.equal(a.auth.getSessionCacheState().state, 'saved');
    assert.ok(store.items.has(home()));
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-1');
  });

  it('abandonSession() does nothing else: no state, credentials or file changes', async () => {
    setMode('secret-store');
    const a = makeAuth();
    await a.auth.ensureLoggedIn();
    const before = { creds: a.auth._credentials, state: a.auth.getSessionCacheState(), calls: store.calls.length };
    a.auth.abandonSession();
    assert.equal(a.auth._credentials, before.creds);
    assert.deepEqual(a.auth.getSessionCacheState(), before.state);
    assert.equal(store.calls.length, before.calls);
    assert.equal(a.auth.isLoggedIn, true);
  });

  it('with the switch off nothing changes: an abandoned login still completes as it always did', async () => {
    const g = gate();
    const a = makeAuth();
    const inner = a.login.fn;
    a.auth._directLogin = async (args) => { await g.promise; return inner(args); };
    const pending = a.auth.ensureLoggedIn().then(() => null, (e) => e);
    await new Promise((r) => setTimeout(r, 20));
    a.auth.abandonSession();
    g.release();
    assert.equal(await pending, null);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-1');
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

describe('nothing secret is returned in an error either (M6c / I-1)', () => {
  // A realistic Cookie header: three cookies, about 1.5 KB, every value unique so a window of one is a real match.
  const word = (seed, n) => { let out = ''; let x = seed; while (out.length < n) { x = (x * 1103515245 + 12345) % 2147483648; out += x.toString(36); } return out.slice(0, n); };
  const V1 = `A${word(11, 480)}`;
  const V2 = `B${word(22, 480)}`;
  const V3 = `C${word(33, 480)}`;
  const HEADER = `brwConn=${V1}; __Host-airtable-session=${V2}; AWSALB=${V3}`;
  const CSRF_TOKEN = `CSRF${word(44, 40)}`;
  const WINDOW = 16;

  /** True when any WINDOW-character window of `secret` (compared lower-cased when `ci`) appears in `text`. */
  function leaksWindow(text, secret, ci = false) {
    const hay = ci ? text.toLowerCase() : text;
    const needle = ci ? secret.toLowerCase() : secret;
    for (let i = 0; i + WINDOW <= needle.length; i++) if (hay.includes(needle.slice(i, i + WINDOW))) return true;
    return false;
  }

  async function runWith(probe) {
    setMode('secret-store');
    await saveCachedSession({ configDir: home(), mode: 'secret-store', session: { email: EMAIL_NORM, cookieHeader: HEADER, csrfToken: CSRF_TOKEN, userId: 'usrP' } });
    const b = makeAuth();
    b.transport.probe = probe;
    const err = await b.auth.ensureLoggedIn().then(() => null, (e) => e);
    assert.ok(err, 'the call must fail with the unchecked-session error');
    assert.match(err.message, /^SESSION_INVALID: the saved session could not be checked/);
    assert.equal(b.login.n, 0);
    return { err, all: [err.message, String(err.stack), ...lines, ...errLines].join('\n') };
  }

  function assertClean(all) {
    for (const v of [V1, V2, V3]) assert.ok(!leaksWindow(all, v), `a ${WINDOW}-character window of a cookie value leaked`);
    assert.ok(!leaksWindow(all, HEADER), 'the header leaked');
    assert.ok(!leaksWindow(all, CSRF_TOKEN), 'the csrf token leaked');
    assert.ok(!all.includes(CSRF_TOKEN));
    for (const spelling of [EMAIL, EMAIL_NORM, EMAIL_NORM.replaceAll('@', '%40'), EMAIL.replaceAll('@', '%40')]) {
      assert.ok(!leaksWindow(all, spelling, true), `the e-mail leaked as ${spelling}`);
    }
  }

  it('no answer: an error text that echoes the whole header starting near character 100 (it straddles the 200-character cut)', async () => {
    const { err, all } = await runWith(() => ({ status: 0, body: '', error: `${'x'.repeat(100)}${HEADER} (end)` }));
    assertClean(all);
    assert.match(err.message, /could not be reached/);
    assert.ok(err.message.includes('[redacted]'));
  });

  it('no answer: an error text that echoes ONE cookie value only', async () => {
    const { all } = await runWith(() => ({ status: 0, body: '', error: `invalid session token ${V2} rejected` }));
    assertClean(all);
  });

  it('no answer: an error text that echoes the e-mail with the @ written as %40 (any case), and the csrf token', async () => {
    const { all } = await runWith(() => ({ status: 0, body: '', error: `lookup failed for ${EMAIL.replaceAll('@', '%40')} and ${EMAIL_NORM.replaceAll('@', '%40')} csrf=${CSRF_TOKEN}` }));
    assertClean(all);
  });

  it('no answer: a value that straddles the cut is redacted before the cut, not after', async () => {
    const { err, all } = await runWith(() => ({ status: 0, body: '', error: `${'y'.repeat(150)}${V3}` }));
    assertClean(all);
    assert.ok(err.message.length < 700);
  });

  it('an HTTP answer: only the status is named, never the body, even a body that echoes the header', async () => {
    const { err, all } = await runWith(() => ({ status: 500, body: JSON.stringify({ error: 'SERVER_ERROR', request: { cookie: HEADER, csrf: CSRF_TOKEN, user: EMAIL } }) }));
    assertClean(all);
    assert.match(err.message, /Airtable answered HTTP 500/);
    assert.ok(!err.message.includes('SERVER_ERROR'), 'no response body in the text');
  });

  it('every other unknown status says only its number', async () => {
    for (const status of [408, 429, 502, 302]) {
      const { err } = await runWith(() => ({ status, body: `echo ${HEADER}` }));
      assert.match(err.message, new RegExp(`Airtable answered HTTP ${status}\\)`));
      assert.ok(!err.message.includes('echo'));
    }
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
