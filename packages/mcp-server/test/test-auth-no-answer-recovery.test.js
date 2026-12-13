import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AirtableAuth } from '../src/auth.js';
import { resetSessionCacheForTest, SESSION_CACHE_FILE } from '../src/session-cache.js';
import { isolateCredentials } from './isolate-credentials.js';
import { createFakeSessionStore } from './fake-session-store.js';

/**
 * direct-login: a request that got NO answer (a timeout, a network error) must never cause a login by
 * itself. In a process that has a session in memory, whatever AIRTABLE_SESSION_CACHE says and whatever was
 * saved, the session in use is checked with one request: accepted -> kept; refused -> a login, as for a 401;
 * not answered -> the call fails and the session (and any saved copy) is kept. The saved copy is not read on
 * that path. Every login is a fake `directLogin`, every Airtable answer comes from a fake transport, the home
 * is a temp directory: nothing reaches airtable.com.
 */

isolateCredentials();

const EMAIL = 'Cache.User@Example.TEST';
const EMAIL_NORM = 'cache.user@example.test';
const PROBE = '/v0.3/getUserProperties';
const NO_ANSWER = { status: 0, body: '', error: 'fetch failed' };

let store;
let lines; // stderr lines of the session-cache module
let errLines; // console.error of auth.js
let origConsoleError;
let savedMode;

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
});
afterEach(() => {
  console.error = origConsoleError;
  if (savedMode === undefined) delete process.env.AIRTABLE_AUTH_MODE; else process.env.AIRTABLE_AUTH_MODE = savedMode;
});

const home = () => process.env.AIRTABLE_USER_MCP_HOME;
const guardFile = () => path.join(home(), 'login-guard.json');
const pointer = () => path.join(home(), SESSION_CACHE_FILE);
const setMode = (v) => { process.env.AIRTABLE_SESSION_CACHE = v; };

/** A fake login that counts, and mints a distinct session each time (`sessionOf(n)` overrides the session). */
function makeLogin(sessionOf = null) {
  const f = { calls: [], n: 0 };
  f.fn = async (args) => {
    f.calls.push(args);
    f.n++;
    return sessionOf
      ? sessionOf(f.n)
      : { cookieHeader: `brwConn=login-cookie-${f.n}`, csrfToken: `csrf-${f.n}`, userId: `usrLOGIN${f.n}` };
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
      const r = await (isProbe ? t.probe(req, t.requests.filter((x) => x.url.endsWith(PROBE)).length) : t.api(req, t.requests.filter((x) => !x.url.endsWith(PROBE)).length));
      if (r instanceof Error) throw r;
      return r;
    },
    probes() { return t.requests.filter((x) => x.url.endsWith(PROBE)); },
    apiRequests() { return t.requests.filter((x) => !x.url.endsWith(PROBE)); },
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

/** A logged-in auth (one login made), with the transport's counters starting from nothing. */
async function loggedIn(login = makeLogin()) {
  const a = makeAuth(login);
  await a.auth.ensureLoggedIn();
  assert.equal(a.login.n, 1);
  return a;
}

const cookieOf = (auth) => auth._credentials?.cookieHeader;
const cookieSent = (req) => req.headers.Cookie;
const NEW_LOG = 'the request got no answer from Airtable; the session was checked and is still accepted (no login)';
const SAVED_LOG = 'the saved session was checked and is still accepted (no login)';

/** First request answers `first`, every later one `then`. */
const once = (first, then = { status: 200, body: '{}' }) => {
  let n = 0;
  return () => (++n === 1 ? first : then);
};

describe('cache off: a request with no answer checks the session in use and does not log in', () => {
  it('no answer once, the check answers 200: the call succeeds, still one login, one check, the same cookie, the log line', async () => {
    const a = await loggedIn();
    const before = cookieOf(a.auth);
    a.transport.api = once(NO_ANSWER);
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1, 'no second login');
    assert.equal(a.transport.probes().length, 1, 'exactly one check');
    assert.equal(a.transport.apiRequests().length, 2, 'the call was retried once');
    const sent = a.transport.apiRequests().map(cookieSent);
    assert.deepEqual(sent, [before, before], 'the retried request carries the SAME cookie');
    assert.equal(cookieSent(a.transport.probes()[0]), before, 'the check carries the session in use');
    assert.equal(cookieOf(a.auth), before);
    assert.ok(errLines.some((l) => l.includes(NEW_LOG)), errLines.join('\n'));
    assert.ok(!errLines.some((l) => l.includes('Re-running login')), 'no login line');
  });

  it('the request THROWS once (the catch path of _apiCall): same expectations', async () => {
    const a = await loggedIn();
    const before = cookieOf(a.auth);
    a.transport.api = once(new Error('HTTP request exceeded 15s'));
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1);
    assert.equal(a.transport.probes().length, 1);
    assert.deepEqual(a.transport.apiRequests().map(cookieSent), [before, before]);
    assert.ok(errLines.some((l) => l.includes(NEW_LOG)));
  });

  it('the request never gets an answer and every check answers 200: still exactly one login in total (the reported problem)', async () => {
    const a = await loggedIn();
    a.transport.api = () => NO_ANSWER;
    const outcome = await a.auth.get('/v0.3/x', 'app1').then((r) => ({ r }), (e) => ({ e }));
    // What _apiCall does when its retries run out: it returns the last status-0 result, which get() wraps
    // (it does not throw).
    assert.ok(outcome.r, `the call returned a result, it did not throw: ${outcome.e?.message}`);
    assert.equal(outcome.r.status, 0);
    assert.equal(outcome.r.ok, false);
    assert.equal(a.login.n, 1, 'before the change this made one login per retry');
    assert.equal(a.transport.apiRequests().length, 4, 'one request and three retries');
    assert.equal(a.transport.probes().length, 3, 'one check per retry');
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-1');
    assert.ok(!fs.existsSync(guardFile()), 'the login budget file was never written');
  });

  it('no answer, the check answers 401: exactly one more login, the retried request carries the NEW cookie', async () => {
    const a = await loggedIn();
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => ({ status: 401, body: '' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 2);
    assert.equal(a.transport.probes().length, 1);
    assert.deepEqual(a.transport.apiRequests().map(cookieSent), ['brwConn=login-cookie-1', 'brwConn=login-cookie-2']);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-2');
    assert.ok(errLines.some((l) => l.includes('direct-login session rejected')), 'the log says the session was rejected');
  });

  it('no answer, the check answers 403 twice (retried after the fake sleep): one more login', async () => {
    const a = await loggedIn();
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => ({ status: 403, body: '' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.transport.probes().length, 2, 'the 403 was asked again');
    assert.equal(a.auth._sleeps.length, 1, 'once, through the fake sleep');
    assert.equal(a.login.n, 2);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-2');
  });

  it('no answer, the check answers 403 then 200: no login', async () => {
    const a = await loggedIn();
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = once({ status: 403, body: '' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.transport.probes().length, 2);
    assert.equal(a.login.n, 1);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-1');
  });

  it('a 404 to the check is a refusal too (the route answered, not with "accepted"): one more login', async () => {
    const a = await loggedIn();
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => ({ status: 404, body: '' });
    assert.equal((await a.auth.get('/v0.3/x', 'app1')).status, 200);
    assert.equal(a.transport.probes().length, 1, 'one check (the old code logged in with none)');
    assert.equal(a.login.n, 2);
  });

  it('no answer, and the check gets no answer either: the call rejects, no login, the session and the budget stay as they were', async () => {
    const a = await loggedIn();
    const before = cookieOf(a.auth);
    const csrfBefore = a.auth.csrfToken;
    const guardBefore = fs.existsSync(guardFile()) ? fs.readFileSync(guardFile(), 'utf8') : null;
    a.transport.api = () => NO_ANSWER;
    a.transport.probe = () => ({ status: 0, body: '', error: 'ECONNRESET' });
    const err = await a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);
    assert.ok(err, 'the call must reject');
    assert.ok(err.message.startsWith('SESSION_INVALID: the request got no answer and the session could not be checked ('), err.message);
    assert.ok(err.message.includes('no login was attempted'), err.message);
    assert.equal(a.login.n, 1);
    assert.equal(a.transport.probes().length, 1);
    assert.equal(cookieOf(a.auth), before);
    assert.equal(a.auth.csrfToken, csrfBefore);
    assert.equal(a.auth.isLoggedIn, true, 'the session is still considered in use');
    const guardAfter = fs.existsSync(guardFile()) ? fs.readFileSync(guardFile(), 'utf8') : null;
    assert.equal(guardAfter, guardBefore, 'login-guard.json is unchanged (or still absent)');

    // The FOLLOWING call, whose request answers 200, works on the same cookie: no login, no check.
    a.transport.api = () => ({ status: 200, body: '{}' });
    const probesBefore = a.transport.probes().length;
    const res = await a.auth.get('/v0.3/y', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1);
    assert.equal(a.transport.probes().length, probesBefore, 'no check');
    assert.equal(cookieSent(a.transport.apiRequests().at(-1)), before);
  });

  it('every kind of "no answer" to the check (408, 429, 5xx, 3xx) keeps the session and logs nobody in', async () => {
    for (const probe of [{ status: 408, body: '' }, { status: 429, body: '' }, { status: 502, body: '' }, { status: 302, body: '' }]) {
      const a = await loggedIn();
      a.transport.api = () => NO_ANSWER;
      a.transport.probe = () => probe;
      const err = await a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);
      assert.match(err?.message ?? '', new RegExp(`^SESSION_INVALID: the request got no answer and the session could not be checked \\(Airtable answered HTTP ${probe.status}\\)`));
      assert.equal(a.login.n, 1);
    }
  });

  it('a credential push or sign-out that CLEARED the session during the check (what the daemon\'s resetAuthSession does): nothing is assigned and no "still accepted" line', async () => {
    const a = await loggedIn();
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => {
      // daemon/server.js resetAuthSession(): isLoggedIn = false, _credentials = null, csrfToken = null
      a.auth.isLoggedIn = false;
      a.auth._credentials = null;
      a.auth.csrfToken = null;
      return { status: 200, body: '{}' };
    };
    await a.auth.get('/v0.3/x', 'app1');
    assert.equal(a.auth._credentials, null, 'nothing was assigned over the reset');
    assert.equal(a.auth.csrfToken, null);
    assert.equal(a.auth.isLoggedIn, false);
    assert.equal(a.login.n, 1, 'this recovery made no login');
    assert.ok(!errLines.some((l) => l.includes('still accepted')), errLines.join('\n'));
  });

  it('a credential push that REPLACED the session during the check is not overwritten and no "still accepted" line', async () => {
    const a = await loggedIn();
    const pushed = { cookieHeader: 'brwConn=pushed-meanwhile', csrfToken: 'csrf-pushed', userId: 'usrPUSHED' };
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => {
      a.auth._credentials = pushed;
      a.auth.csrfToken = 'csrf-pushed';
      return { status: 200, body: '{}' };
    };
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.auth._credentials, pushed);
    assert.equal(a.auth.csrfToken, 'csrf-pushed');
    assert.equal(a.login.n, 1);
    assert.ok(!errLines.some((l) => l.includes('still accepted')), errLines.join('\n'));
    assert.equal(cookieSent(a.transport.apiRequests().at(-1)), 'brwConn=pushed-meanwhile', 'the retry runs on what is there now');
  });

  it('a refused check hands the mint the cookie that was CHECKED, even when a push replaced the session meanwhile', async () => {
    const a = await loggedIn();
    const checked = cookieOf(a.auth);
    const seen = [];
    const mint = a.auth._mintDirectSession.bind(a.auth);
    a.auth._mintDirectSession = (opts) => { seen.push(opts); return mint(opts); };
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => {
      assert.equal(cookieSent(a.transport.probes().at(-1)), checked, 'the check carried the session in use');
      a.auth._credentials = { cookieHeader: 'brwConn=pushed-meanwhile', csrfToken: 'csrf-pushed', userId: 'usrPUSHED' };
      return { status: 401, body: '' };
    };
    await a.auth.get('/v0.3/x', 'app1');
    assert.deepEqual(seen, [{ refusedCookie: checked }]);
    assert.equal(a.login.n, 2);
  });

  it('a refusal of the API request itself still hands the mint the cookie in use', async () => {
    const a = await loggedIn();
    const inUse = cookieOf(a.auth);
    const seen = [];
    const mint = a.auth._mintDirectSession.bind(a.auth);
    a.auth._mintDirectSession = (opts) => { seen.push(opts); return mint(opts); };
    a.transport.api = once({ status: 401, body: '' });
    await a.auth.get('/v0.3/x', 'app1');
    assert.deepEqual(seen, [{ refusedCookie: inUse }]);
  });

  it('a 401 to the API request itself is a refusal: exactly one login and NO check request', async () => {
    const a = await loggedIn();
    a.transport.api = once({ status: 401, body: '' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 2);
    assert.equal(a.transport.probes().length, 0);
    assert.deepEqual(a.transport.apiRequests().map(cookieSent), ['brwConn=login-cookie-1', 'brwConn=login-cookie-2']);
  });

  it('with no session in memory there is nothing to check: _recoverSession logs in, as before', async () => {
    const a = await loggedIn();
    a.auth._credentials = null;
    await a.auth._recoverSession({ refused: false });
    assert.equal(a.login.n, 2);
    assert.equal(a.transport.probes().length, 0);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-2');
    assert.equal(a.auth.isLoggedIn, true);
  });

  it('a session with no cookie header is not checked either', async () => {
    const a = await loggedIn();
    a.auth._credentials = { cookieHeader: '', csrfToken: null };
    await a.auth._recoverSession({ refused: false });
    assert.equal(a.login.n, 2);
    assert.equal(a.transport.probes().length, 0);
  });
});

describe('cache off: ensureSessionHealthy', () => {
  it('the health request gets no answer and so does the check: not healthy, the error says no login was attempted, no login', async () => {
    const a = await loggedIn();
    a.transport.probe = () => ({ status: 0, body: '', error: 'ECONNRESET' });
    const r = await a.auth.ensureSessionHealthy();
    assert.equal(r.healthy, false);
    assert.equal(r.recovered, false);
    assert.match(r.error, /^SESSION_INVALID: the request got no answer and the session could not be checked \(/);
    assert.ok(r.error.includes('no login was attempted'), r.error);
    assert.equal(a.login.n, 1);
    // the health request itself, its check, and the check of ensureSessionHealthy's own recovery
    assert.equal(a.transport.probes().length, 3);
    assert.equal(cookieOf(a.auth), 'brwConn=login-cookie-1');
  });

  it('the health request gets no answer once, the check answers 200: healthy, nothing recovered, no login', async () => {
    const a = await loggedIn();
    a.transport.probe = once(NO_ANSWER);
    const r = await a.auth.ensureSessionHealthy();
    assert.deepEqual(r, { healthy: true, recovered: false });
    assert.equal(a.login.n, 1);
    assert.equal(a.transport.probes().length, 3, 'the health request, the check, the health request again');
  });

  it('the health request gets 401: a login runs (unchanged)', async () => {
    const a = await loggedIn();
    a.transport.probe = once({ status: 401, body: '' });
    const r = await a.auth.ensureSessionHealthy();
    assert.equal(r.healthy, true);
    assert.equal(a.login.n, 2);
  });
});

describe('cache on', () => {
  it('a saved copy exists: the session IN MEMORY is checked (one check, its cookie), no login, and the saved copy is not read', async () => {
    setMode('file');
    const a = await loggedIn();
    assert.equal(a.auth.getSessionCacheState().state, 'saved');
    const before = cookieOf(a.auth);
    const callsBefore = store.calls.length;
    a.transport.api = once(NO_ANSWER);
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1);
    assert.equal(a.transport.probes().length, 1, 'exactly one check');
    assert.equal(cookieSent(a.transport.probes()[0]), before, 'it carries the cookie in memory');
    assert.ok(errLines.some((l) => l.includes(NEW_LOG)), errLines.join('\n'));
    assert.ok(!errLines.some((l) => l.includes(SAVED_LOG)), 'the saved-copy line is not the one logged');
    assert.deepEqual(store.calls.slice(callsBefore), [], 'the fake secret store recorded no call (no read) during the recovery');
    assert.equal(a.auth.getSessionCacheState().state, 'saved');
  });

  it('REGRESSION (review I1): a saved copy that cannot be read at the moment (a locked keyring: SECURE_STORE_FAILED on read) no longer leads to a login', async () => {
    setMode('file');
    const a = await loggedIn();
    store.fail.read = 'SECURE_STORE_FAILED';
    const callsBefore = store.calls.length;
    a.transport.api = once(NO_ANSWER);
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1, 'no further login (the review measured 2 logins and 0 checks)');
    assert.equal(a.transport.probes().length, 1, 'one check');
    assert.deepEqual(store.calls.slice(callsBefore), [], 'the store was not asked at all');
  });

  it('a saved copy exists and the check answers 401: exactly one login, the refused copy is deleted, the new session is saved, the retry carries the new cookie', async () => {
    setMode('file');
    const a = await loggedIn();
    assert.equal(store.items.get(home()).cookieHeader, 'brwConn=login-cookie-1');
    const callsBefore = store.calls.length;
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => ({ status: 401, body: '' });
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 2);
    assert.equal(a.transport.probes().length, 1, 'the refused copy was deleted unprobed: only the one check');
    const after = store.calls.slice(callsBefore).map((c) => c[0]);
    assert.ok(after.includes('delete'), JSON.stringify(after));
    assert.ok(after.lastIndexOf('delete') < after.lastIndexOf('write'), `the old copy goes before the new one is written: ${after}`);
    assert.equal(store.items.get(home()).cookieHeader, 'brwConn=login-cookie-2', 'the newly minted session is what is saved');
    assert.equal(a.auth.getSessionCacheState().state, 'saved');
    assert.deepEqual(a.transport.apiRequests().map(cookieSent), ['brwConn=login-cookie-1', 'brwConn=login-cookie-2']);
  });

  it('a saved copy exists and the check gets no answer: the N1 error, no login, the saved copy is still there and untouched', async () => {
    setMode('file');
    const a = await loggedIn();
    const callsBefore = store.calls.length;
    a.transport.api = () => NO_ANSWER;
    a.transport.probe = () => ({ status: 0, body: '', error: 'ECONNRESET' });
    const err = await a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);
    assert.ok(err?.message.startsWith('SESSION_INVALID: the request got no answer and the session could not be checked ('), err?.message);
    assert.ok(err.message.includes('no login was attempted'));
    assert.equal(a.login.n, 1);
    assert.ok(fs.existsSync(pointer()));
    assert.equal(store.items.get(home()).cookieHeader, 'brwConn=login-cookie-1');
    assert.deepEqual(store.calls.slice(callsBefore), [], 'nothing was read, written or deleted');
  });

  it('a process with NO session in memory still uses the saved copy (process start is unchanged): restored, no login', async () => {
    setMode('file');
    await loggedIn();
    const b = makeAuth();
    b.transport.api = once(NO_ANSWER);
    const res = await b.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(b.login.n, 0, 'restored at start, never logged in');
    assert.equal(b.auth.getSessionCacheState().state, 'restored');
  });

  it('on but nothing saved (the store is unavailable, state not-saved): the new path checks the session in use, no login', async () => {
    setMode('secret-store');
    store.fail.write = 'SECURE_STORE_UNAVAILABLE';
    const a = await loggedIn();
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' });
    const before = cookieOf(a.auth);
    a.transport.api = once(NO_ANSWER);
    const res = await a.auth.get('/v0.3/x', 'app1');
    assert.equal(res.status, 200);
    assert.equal(a.login.n, 1, 'no login');
    assert.equal(a.transport.probes().length, 1);
    assert.equal(cookieOf(a.auth), before);
    assert.ok(errLines.some((l) => l.includes(NEW_LOG)));
    assert.deepEqual(a.auth.getSessionCacheState(), { mode: 'secret-store', state: 'not-saved', reason: 'SECURE_STORE_UNAVAILABLE' }, 'the state is not touched');
  });

  it('on but nothing saved, the check is refused: one login (which is saved this time)', async () => {
    setMode('secret-store');
    store.fail.write = 'SECURE_STORE_UNAVAILABLE';
    const a = await loggedIn();
    store.fail.write = null;
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => ({ status: 401, body: '' });
    assert.equal((await a.auth.get('/v0.3/x', 'app1')).status, 200);
    assert.equal(a.transport.probes().length, 1, 'one check (the old code logged in with none)');
    assert.equal(a.login.n, 2);
    assert.equal(a.auth.getSessionCacheState().state, 'saved');
  });

  it('on but nothing saved, the check gets no answer: the call fails, no login, nothing deleted', async () => {
    setMode('secret-store');
    store.fail.write = 'SECURE_STORE_UNAVAILABLE';
    const a = await loggedIn();
    store.calls.length = 0;
    a.transport.api = () => NO_ANSWER;
    a.transport.probe = () => ({ status: 0, body: '', error: 'ECONNRESET' });
    const err = await a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);
    assert.match(err?.message ?? '', /^SESSION_INVALID: the request got no answer and the session could not be checked \(/);
    assert.equal(a.login.n, 1);
    assert.ok(store.calls.every((c) => c[0] !== 'delete'), JSON.stringify(store.calls));
  });
});

describe('signing out while the check is in flight (abandonSession during the check)', () => {
  const SIGNED_OUT = 'SESSION_INVALID: signed out while the session was being set up; nothing was kept. Call again after signing in.';

  /** What the daemon's `clear` push does to the auth object: abandonSession(), then resetAuthSession() (daemon/server.js). */
  function signOut(auth) {
    auth.abandonSession();
    auth.isLoggedIn = false;
    auth._credentials = null;
    auth.csrfToken = null;
  }

  /** A check handler that signs out during the request, remembers where the fake store's call log stood, then answers. */
  function signOutDuring(a, answer) {
    const mark = { at: null };
    a.transport.probe = () => {
      mark.at = store.calls.length;
      signOut(a.auth);
      return typeof answer === 'function' ? answer() : answer;
    };
    return mark;
  }

  const rejection = (a) => a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);

  for (const [label, answer] of [
    ['401 (refused)', { status: 401, body: '' }],
    ['200 (accepted)', { status: 200, body: '{}' }],
    ['no answer', { status: 0, body: '', error: 'ECONNRESET' }],
  ]) {
    it(`cache on, saved: the check answers ${label} after a sign-out during it: the call rejects with the signed-out message, no login, nothing saved, no "still accepted" line`, async () => {
      setMode('file');
      const a = await loggedIn();
      assert.equal(a.auth.getSessionCacheState().state, 'saved');
      a.transport.api = once(NO_ANSWER);
      const mark = signOutDuring(a, answer);
      const err = await rejection(a);
      assert.equal(err?.message, SIGNED_OUT);
      assert.equal(a.login.n, 1, 'no login after the sign-out');
      assert.equal(a.transport.probes().length, 1, 'one check');
      assert.equal(store.calls.slice(mark.at).filter((c) => c[0] === 'write').length, 0, 'nothing was saved after the sign-out');
      assert.ok(!errLines.some((l) => l.includes('still accepted')), errLines.join('\n'));
      assert.ok(!errLines.some((l) => l.includes('Re-running login')), 'no login was started');
      assert.equal(a.auth._credentials, null, 'nothing was assigned over the reset');
      assert.ok(!store.items.has(home()) || store.items.get(home()).cookieHeader === 'brwConn=login-cookie-1', 'no new session was stored');
    });
  }

  for (const [label, answer] of [
    ['401 (refused)', { status: 401, body: '' }],
    ['200 (accepted)', { status: 200, body: '{}' }],
    ['no answer', { status: 0, body: '', error: 'ECONNRESET' }],
  ]) {
    it(`cache off: the check answers ${label} after a sign-out during it: the same rejection, no login`, async () => {
      const a = await loggedIn();
      a.transport.api = once(NO_ANSWER);
      signOutDuring(a, answer);
      const err = await rejection(a);
      assert.equal(err?.message, SIGNED_OUT);
      assert.equal(a.login.n, 1);
      assert.equal(a.transport.probes().length, 1);
      assert.ok(!errLines.some((l) => l.includes('still accepted')));
      assert.ok(!fs.existsSync(guardFile()), 'the login budget file was not touched');
    });
  }

  it('the message is the one _mintDirectSessionOnce uses (one message for one situation)', async () => {
    const src = fs.readFileSync(new URL('../src/auth.js', import.meta.url), 'utf8');
    assert.equal(src.split(SIGNED_OUT).length - 1, 2, 'exactly the two places, both spelled the same');
  });

  it('a normal credential push (no abandonSession) during the check is unchanged: nothing assigned over it, no line, no rejection', async () => {
    const a = await loggedIn();
    const pushed = { cookieHeader: 'brwConn=pushed-meanwhile', csrfToken: 'csrf-pushed', userId: 'usrPUSHED' };
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => { a.auth._credentials = pushed; return { status: 200, body: '{}' }; };
    assert.equal((await a.auth.get('/v0.3/x', 'app1')).status, 200);
    assert.equal(a.auth._credentials, pushed);
    assert.equal(a.login.n, 1);
    assert.ok(!errLines.some((l) => l.includes('still accepted')));
  });
});

describe('nothing secret is returned or printed (no answer, no answer)', () => {
  const word = (seed, n) => { let out = ''; let x = seed; while (out.length < n) { x = (x * 1103515245 + 12345) % 2147483648; out += x.toString(36); } return out.slice(0, n); };
  const V1 = `A${word(11, 480)}`;
  const V2 = `B${word(22, 480)}`;
  const V3 = `C${word(33, 480)}`;
  const HEADER = `brwConn=${V1}; __Host-airtable-session=${V2}; AWSALB=${V3}`;
  const CSRF_TOKEN = `CSRF${word(44, 40)}`;
  const WINDOW = 16;

  function leaksWindow(text, secret, ci = false) {
    const hay = ci ? text.toLowerCase() : text;
    const needle = ci ? secret.toLowerCase() : secret;
    for (let i = 0; i + WINDOW <= needle.length; i++) if (hay.includes(needle.slice(i, i + WINDOW))) return true;
    return false;
  }

  async function runWith(probeError) {
    const login = makeLogin(() => ({ cookieHeader: HEADER, csrfToken: CSRF_TOKEN, userId: 'usrP' }));
    const a = await loggedIn(login);
    a.transport.api = () => NO_ANSWER;
    a.transport.probe = () => ({ status: 0, body: '', error: probeError });
    const err = await a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);
    assert.ok(err, 'the call must fail with the unchecked-session error');
    assert.match(err.message, /^SESSION_INVALID: the request got no answer and the session could not be checked \(/);
    assert.equal(a.login.n, 1);
    return { err, all: [err.message, String(err.stack), ...lines, ...errLines].join('\n') };
  }

  function assertClean(all) {
    for (const v of [V1, V2, V3]) assert.ok(!leaksWindow(all, v), `a ${WINDOW}-character window of a cookie value leaked`);
    assert.ok(!leaksWindow(all, HEADER), 'the header leaked');
    assert.ok(!leaksWindow(all, CSRF_TOKEN), 'the csrf token leaked');
    assert.ok(!all.includes(CSRF_TOKEN));
    for (const spelling of [EMAIL, EMAIL_NORM, EMAIL.toUpperCase(), EMAIL_NORM.replaceAll('@', '%40'), EMAIL.replaceAll('@', '%40'), EMAIL.toUpperCase().replaceAll('@', '%40')]) {
      assert.ok(!leaksWindow(all, spelling, true), `the e-mail leaked as ${spelling}`);
    }
  }

  it('an error text that echoes the header, a cookie value, the csrf token and the e-mail in every spelling', async () => {
    const text = [
      `${'x'.repeat(100)}${HEADER} (end)`,
      `token ${V2} rejected`,
      `csrf=${CSRF_TOKEN}`,
      EMAIL, EMAIL.toUpperCase(), EMAIL.replaceAll('@', '%40'), EMAIL_NORM.replaceAll('@', '%40').toUpperCase(),
    ].join(' ');
    const { err, all } = await runWith(text);
    assertClean(all);
    assert.ok(err.message.includes('[redacted]'));
    assert.ok(err.message.includes('no login was attempted'));
  });

  it('a value that straddles the 200-character cut is redacted before the cut', async () => {
    const { err, all } = await runWith(`${'y'.repeat(150)}${V3}`);
    assertClean(all);
    assert.ok(err.message.length < 700);
  });

  it('an HTTP answer to the check: only the status is named, never the body', async () => {
    const login = makeLogin(() => ({ cookieHeader: HEADER, csrfToken: CSRF_TOKEN, userId: 'usrP' }));
    const a = await loggedIn(login);
    a.transport.api = () => NO_ANSWER;
    a.transport.probe = () => ({ status: 500, body: JSON.stringify({ error: 'SERVER_ERROR', request: { cookie: HEADER, csrf: CSRF_TOKEN, user: EMAIL } }) });
    const err = await a.auth.get('/v0.3/x', 'app1').then(() => null, (e) => e);
    assert.match(err.message, /Airtable answered HTTP 500/);
    assert.ok(!err.message.includes('SERVER_ERROR'));
    assertClean([err.message, String(err.stack), ...lines, ...errLines].join('\n'));
  });

  it('the whole of a happy no-answer run prints no cookie, csrf token or e-mail', async () => {
    const a = await loggedIn();
    a.transport.api = once(NO_ANSWER);
    await a.auth.get('/v0.3/x', 'app1');
    a.transport.api = once(NO_ANSWER);
    a.transport.probe = () => ({ status: 401, body: '' });
    await a.auth.get('/v0.3/x', 'app1');
    const text = [...lines, ...errLines].join('\n');
    for (const secret of ['login-cookie', 'csrf-1', 'csrf-2', EMAIL, EMAIL_NORM, 'fake-password']) {
      assert.ok(!text.includes(secret), `leaked ${secret}`);
    }
    assert.ok(errLines.length > 0);
  });
});
