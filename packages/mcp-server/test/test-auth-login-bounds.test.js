import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AirtableAuth } from '../src/auth.js';
import { directLogin, setOptionalImporter } from '../src/direct-login.js';
import {
  setInjectedCredentials, clearInjectedCredentials, resetStoredCredentialsForTest,
  isStoredCredentialsStale, STORED_REREAD_INTERVAL_MS,
} from '../src/daemon/cred-store.js';
import { manageDaemon } from '../src/daemon/manage.js';
import { GUARD_ERROR_CODES } from '../src/login-guard.js';
import { readLoginBudgetState } from '../src/login-budget.js';
import { challengeAdvice } from '../src/challenge-advice.js';
import { keepEventLoopAlive } from './keep-alive.js';

// A developer's shell must not be able to switch the saved-session cache on under a single-file run.
delete process.env.AIRTABLE_SESSION_CACHE;

keepEventLoopAlive();

/**
 * Bounded automatic re-authentication (task F).
 *
 * The thing under test is the number of password-bearing requests Airtable sees.
 * Every test therefore drives the REAL directLogin over a fake Airtable (an
 * injected impit-shaped client that counts POST /auth/login/) and the REAL
 * AirtableAuth._apiCall, with an injected clock instead of sleeping. Nothing here
 * touches the network or ~/.airtable-user-mcp. Credentials are fake.
 */

const GOOD = { email: 'user@example.test', password: 'right-fake-password' };
const WRONG = { email: 'user@example.test', password: 'not-a-real-password' };
const SECOND = 1000;
const MINUTE = 60 * SECOND;

function clock(start = 1_700_000_000_000) {
  const c = { t: start, now: () => c.t, advance(ms) { c.t += ms; } };
  return c;
}

// ─── fakes ───────────────────────────────────────────────────

function response({ status = 200, body = '', location = null, setCookies = [] } = {}) {
  return {
    status,
    headers: {
      getSetCookie: () => setCookies,
      get: (name) => {
        const n = String(name).toLowerCase();
        if (n === 'set-cookie') return setCookies;
        if (n === 'location') return location;
        return null;
      },
    },
    text: async () => body,
  };
}

const LOGIN_PAGE = '<html><script>{"csrfToken":"CSRF-LOGIN"}</script></html>';
const AUTHED_HOME = '<html><script>{"csrfToken":"CSRF-HOME","sessionUserId":"usrFAKE0000000000"}</script></html>';

/**
 * A fake Airtable login. `passwordReply` (when set) decides what POST /auth/login/
 * answers — a descriptor for response(), a function (call, form) => descriptor, or
 * a function that throws to simulate a transport failure. Otherwise the right
 * password logs in and anything else is rejected the way Airtable rejects it.
 */
function makeAirtable(c) {
  const f = {
    requests: [],
    passwordPosts: [],     // { at, password }, one per POST /auth/login/
    passwordReply: null,
    typeBody: JSON.stringify({ loginType: 'password' }),
    homeBody: AUTHED_HOME,
    verifyReply: null,     // POST /auth/verify2faCode; default = accept the code and set the session cookie
    async fetch(url, options) {
      const { pathname } = new URL(url);
      f.requests.push(`${options.method} ${pathname}`);
      switch (pathname) {
        case '/login':
          return response({ body: LOGIN_PAGE, setCookies: ['brw=BRW; Path=/'] });
        case '/auth/getLoginTypeForEmail':
          return response({ body: f.typeBody });
        case '/auth/login/': {
          const form = new URLSearchParams(options.body);
          const post = { at: c.t, password: form.get('password') };
          f.passwordPosts.push(post);
          if (f.passwordReply) {
            const reply = typeof f.passwordReply === 'function' ? f.passwordReply(post, form) : f.passwordReply;
            return response(reply);
          }
          if (post.password === GOOD.password) {
            return response({
              status: 302,
              location: '/',
              setCookies: [`__Host-airtable-session=SESSION-${f.passwordPosts.length}; Path=/`],
            });
          }
          return response({ status: 200, body: '<html>Incorrect email or password</html>' });
        }
        case '/auth/verify2faCode':
          return response(f.verifyReply ?? { status: 302, location: '/', setCookies: ['__Host-airtable-session=SESSION-2FA; Path=/'] });
        case '/':
          return response({ body: f.homeBody });
        default:
          throw new Error(`fake Airtable: unexpected ${options.method} ${pathname}`);
      }
    },
  };
  return f;
}

function fakeTransport() {
  return {
    calls: [],
    next: null,
    async request(req) {
      this.calls.push(req);
      const r = typeof this.next === 'function' ? this.next(req, this.calls.length) : this.next;
      return r || { status: 200, body: '{}' };
    },
  };
}

// ─── environment ─────────────────────────────────────────────

const ENV_KEYS = [
  'AIRTABLE_AUTH_MODE', 'AIRTABLE_EMAIL', 'AIRTABLE_PASSWORD', 'AIRTABLE_TOTP_SECRET',
  'AIRTABLE_USER_MCP_HOME', 'AIRTABLE_HTTP_CLIENT', 'AIRTABLE_SESSION_DEAD_AFTER', 'AIRTABLE_COOKIE', 'AIRTABLE_CSRF',
];
let savedEnv;
let tmpHome;
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'at-login-bounds-'));
  process.env.AIRTABLE_USER_MCP_HOME = tmpHome; // no login.json can be picked up from the real home
  process.env.AIRTABLE_AUTH_MODE = 'direct-login';
  clearInjectedCredentials();
  resetStoredCredentialsForTest({ read: async () => null }); // never the real secret store
});
afterEach(() => {
  resetStoredCredentialsForTest();
  setOptionalImporter(null);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  clearInjectedCredentials();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const push = (creds) => setInjectedCredentials({ authMode: 'direct-login', ...creds });

/** An AirtableAuth in direct-login mode over a fake Airtable and a fake API transport. */
function setup({ c = clock(), airtable = makeAirtable(c), realOtp = false, scheduler } = {}) {
  const transport = fakeTransport();
  const auth = new AirtableAuth({
    now: c.now,
    ...(scheduler ? { scheduler } : {}),
    // The REAL directLogin, but over the fake Airtable. `realOtp` leaves TOTP generation to
    // the real otpauth package (to meet a malformed secret); otherwise a fixed code.
    directLogin: (args) => directLogin({
      ...args,
      impitFactory: () => airtable,
      ...(realOtp ? {} : { otpFactory: () => '123456' }),
    }),
  });
  auth._httpTransport = transport;
  auth._rlSleep = async () => {};
  return { c, airtable, transport, auth };
}

const call = (auth) => auth.get('/v0.3/getUserProperties', 'app1');
const outcome = (auth) => call(auth).then(() => null, (err) => err);

/** What the credential-push route does to the auth object (daemon/server.js). */
function repush(auth, creds) {
  push(creds);
  auth.isLoggedIn = false;
  auth._credentials = null;
  auth.csrfToken = null;
  auth.resetSessionHealth();
}

// ─── the fifty-calls scenario ────────────────────────────────

describe('wrong password: the number of password POSTs is bounded', () => {
  it('fifty calls, three seconds apart: 3 password POSTs at 0 s, 15 s and 135 s, then CREDENTIALS_REJECTED without any request', async () => {
    const { c, airtable, auth } = setup();
    push(WRONG);

    const errors = [];
    const started = c.t;
    for (let i = 0; i < 50; i++) {
      errors.push(await outcome(auth));
      c.advance(3 * SECOND);
    }

    // Exactly three password POSTs, spaced as the policy says: 15 s after the first
    // rejection, 2 minutes after the second.
    assert.equal(airtable.passwordPosts.length, 3);
    assert.deepEqual(airtable.passwordPosts.map((p) => (p.at - started) / SECOND), [0, 15, 135]);
    // Each attempt is the three-request flow up to the password POST, nothing after it.
    assert.equal(airtable.requests.length, 9);

    errors.forEach((err, i) => assert.ok(err, `call ${i + 1} must fail`));
    const codes = errors.map((e) => e.code);
    assert.equal(codes[0], 'DIRECT_LOGIN_BAD_CREDENTIALS');                       // t = 0
    for (let i = 1; i < 5; i++) assert.equal(codes[i], 'LOGIN_BACKOFF', `call ${i + 1}`);
    assert.equal(codes[5], 'DIRECT_LOGIN_BAD_CREDENTIALS');                       // t = 15
    for (let i = 6; i < 45; i++) assert.equal(codes[i], 'LOGIN_BACKOFF', `call ${i + 1}`);
    assert.equal(codes[45], 'DIRECT_LOGIN_BAD_CREDENTIALS');                      // t = 135
    for (let i = 46; i < 50; i++) assert.equal(codes[i], 'CREDENTIALS_REJECTED', `call ${i + 1}`);
  });

  it('fifty calls with three minutes between them: calls 1-3 send a password, calls 4-50 fail at once with CREDENTIALS_REJECTED and send nothing', async () => {
    const { c, airtable, auth } = setup();
    push(WRONG);

    const errors = [];
    for (let i = 0; i < 50; i++) {
      errors.push(await outcome(auth));
      c.advance(3 * MINUTE);
    }

    assert.equal(airtable.passwordPosts.length, 3, 'three password POSTs in total');
    assert.equal(airtable.requests.length, 9, 'and not one request after the third');
    assert.deepEqual(errors.slice(0, 3).map((e) => e.code), Array(3).fill('DIRECT_LOGIN_BAD_CREDENTIALS'));
    for (let i = 3; i < 50; i++) {
      assert.equal(errors[i].code, 'CREDENTIALS_REJECTED', `call ${i + 1}`);
      assert.match(errors[i].message, /^CREDENTIALS_REJECTED: Airtable rejected the saved credentials 3 times \(last: DIRECT_LOGIN_BAD_CREDENTIALS at /);
      assert.match(errors[i].message, /Do not retry: ask the user to check their Airtable email, password and 2FA secret, and to save them again in the Airtable Formula extension or with the airtable-user-mcp credentials command\.$/);
    }
  });

  it('fifty calls back to back: ONE password POST, the rest wait out the 15 s window', async () => {
    const { airtable, auth } = setup();
    push(WRONG);
    const errors = [];
    for (let i = 0; i < 50; i++) errors.push(await outcome(auth));
    assert.equal(airtable.passwordPosts.length, 1);
    assert.equal(errors[0].code, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    for (const e of errors.slice(1)) {
      assert.equal(e.code, 'LOGIN_BACKOFF');
      assert.match(e.message, /Next automatic attempt in 15 s; no request was sent now\.$/);
    }
  });

  it('re-pushing the SAME wrong credentials (what the editor does on every daemon start) buys no new attempts', async () => {
    const { c, airtable, auth } = setup();
    push(WRONG);
    for (let i = 0; i < 3; i++) { await outcome(auth); c.advance(3 * MINUTE); }
    assert.equal(airtable.passwordPosts.length, 3);

    repush(auth, WRONG);
    const err = await outcome(auth);
    assert.equal(err.code, 'CREDENTIALS_REJECTED');
    repush(auth, { ...WRONG });                      // and again, a fresh object
    assert.equal((await outcome(auth)).code, 'CREDENTIALS_REJECTED');
    assert.equal(airtable.passwordPosts.length, 3);
  });

  it('different credentials start with a clean slate and log in at once', async () => {
    const { c, airtable, auth } = setup();
    push(WRONG);
    for (let i = 0; i < 3; i++) { await outcome(auth); c.advance(3 * MINUTE); }
    assert.equal((await outcome(auth)).code, 'CREDENTIALS_REJECTED');

    repush(auth, GOOD);
    assert.equal(await outcome(auth), null, 'the call succeeds');
    assert.equal(airtable.passwordPosts.length, 4);
    assert.equal(airtable.passwordPosts[3].password, GOOD.password);
  });

  it('a different TOTP secret is a different credential set too', async () => {
    const { c, airtable, auth } = setup();
    push(WRONG);
    for (let i = 0; i < 3; i++) { await outcome(auth); c.advance(3 * MINUTE); }
    repush(auth, { ...WRONG, totpSecret: 'JBSWY3DPEHPK3PXP' });
    const err = await outcome(auth);
    assert.equal(err.code, 'DIRECT_LOGIN_BAD_CREDENTIALS', 'a new attempt was made');
    assert.equal(airtable.passwordPosts.length, 4);
  });

  it('resetSessionHealth() (the records job calls it on every sync) does not clear a latched guard', async () => {
    const { c, airtable, auth } = setup();
    push(WRONG);
    for (let i = 0; i < 3; i++) { await outcome(auth); c.advance(3 * MINUTE); }
    auth.resetSessionHealth();
    assert.equal((await outcome(auth)).code, 'CREDENTIALS_REJECTED');
    assert.equal(airtable.passwordPosts.length, 3);
  });

  it('missing credentials are not a login attempt: nothing is recorded and no request is sent', async () => {
    const { airtable, auth } = setup();
    for (let i = 0; i < 5; i++) {
      const err = await outcome(auth);
      assert.match(err.message, /^DIRECT_LOGIN_CREDENTIALS_MISSING/);
    }
    assert.equal(airtable.requests.length, 0);
    assert.equal(auth.getLoginGuardState().failures, 0);
  });
});

// ─── failures that must never latch ──────────────────────────

describe('transient failures retry on their own schedule and never latch', () => {
  for (const [label, reply, code] of [
    ['429', { status: 429 }, 'DIRECT_LOGIN_RATE_LIMITED'],
    ['503', { status: 503 }, 'DIRECT_LOGIN_UPSTREAM_ERROR'],
  ]) {
    it(`a ${label} on the password POST: 30 s, 2 min, 8 min, 30 min; the hour's budget stops the 6th; it recovers when Airtable does`, async () => {
      const { c, airtable, auth } = setup();
      push(GOOD);
      airtable.passwordReply = reply;
      const t0 = c.t;

      let err = await outcome(auth);
      assert.equal(err.code, code);
      assert.equal(err.loginFailureKind, 'transient');
      assert.equal(err.passwordSent, true);

      for (const wait of [30, 120, 480, 1800]) {
        err = await outcome(auth);
        assert.equal(err.code, 'LOGIN_BACKOFF');
        assert.match(err.message, new RegExp(`next automatic attempt in ${wait} s\\.$`));
        c.advance(wait * SECOND - 1);
        assert.equal((await outcome(auth)).code, 'LOGIN_BACKOFF', 'one millisecond early');
        c.advance(1);
        err = await outcome(auth);
        assert.equal(err.code, code, 'the window is over: a real attempt');
      }
      assert.equal(airtable.passwordPosts.length, 5);
      assert.deepEqual(airtable.passwordPosts.map((p) => (p.at - t0) / SECOND), [0, 30, 150, 630, 2430]);

      // The sixth would be allowed by the 30 minute schedule, but the budget says five per hour.
      err = await outcome(auth);
      assert.equal(err.code, 'LOGIN_BUDGET_EXHAUSTED');
      assert.equal(airtable.passwordPosts.length, 5);

      airtable.passwordReply = null;
      c.t = t0 + 60 * MINUTE;                       // the oldest failure leaves the window...
      assert.equal((await outcome(auth)).code, 'LOGIN_BACKOFF', '...but the 30 minute schedule is still running');
      c.t = t0 + 2430 * SECOND + 1800 * SECOND;      // ...and that ends here
      assert.equal(await outcome(auth), null, 'never latched, so it recovers');
      assert.equal(airtable.passwordPosts.length, 6);
    });
  }

  it('a network failure during the login is DIRECT_LOGIN_NETWORK with the real cause, and retries after 2 s', async () => {
    const { c, airtable, auth } = setup();
    push(GOOD);
    const realFetch = airtable.fetch;
    let down = true;
    airtable.fetch = async (url, options) => {
      if (down) {
        const err = new TypeError('fetch failed');
        err.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' });
        throw err;
      }
      return realFetch(url, options);
    };

    const err = await outcome(auth);
    assert.equal(err.code, 'DIRECT_LOGIN_NETWORK');
    assert.equal(err.loginFailureKind, 'transient');
    assert.match(err.message, /^DIRECT_LOGIN_NETWORK: could not reach Airtable to log in \(fetch failed — ECONNREFUSED: connect ECONNREFUSED/);
    assert.doesNotMatch(err.message, new RegExp(GOOD.password));

    assert.equal((await outcome(auth)).code, 'LOGIN_BACKOFF');
    down = false;
    c.advance(2 * SECOND);
    assert.equal(await outcome(auth), null);
    assert.equal(airtable.passwordPosts.length, 1, 'the network failure never reached the password POST');
  });

  it('session expiry (401) followed by a transient login failure: LOGIN_BACKOFF, then a later call logs in and succeeds', async () => {
    const { c, airtable, transport, auth } = setup();
    push(GOOD);
    assert.equal(await outcome(auth), null, 'first call logs in');
    assert.equal(airtable.passwordPosts.length, 1);

    // The session expires. Airtable answers 401 to the old cookie and 503 to the login.
    transport.next = (req) => (/SESSION-1(;|$)/.test(req.headers.Cookie || '') ? { status: 401, body: '' } : { status: 200, body: '{}' });
    airtable.passwordReply = { status: 503 };

    let err = await outcome(auth);
    assert.equal(err.code, 'DIRECT_LOGIN_UPSTREAM_ERROR', 'the classified failure reaches the caller, not buried in SESSION_INVALID');
    assert.equal(airtable.passwordPosts.length, 2);

    err = await outcome(auth);
    assert.equal(err.code, 'LOGIN_BACKOFF');
    assert.equal(airtable.passwordPosts.length, 2, 'no request was sent for the refused attempt');

    airtable.passwordReply = null;
    c.advance(30 * SECOND);
    assert.equal(await outcome(auth), null, 'after the window: login, then the call succeeds');
    assert.equal(airtable.passwordPosts.length, 3);
    assert.equal(auth.getLoginGuardState().state, 'ok');
  });
});

describe('a challenge waits out its cooldown', () => {
  it('403 on the password POST: DIRECT_LOGIN_CHALLENGED, then LOGIN_CHALLENGED with no request until 15 minutes have passed', async () => {
    const { c, airtable, auth } = setup();
    push(GOOD);
    airtable.passwordReply = { status: 403, body: 'forbidden' };

    let err = await outcome(auth);
    assert.equal(err.code, 'DIRECT_LOGIN_CHALLENGED');
    assert.equal(err.loginFailureKind, 'challenged');
    assert.equal(
      err.message,
      "DIRECT_LOGIN_CHALLENGED: Airtable's bot protection answered the login request (status 403) instead of the application. " +
      challengeAdvice('fetch'),
    );
    assert.doesNotMatch(err.message, /retry/i);
    const before = airtable.requests.length;
    const retryAt = new Date(c.t + 15 * MINUTE).toISOString();

    for (let i = 0; i < 20; i++) {
      c.advance(30 * SECOND);
      err = await outcome(auth);
      assert.equal(err.code, 'LOGIN_CHALLENGED');
      assert.ok(err.message.includes(`Next automatic attempt after ${retryAt};`));
    }
    assert.equal(airtable.requests.length, before, 'ten minutes of calls, zero requests');

    c.advance(5 * MINUTE); // now 15 min after the challenge
    err = await outcome(auth);
    assert.equal(err.code, 'DIRECT_LOGIN_CHALLENGED', 'a real attempt again');
    assert.equal(airtable.passwordPosts.length, 2);
    // Second consecutive challenge: the cooldown doubled.
    c.advance(29 * MINUTE);
    assert.equal((await outcome(auth)).code, 'LOGIN_CHALLENGED');
    c.advance(MINUTE);
    airtable.passwordReply = null;
    assert.equal(await outcome(auth), null);
  });

  it('a challenge on GET /login (no password sent) is waited out by a NEW process over the same config dir: no request, the hourly count stays 0', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    const realFetch = airtable.fetch.bind(airtable);
    let challenge = true;
    airtable.fetch = async (url, options) => {
      if (challenge && new URL(url).pathname === '/login') {
        airtable.requests.push(`${options.method} /login`);
        return response({ status: 403, body: '<html><h1>Verify it’s you</h1><div id="px-captcha"></div></html>' });
      }
      return realFetch(url, options);
    };
    const first = setup({ c, airtable });
    push(GOOD);
    const err = await outcome(first.auth);
    assert.equal(err.code, 'DIRECT_LOGIN_NO_CSRF');
    assert.equal(err.loginFailureKind, 'challenged');
    assert.deepEqual(airtable.requests, ['GET /login']);
    assert.equal(airtable.passwordPosts.length, 0);

    // The daemon is restarted: a new AirtableAuth (empty memory) on the same config dir.
    const second = setup({ c, airtable });
    c.advance(MINUTE);
    const refused = await outcome(second.auth);
    assert.equal(refused.code, 'LOGIN_BACKOFF');
    assert.match(refused.message, /bot protection challenged/);
    assert.ok(refused.message.includes(new Date(1_700_000_000_000 + 15 * MINUTE).toISOString()));
    assert.match(refused.message, /no request was sent now/);
    assert.deepEqual(airtable.requests, ['GET /login'], 'the restarted process sent nothing to /login');
    const shown = readLoginBudgetState({ configDir: tmpHome, now: c.now });
    assert.equal(shown.recentFailures, 0);
    assert.equal(shown.notBeforeKind, 'challenged');
    assert.equal(shown.notBefore, new Date(1_700_000_000_000 + 15 * MINUTE).toISOString());

    // After the wait a real attempt is made again (and works once the challenge is gone).
    challenge = false;
    c.advance(14 * MINUTE);
    assert.equal(await outcome(second.auth), null);
  });

  it('a challenge BODY on the password POST is a challenge too (status 200)', async () => {
    const { airtable, auth } = setup();
    push(GOOD);
    airtable.passwordReply = { status: 200, body: '<html>Verify it’s you <script>window._pxAppId="PX"</script></html>' };
    assert.equal((await outcome(auth)).code, 'DIRECT_LOGIN_CHALLENGED');
    assert.equal((await outcome(auth)).code, 'LOGIN_CHALLENGED');
  });

  it('a page that merely loads the protection script (_pxAppId) is an ordinary rejection, not a challenge', async () => {
    const { airtable, auth } = setup();
    push(WRONG);
    airtable.passwordReply = { status: 200, body: '<html><script>window._pxAppId="PX"</script>Incorrect email or password</html>' };
    assert.equal((await outcome(auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    assert.equal((await outcome(auth)).code, 'LOGIN_BACKOFF', 'the rejected schedule, not the 15 minute challenge cooldown');
  });
});

// ─── classification (F1) ─────────────────────────────────────

describe('directLogin classifies what it got back', () => {
  /** Run the real flow against a scripted POST /auth/login/ and return the error. */
  async function loginWith(reply, { totp = false } = {}) {
    const c = clock();
    const airtable = makeAirtable(c);
    airtable.passwordReply = reply;
    return directLogin({
      credentials: { ...WRONG, totpSecret: totp ? 'JBSWY3DPEHPK3PXP' : null },
      impitFactory: () => airtable,
      otpFactory: () => '123456',
    }).then(() => null, (err) => err);
  }

  const table = [
    ['429', { status: 429 }, 'DIRECT_LOGIN_RATE_LIMITED', 'transient', 'DIRECT_LOGIN_RATE_LIMITED: Airtable rate-limited the login request (status 429).'],
    ['500', { status: 500 }, 'DIRECT_LOGIN_UPSTREAM_ERROR', 'transient', 'DIRECT_LOGIN_UPSTREAM_ERROR: Airtable answered the login request with a server error (status 500).'],
    ['503', { status: 503 }, 'DIRECT_LOGIN_UPSTREAM_ERROR', 'transient', 'DIRECT_LOGIN_UPSTREAM_ERROR: Airtable answered the login request with a server error (status 503).'],
    ['403', { status: 403 }, 'DIRECT_LOGIN_CHALLENGED', 'challenged', null],
    ['a 403 with an empty body', { status: 403, body: '' }, 'DIRECT_LOGIN_CHALLENGED', 'challenged', null],
    ['a "Verify it’s you" page', { status: 200, body: '<h1>Verify it’s you</h1>' }, 'DIRECT_LOGIN_CHALLENGED', 'challenged', null],
    ['a "Verify it\'s you" page (ASCII apostrophe)', { status: 200, body: "<h1>Verify it's you</h1>" }, 'DIRECT_LOGIN_CHALLENGED', 'challenged', null],
    ['a px-captcha page on a 200', { status: 200, body: '<div id="px-captcha"></div>' }, 'DIRECT_LOGIN_CHALLENGED', 'challenged', null],
    ['a captcha body on a 400', { status: 400, body: 'px-captcha' }, 'DIRECT_LOGIN_CHALLENGED', 'challenged', null],
    // _pxAppId is the id of the protection script and sits on ordinary pages: alone it proves nothing.
    ['a 200 page with only _pxAppId', { status: 200, body: '<html><script>window._pxAppId="PX123"</script>Incorrect password</html>' }, 'DIRECT_LOGIN_BAD_CREDENTIALS', 'rejected', 'DIRECT_LOGIN_BAD_CREDENTIALS: email/password rejected (status 200)'],
    ['a 200 without a redirect', { status: 200, body: '<html>Incorrect</html>' }, 'DIRECT_LOGIN_BAD_CREDENTIALS', 'rejected', 'DIRECT_LOGIN_BAD_CREDENTIALS: email/password rejected (status 200)'],
    ['a 401', { status: 401 }, 'DIRECT_LOGIN_BAD_CREDENTIALS', 'rejected', 'DIRECT_LOGIN_BAD_CREDENTIALS: email/password rejected (status 401)'],
    ['a redirect back to /login', { status: 302, location: '/login?error=1' }, 'DIRECT_LOGIN_BAD_CREDENTIALS', 'rejected', 'DIRECT_LOGIN_BAD_CREDENTIALS: email/password rejected (status 302)'],
  ];
  for (const [label, reply, code, kind, message] of table) {
    it(`password POST answered with ${label} -> ${code} (${kind})`, async () => {
      const err = await loginWith(reply);
      assert.equal(err.code, code);
      assert.equal(err.loginFailureKind, kind);
      assert.ok(err.message.startsWith(`${code}: `));
      if (message) assert.equal(err.message, message);
      assert.doesNotMatch(err.message, new RegExp(WRONG.password), 'no password in a message');
    });
  }

  it('the 2FA POST is classified the same way (429 / 5xx / 403 / challenge body), and a plain refusal is DIRECT_LOGIN_2FA_REJECTED', async () => {
    const twoFa = { status: 302, location: '/2fa/tfaFAKE1' };
    for (const [verifyReply, code, kind] of [
      [{ status: 429 }, 'DIRECT_LOGIN_RATE_LIMITED', 'transient'],
      [{ status: 502 }, 'DIRECT_LOGIN_UPSTREAM_ERROR', 'transient'],
      [{ status: 403 }, 'DIRECT_LOGIN_CHALLENGED', 'challenged'],
      [{ status: 200, body: 'Verify it’s you' }, 'DIRECT_LOGIN_CHALLENGED', 'challenged'],
      [{ status: 200, body: '<div id="px-captcha"></div>' }, 'DIRECT_LOGIN_CHALLENGED', 'challenged'],
      [{ status: 200, body: 'Invalid two-factor code' }, 'DIRECT_LOGIN_2FA_REJECTED', 'rejected'],
      [{ status: 200, body: '<script>window._pxAppId="PX123"</script>Invalid two-factor code' }, 'DIRECT_LOGIN_2FA_REJECTED', 'rejected'],
    ]) {
      const c = clock();
      const airtable = makeAirtable(c);
      airtable.passwordReply = twoFa;
      const base = airtable.fetch;
      airtable.fetch = async (url, options) => (new URL(url).pathname === '/auth/verify2faCode'
        ? response(verifyReply)
        : base(url, options));
      const err = await directLogin({
        credentials: { ...WRONG, totpSecret: 'JBSWY3DPEHPK3PXP' },
        impitFactory: () => airtable,
        otpFactory: () => '123456',
      }).then(() => null, (e) => e);
      assert.equal(err.code, code);
      assert.equal(err.loginFailureKind, kind);
    }
  });

  it('a request that throws is DIRECT_LOGIN_NETWORK carrying the unwrapped cause, whichever request it is', async () => {
    for (const failing of ['/login', '/auth/getLoginTypeForEmail', '/auth/login/']) {
      const c = clock();
      const airtable = makeAirtable(c);
      const base = airtable.fetch;
      airtable.fetch = async (url, options) => {
        if (new URL(url).pathname === failing) {
          const err = new TypeError('fetch failed');
          err.cause = Object.assign(new Error('getaddrinfo ENOTFOUND airtable.com'), { code: 'ENOTFOUND' });
          throw err;
        }
        return base(url, options);
      };
      const err = await directLogin({ credentials: WRONG, impitFactory: () => airtable }).then(() => null, (e) => e);
      assert.equal(err.code, 'DIRECT_LOGIN_NETWORK', failing);
      assert.equal(err.loginFailureKind, 'transient');
      assert.match(err.message, /ENOTFOUND: getaddrinfo ENOTFOUND airtable\.com/);
    }
  });

  it('a login that never answered the password POST sent no password', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    const base = airtable.fetch;
    airtable.fetch = async (url, options) => {
      if (new URL(url).pathname === '/login') throw new TypeError('fetch failed');
      return base(url, options);
    };
    await directLogin({ credentials: WRONG, impitFactory: () => airtable }).catch(() => {});
    assert.equal(airtable.passwordPosts.length, 0);
  });

  it('GET /login: a bot challenge is "challenged", any other missing csrf is "transient"', async () => {
    for (const [body, kind, pattern] of [
      ['<html>px-captcha Verify it’s you</html>', 'challenged', /PerimeterX/],
      ['<html>no token here</html>', 'transient', /Airtable may have changed the login page/],
    ]) {
      const airtable = { fetch: async () => response({ body }) };
      const err = await directLogin({ credentials: WRONG, impitFactory: () => airtable }).then(() => null, (e) => e);
      assert.equal(err.code, 'DIRECT_LOGIN_NO_CSRF');
      assert.equal(err.loginFailureKind, kind);
      assert.match(err.message, pattern);
    }
  });

  it('passwordSent: true for every failure at or after the password POST (a network error ON the POST included), false before it', async () => {
    const run = async (mutate, opts = {}) => {
      const c = clock();
      const airtable = makeAirtable(c);
      mutate?.(airtable);
      return directLogin({
        credentials: { ...WRONG, totpSecret: opts.totp ?? null },
        impitFactory: () => airtable,
        otpFactory: () => '123456',
      }).then(() => null, (e) => e);
    };
    const after = [
      ['a rejected password', (a) => {}],
      ['a 429', (a) => { a.passwordReply = { status: 429 }; }],
      ['a 503', (a) => { a.passwordReply = { status: 503 }; }],
      ['a 403', (a) => { a.passwordReply = { status: 403 }; }],
      ['2FA without a secret', (a) => { a.passwordReply = { status: 302, location: '/2fa/tfaX' }; }],
      ['no session cookie', (a) => { a.passwordReply = { status: 302, location: '/' }; }],
      ['a network error on the password POST itself', (a) => {
        const base = a.fetch;
        a.fetch = async (url, o) => { if (new URL(url).pathname === '/auth/login/') { a.passwordPosts.push({ at: 0 }); throw new TypeError('fetch failed'); } return base(url, o); };
      }],
    ];
    for (const [label, mutate] of after) {
      const err = await run(mutate);
      assert.ok(err, label);
      assert.equal(err.passwordSent, true, label);
    }
    const twoFa = await run((a) => {
      a.passwordReply = { status: 302, location: '/2fa/tfaX' };
      a.verifyReply = { status: 429 };
    }, { totp: 'JBSWY3DPEHPK3PXP' });
    assert.equal(twoFa.code, 'DIRECT_LOGIN_RATE_LIMITED');
    assert.equal(twoFa.passwordSent, true, 'a failing 2FA POST comes after the password POST');

    const before = [
      ['SSO', (a) => { a.typeBody = '{"loginType":"sso"}'; }],
      ['no csrf on GET /login', (a) => { const b = a.fetch; a.fetch = async (u, o) => (new URL(u).pathname === '/login' ? response({ body: '<html>x</html>' }) : b(u, o)); }],
      ['a network error on GET /login', (a) => { const b = a.fetch; a.fetch = async (u, o) => { if (new URL(u).pathname === '/login') throw new TypeError('fetch failed'); return b(u, o); }; }],
      ['a network error on getLoginTypeForEmail', (a) => { const b = a.fetch; a.fetch = async (u, o) => { if (new URL(u).pathname === '/auth/getLoginTypeForEmail') throw new TypeError('fetch failed'); return b(u, o); }; }],
    ];
    for (const [label, mutate] of before) {
      const err = await run(mutate);
      assert.ok(err, label);
      assert.equal(err.passwordSent, false, label);
    }
    const badSecret = await directLogin({
      credentials: { ...WRONG, totpSecret: 'JBSWY3DPEHPK3PX1' },
      impitFactory: () => makeAirtable(clock()),
    }).then(() => null, (e) => e);
    assert.equal(badSecret.code, 'DIRECT_LOGIN_TOTP_SECRET_INVALID');
    assert.equal(badSecret.passwordSent, false);
  });

  it('kinds of the failures that need the account or the mode to change: SSO and 2FA-without-secret are "blocked"; no session cookie and unverified are "rejected"', async () => {
    const cases = [];

    let airtable = makeAirtable(clock());
    airtable.typeBody = '{"loginType":"sso"}';
    cases.push([await directLogin({ credentials: WRONG, impitFactory: () => airtable }).then(() => null, (e) => e), 'DIRECT_LOGIN_SSO_UNSUPPORTED', 'blocked']);

    airtable = makeAirtable(clock());
    airtable.passwordReply = { status: 302, location: '/2fa/tfaFAKE1' };
    cases.push([await directLogin({ credentials: WRONG, impitFactory: () => airtable }).then(() => null, (e) => e), 'DIRECT_LOGIN_2FA_REQUIRED', 'blocked']);

    airtable = makeAirtable(clock());
    airtable.passwordReply = { status: 302, location: '/' }; // redirect, but no session cookie
    cases.push([await directLogin({ credentials: WRONG, impitFactory: () => airtable }).then(() => null, (e) => e), 'DIRECT_LOGIN_NO_SESSION', 'rejected']);

    airtable = makeAirtable(clock());
    airtable.passwordReply = { status: 302, location: '/', setCookies: ['__Host-airtable-session=S; Path=/'] };
    airtable.homeBody = '<html>{"csrfToken":"X","sessionUserId":null}</html>';
    cases.push([await directLogin({ credentials: GOOD, impitFactory: () => airtable }).then(() => null, (e) => e), 'DIRECT_LOGIN_UNVERIFIED', 'rejected']);

    for (const [err, code, kind] of cases) {
      assert.ok(err, code);
      assert.equal(err.code, code);
      assert.equal(err.loginFailureKind, kind, code);
    }
  });
});

// ─── failures after the password was sent are bounded too ────

describe('a failure that cannot fix itself sends the password once, not once per call', () => {
  it('2FA account without a TOTP secret: fifty calls, exactly ONE password POST; adding the secret is a new credential set and is tried', async () => {
    const { airtable, auth } = setup();
    push(GOOD);
    airtable.passwordReply = { status: 302, location: '/2fa/tfaFAKE1' };

    const errors = [];
    for (let i = 0; i < 50; i++) errors.push(await outcome(auth));

    assert.equal(airtable.passwordPosts.length, 1, 'ONE password POST for fifty calls');
    assert.equal(airtable.requests.length, 3, 'GET /login, getLoginTypeForEmail, the password POST; nothing after');
    assert.equal(errors[0].code, 'DIRECT_LOGIN_2FA_REQUIRED', 'the call that hits it gets the original error');
    assert.equal(errors[0].message, 'DIRECT_LOGIN_2FA_REQUIRED: set AIRTABLE_TOTP_SECRET (base32) for this account');
    for (const e of errors.slice(1)) {
      assert.equal(e.code, 'LOGIN_BLOCKED');
      assert.match(e.message, /^LOGIN_BLOCKED: no further Airtable login attempts will be made with the saved credentials \(DIRECT_LOGIN_2FA_REQUIRED at \d{4}-/);
      assert.match(e.message, /: DIRECT_LOGIN_2FA_REQUIRED: set AIRTABLE_TOTP_SECRET \(base32\) for this account\. Do not retry: ask the user to fix that and save the credentials again\.$/);
    }
    assert.equal(auth.getLoginGuardState().state, 'blocked');

    // The same email and password again (the editor re-pushes on every start): still blocked.
    repush(auth, GOOD);
    assert.equal((await outcome(auth)).code, 'LOGIN_BLOCKED');
    assert.equal(airtable.passwordPosts.length, 1);

    // The TOTP secret is part of the key: adding it lifts the block at once.
    repush(auth, { ...GOOD, totpSecret: 'JBSWY3DPEHPK3PXP' });
    assert.equal(await outcome(auth), null, 'the login with the secret completes');
    assert.equal(airtable.passwordPosts.length, 2);
    assert.equal(airtable.requests.at(-1), 'GET /');
    assert.ok(airtable.requests.includes('POST /auth/verify2faCode'));
  });

  it('SSO account: one getLoginTypeForEmail round, then nothing, and never a password POST', async () => {
    const { airtable, auth } = setup();
    push(GOOD);
    airtable.typeBody = '{"loginType":"sso"}';

    const errors = [];
    for (let i = 0; i < 50; i++) errors.push(await outcome(auth));

    assert.equal(airtable.passwordPosts.length, 0);
    assert.deepEqual(airtable.requests, ['GET /login', 'POST /auth/getLoginTypeForEmail']);
    assert.equal(errors[0].code, 'DIRECT_LOGIN_SSO_UNSUPPORTED');
    for (const e of errors.slice(1)) assert.equal(e.code, 'LOGIN_BLOCKED');
  });

  for (const [code, reply, home, perAttempt] of [
    ['DIRECT_LOGIN_NO_SESSION', { status: 302, location: '/' }, null, 3],
    ['DIRECT_LOGIN_UNVERIFIED', { status: 302, location: '/', setCookies: ['__Host-airtable-session=S; Path=/'] }, '<html>{"csrfToken":"X","sessionUserId":null}</html>', 4],
  ]) {
    it(`${code}: three spaced attempts (0 s, 15 s, 135 s), then CREDENTIALS_REJECTED without a request`, async () => {
      const { c, airtable, auth } = setup();
      push(GOOD);
      airtable.passwordReply = reply;
      if (home) airtable.homeBody = home;

      const started = c.t;
      const errors = [];
      for (let i = 0; i < 50; i++) { errors.push(await outcome(auth)); c.advance(3 * SECOND); }

      assert.deepEqual(airtable.passwordPosts.map((p) => (p.at - started) / SECOND), [0, 15, 135]);
      const attempted = errors.filter((e) => e.code === code);
      assert.equal(attempted.length, 3);
      const rejected = errors.filter((e) => e.code === 'CREDENTIALS_REJECTED');
      assert.equal(rejected.length, 4);
      assert.match(rejected[0].message, new RegExp(`last: ${code} at `));
      assert.equal(airtable.requests.length, 3 * perAttempt, 'no request at all for the refused calls');
    });
  }
});

// ─── the breaker heals itself (F4) ───────────────────────────

describe('dead-session breaker: automatic probe after a cooldown', () => {
  function breakerSetup(mode = 'direct-login') {
    process.env.AIRTABLE_AUTH_MODE = mode;
    const c = clock();
    const auth = new AirtableAuth({ now: c.now });
    auth._sessionDeadAfter = 3;
    auth._rlSleep = async () => {};
    auth.ensureLoggedIn = async () => {};
    const raw = { calls: 0, recovers: 0, reply: () => ({ status: 401, body: '' }) };
    auth._recoverSession = async () => { raw.recovers++; };
    auth._credentials = { cookieHeader: 'c=1', csrfToken: 'z' };
    auth.isLoggedIn = true;
    auth._rawApiCall = async () => { raw.calls++; return raw.reply(); };
    return { c, auth, raw };
  }
  const iso = (ms) => new Date(ms).toISOString();

  async function latch({ c, auth, raw }) {
    raw.reply = () => ({ status: 401, body: '' });
    const err = await outcome(auth);
    assert.match(err.message, /^SESSION_INVALID: 3 consecutive auth failures/);
    assert.equal(auth.isSessionDead(), true);
    return err;
  }

  it('latching records the time: the message and getBreakerRetryAt() name the retry five minutes ahead', async () => {
    const s = breakerSetup();
    const at = s.c.t;
    const err = await latch(s);
    assert.ok(err.message.includes(` An automatic retry will be attempted after ${iso(at + 5 * MINUTE)}.`));
    assert.equal(s.auth.getBreakerRetryAt(), iso(at + 5 * MINUTE));
  });

  it('before the cooldown every call throws without a request and says when the retry is', async () => {
    const s = breakerSetup();
    const at = s.c.t;
    await latch(s);
    const calls = s.raw.calls;
    for (const wait of [0, MINUTE, 4 * MINUTE + 59 * SECOND]) {
      s.c.t = at + wait;
      const err = await outcome(s.auth);
      assert.equal(
        err.message,
        'SESSION_INVALID: Airtable rejected repeated requests even after re-authentication — the login has expired or been blocked. ' +
        'Re-enter the credentials in the Airtable Formula extension or with the airtable-user-mcp credentials command and retry. ' +
        `An automatic retry will be attempted after ${iso(at + 5 * MINUTE)}.`,
      );
    }
    assert.equal(s.raw.calls, calls, 'no request was sent');
  });

  it('the first call after the cooldown is sent as a probe; a 2xx clears the breaker and the streak', async () => {
    const s = breakerSetup();
    const at = s.c.t;
    await latch(s);
    s.c.t = at + 5 * MINUTE;
    s.raw.reply = () => ({ status: 200, body: '{}' });
    const before = s.raw.calls;
    assert.equal(await outcome(s.auth), null);
    assert.equal(s.raw.calls, before + 1);
    assert.equal(s.auth.isSessionDead(), false);
    assert.equal(s.auth._recoveryStreak, 0);
    assert.equal(s.auth.getBreakerRetryAt(), null);
    assert.equal(s.auth.getLastTrip(), null);

    // Healthy again: a later failure needs the full threshold, and the cooldown starts over at 5 minutes.
    s.raw.reply = () => ({ status: 401, body: '' });
    const err = await outcome(s.auth);
    assert.ok(err.message.includes(`after ${iso(s.c.t + 5 * MINUTE)}.`));
  });

  it('a failed probe makes ONE re-login and ONE retry, then re-latches (two requests, not eight) with a doubled cooldown: 10, 20, 30, 30 minutes', async () => {
    const s = breakerSetup();
    await latch(s);
    let expectedWait = 5;
    for (const next of [10, 20, 30, 30]) {
      s.c.t = Date.parse(s.auth.getBreakerRetryAt());   // the moment the cooldown ends
      const before = s.raw.calls;
      const recovers = s.raw.recovers;
      const err = await outcome(s.auth);
      assert.equal(s.raw.calls, before + 2, 'the probe, then exactly one retry after its re-login');
      assert.equal(s.raw.recovers, recovers + 1, 'exactly one re-login');
      assert.match(err.message, /^SESSION_INVALID: /);
      assert.equal(s.auth.isSessionDead(), true);
      assert.equal(s.auth.getBreakerRetryAt(), iso(s.c.t + next * MINUTE), `next cooldown ${next} min after a ${expectedWait} min one`);
      assert.ok(err.message.includes(`after ${iso(s.c.t + next * MINUTE)}.`));
      // and it is refused again until then
      s.c.t += next * MINUTE - 1;
      const refused = s.raw.calls;
      assert.match((await outcome(s.auth)).message, /^SESSION_INVALID: /);
      assert.equal(s.raw.calls, refused);
      expectedWait = next;
    }
  });

  it('a probe that fails without a request (the login is refused) re-latches too', async () => {
    const s = breakerSetup();
    await latch(s);
    s.c.t = Date.parse(s.auth.getBreakerRetryAt());
    s.auth.ensureLoggedIn = async () => { throw Object.assign(new Error('CREDENTIALS_REJECTED: x'), { code: 'CREDENTIALS_REJECTED' }); };
    const err = await outcome(s.auth);
    assert.equal(err.code, 'CREDENTIALS_REJECTED');
    assert.equal(s.auth.isSessionDead(), true);
    assert.equal(s.auth.getBreakerRetryAt(), iso(s.c.t + 10 * MINUTE));
  });

  it('a probe answered with anything but 401, 403, 429, a 5xx or no answer proves the session usable: a 404 clears the breaker', async () => {
    const s = breakerSetup();
    await latch(s);
    s.c.t = Date.parse(s.auth.getBreakerRetryAt());
    s.raw.reply = () => ({ status: 404, body: 'not found' });
    assert.equal(await outcome(s.auth), null, 'the 404 is returned to the caller like any other answer');
    assert.equal(s.auth.isSessionDead(), false);
    assert.equal(s.auth.getBreakerRetryAt(), null);
    assert.equal(s.auth._recoveryStreak, 0);
  });

  for (const [label, reply] of [
    ['503', () => ({ status: 503, body: 'unavailable' })],
    ['500', () => ({ status: 500, body: 'boom' })],
    ['401', () => ({ status: 401, body: '' })],
    ['403', () => ({ status: 403, body: '' })],
    ['429', () => ({ status: 429, body: '' })],
    ['no answer (status 0)', () => ({ status: 0, body: '', error: 'fetch failed' })],
  ]) {
    it(`a probe answered with ${label} re-latches the breaker with the doubled cooldown`, async () => {
      const s = breakerSetup();
      await latch(s);
      s.c.t = Date.parse(s.auth.getBreakerRetryAt());
      s.raw.reply = reply;
      await outcome(s.auth);
      assert.equal(s.auth.isSessionDead(), true);
      assert.equal(s.auth.getBreakerRetryAt(), iso(s.c.t + 10 * MINUTE));
    });
  }

  it('only one probe at a time: a call arriving while the probe is in flight is refused, and sends nothing', async () => {
    const s = breakerSetup();
    await latch(s);
    s.c.t = Date.parse(s.auth.getBreakerRetryAt());

    let release;
    const gate = new Promise((r) => { release = r; });
    s.raw.reply = null;
    s.auth._rawApiCall = async () => { s.raw.calls++; await gate; return { status: 401, body: '' }; };

    const before = s.raw.calls;
    const recoversBefore = s.raw.recovers;
    const probe = outcome(s.auth);
    const second = outcome(s.auth);
    await new Promise((r) => setImmediate(r));
    assert.equal(s.raw.calls, before + 1, 'only the probe is on the wire while it is in flight');
    assert.equal(s.raw.recovers, recoversBefore, 'and it has not been to re-login yet');
    release();
    const [probeErr, secondErr] = await Promise.all([probe, second]);
    assert.match(probeErr.message, /^SESSION_INVALID/);
    assert.match(secondErr.message, /^SESSION_INVALID: Airtable rejected repeated requests/);
    assert.ok(secondErr.message.includes('An automatic retry will be attempted after'));
    assert.equal(s.raw.calls, before + 2, 'the probe and its one retry; the second call sent nothing');
  });

  it('_breakerProbing refuses a call that is NOT serialised behind the probe (fails without the flag)', async () => {
    // The scheduler normally queues calls, so the flag is only reachable around it (a nested
    // slot, a custom scheduler). While the probe runs the breaker is un-latched, so without a
    // check on the flag itself a second call would simply walk through.
    const passthrough = {
      runExclusive: (_label, fn) => fn(),
      onBusyChange: () => () => {},
      getBusyState: () => ({ busy: false }),
    };
    process.env.AIRTABLE_AUTH_MODE = 'direct-login';
    const c = clock();
    const auth = new AirtableAuth({ now: c.now, scheduler: passthrough });
    auth._sessionDeadAfter = 3;
    auth.ensureLoggedIn = async () => {};
    auth._recoverSession = async () => {};
    auth._rlSleep = async () => {};
    auth._credentials = { cookieHeader: 'c=1', csrfToken: 'z' };
    let calls = 0;
    auth._rawApiCall = async () => { calls++; return { status: 401, body: '' }; };
    await outcome(auth);                                   // latches
    assert.equal(auth.isSessionDead(), true);
    c.t = Date.parse(auth.getBreakerRetryAt());

    let release;
    const gate = new Promise((r) => { release = r; });
    auth._rawApiCall = async () => { calls++; await gate; return { status: 200, body: '{}' }; };
    const before = calls;
    const probe = outcome(auth);
    const second = outcome(auth);
    await new Promise((r) => setImmediate(r));
    release();
    const [probeErr, secondErr] = await Promise.all([probe, second]);
    assert.equal(probeErr, null);
    assert.match(secondErr.message, /^SESSION_INVALID: /);
    assert.equal(calls, before + 1, 'only the probe went out');
  });

  it('an explicit resetSessionHealth() clears the breaker immediately and starts the cooldown over', async () => {
    const s = breakerSetup();
    await latch(s);
    s.c.t = Date.parse(s.auth.getBreakerRetryAt());
    await outcome(s.auth);                                    // failed probe: next cooldown is 10 min
    s.auth.resetSessionHealth();
    assert.equal(s.auth.isSessionDead(), false);
    assert.equal(s.auth.getBreakerRetryAt(), null);
    s.raw.reply = () => ({ status: 200, body: '{}' });
    assert.equal(await outcome(s.auth), null, 'calls go through again at once');
    s.raw.reply = () => ({ status: 401, body: '' });
    const err = await outcome(s.auth);
    assert.ok(err.message.includes(`after ${iso(s.c.t + 5 * MINUTE)}.`), 'cooldown is back to five minutes');
  });
});

// ─── nothing that happens after the password was sent is unbounded ────

describe('a failure after the password POST, whatever it is, is bounded', () => {
  const BAD_SECRET = 'JBSWY3DPEHPK3PX1'; // "1" is not a base32 character

  /** Capture console output while `fn` runs, so a leaked secret would be seen. */
  async function capturing(fn) {
    const lines = [];
    const real = { error: console.error, log: console.log, warn: console.warn };
    const grab = (...a) => lines.push(a.map(String).join(' '));
    console.error = grab; console.log = grab; console.warn = grab;
    try { return { result: await fn(), lines }; } finally { Object.assign(console, real); }
  }
  const ngrams = (secret, n = 4) => Array.from({ length: secret.length - n + 1 }, (_, i) => secret.slice(i, i + n));

  it('a malformed TOTP secret is refused BEFORE any request: fifty calls, zero requests, no character of the secret in any message or log', async () => {
    const { airtable, auth } = setup({ realOtp: true });
    push({ ...GOOD, totpSecret: BAD_SECRET });
    airtable.passwordReply = { status: 302, location: '/2fa/tfaFAKE1' };

    const { result: errors, lines } = await capturing(async () => {
      const out = [];
      for (let i = 0; i < 50; i++) out.push(await outcome(auth));
      return out;
    });

    assert.equal(airtable.requests.length, 0, 'zero requests, not even GET /login');
    assert.equal(airtable.passwordPosts.length, 0);
    assert.equal(errors[0].code, 'DIRECT_LOGIN_TOTP_SECRET_INVALID');
    assert.equal(errors[0].loginFailureKind, 'blocked');
    assert.equal(
      errors[0].message,
      'DIRECT_LOGIN_TOTP_SECRET_INVALID: the saved TOTP secret is not a valid base32 secret. Save the secret again (the text code shown when 2FA was set up, not a 6-digit code).',
    );
    for (const e of errors.slice(1)) assert.equal(e.code, 'LOGIN_BLOCKED');

    const everything = [...errors.map((e) => e.message), ...lines, JSON.stringify(auth.getLoginGuardState())].join('\n');
    for (const gram of ngrams(BAD_SECRET)) assert.ok(!everything.includes(gram), `no "${gram}" of the secret in any output`);
    assert.ok(!everything.includes('Invalid character'), "the library's own message is never passed on");
  });

  it('a valid secret still logs in (the pre-flight does not break 2FA)', async () => {
    const { airtable, auth } = setup({ realOtp: true });
    push({ ...GOOD, totpSecret: 'JBSWY3DPEHPK3PXP' });
    airtable.passwordReply = { status: 302, location: '/2fa/tfaFAKE1' };
    assert.equal(await outcome(auth), null);
    assert.equal(airtable.passwordPosts.length, 1);
    assert.equal(airtable.requests.indexOf('POST /auth/verify2faCode') > airtable.requests.indexOf('POST /auth/login/'), true);
  });

  it('an arbitrary TypeError after the password POST: fifty calls three minutes apart send 3 password POSTs, back to back 1', async () => {
    for (const [gap, expected] of [[3 * MINUTE, 3], [0, 1]]) {
      const { c, airtable, auth } = setup();
      push(GOOD);
      const base = airtable.fetch;
      airtable.fetch = async (url, o) => {
        const r = await base(url, o);
        // The answer to the password POST blows up when the flow reads it.
        return new URL(url).pathname === '/auth/login/'
          ? { get status() { throw new TypeError('kaboom'); }, headers: r.headers, text: r.text }
          : r;
      };
      const errors = [];
      for (let i = 0; i < 50; i++) { errors.push(await outcome(auth)); c.advance(gap); }
      assert.equal(airtable.passwordPosts.length, expected, `gap ${gap / MINUTE} min`);
      assert.ok(errors.every((e) => e instanceof Error));
      if (gap) assert.equal(errors.at(-1).code, 'CREDENTIALS_REJECTED', 'unknown is treated as a rejection and latches');
    }
  });

  describe('every config code is thrown before any request', () => {
    const missing = (name) => async (id) => {
      if (id === name) throw Object.assign(new Error(`Cannot find package '${name}'`), { code: 'ERR_MODULE_NOT_FOUND' });
      return import(id);
    };
    let realFetch; let globalFetchCalls;
    beforeEach(() => { realFetch = globalThis.fetch; globalFetchCalls = 0; globalThis.fetch = () => { globalFetchCalls++; throw new Error('no network in tests'); }; });
    afterEach(() => { globalThis.fetch = realFetch; });

    it('DIRECT_LOGIN_OTPAUTH_MISSING (a TOTP secret is saved, otpauth is not installed): fifty calls, zero requests', async () => {
      setOptionalImporter(missing('otpauth'));
      const { airtable, auth } = setup({ realOtp: true });
      push({ ...GOOD, totpSecret: 'JBSWY3DPEHPK3PXP' });
      const errors = [];
      for (let i = 0; i < 50; i++) errors.push(await outcome(auth));
      assert.ok(errors.every((e) => e.code === 'DIRECT_LOGIN_OTPAUTH_MISSING'));
      assert.equal(errors[0].loginFailureKind, 'config');
      assert.equal(airtable.requests.length, 0);
      assert.equal(globalFetchCalls, 0);
    });

    it('DIRECT_LOGIN_IMPIT_MISSING (AIRTABLE_HTTP_CLIENT=impit, impit is not installed): thrown before any client exists', async () => {
      setOptionalImporter(missing('impit'));
      process.env.AIRTABLE_HTTP_CLIENT = 'impit';
      const err = await directLogin({ credentials: GOOD }).then(() => null, (e) => e);
      assert.equal(err.code, 'DIRECT_LOGIN_IMPIT_MISSING');
      assert.equal(err.loginFailureKind, 'config');
      assert.equal(globalFetchCalls, 0);
    });
  });
});

// ─── the breaker's probe can re-login, once ──────────────────

describe('breaker probe: one guarded re-login', () => {
  /** A logged-in direct-login session whose cookie then expires; the breaker is latched. */
  async function expiredAndLatched() {
    const ctx = setup();
    push(GOOD);
    ctx.auth._sessionDeadAfter = 3;
    assert.equal(await outcome(ctx.auth), null, 'first call logs in (SESSION-1)');
    ctx.transport.next = (req) => (/SESSION-1(;|$)/.test(req.headers.Cookie || '') ? { status: 401, body: '' } : { status: 200, body: '{}' });
    ctx.auth._sessionDead = true;
    ctx.auth._recoveryStreak = 3;
    ctx.auth._markLatched();
    return ctx;
  }

  it('latched + expired cookie + valid credentials: 31 minutes later the probe logs in ONCE and the call succeeds; the breaker is cleared', async () => {
    const { c, airtable, auth } = await expiredAndLatched();
    assert.equal(airtable.passwordPosts.length, 1);
    const before = airtable.requests.length;
    c.advance(31 * MINUTE);
    assert.equal(await outcome(auth), null);
    assert.equal(airtable.passwordPosts.length, 2, 'exactly one more login');
    assert.equal(airtable.requests.length - before, 4, 'GET /login, getLoginTypeForEmail, POST /auth/login/, GET /');
    assert.equal(auth.isSessionDead(), false);
    assert.equal(auth.getBreakerRetryAt(), null);
    assert.equal(auth._recoveryStreak, 0);
  });

  it('latched guard: the probe sends no request, re-latches, and the error says why', async () => {
    const ctx = setup();
    push(GOOD);
    const { c, airtable, transport, auth } = ctx;
    auth._sessionDeadAfter = 4;
    assert.equal(await outcome(auth), null);
    // The password was changed at Airtable: the old cookie dies and logins are refused.
    transport.next = { status: 401, body: '' };
    airtable.passwordReply = { status: 200, body: '<html>Incorrect email or password</html>' };

    for (let i = 0; i < 3; i++) {
      c.advance(3 * MINUTE);
      assert.equal((await outcome(auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    }
    assert.equal(airtable.passwordPosts.length, 4, 'one good login and three rejected ones');

    c.advance(3 * MINUTE);
    const latchedErr = await outcome(auth);     // the 4th failing call trips the breaker
    assert.match(latchedErr.message, /^SESSION_INVALID: 4 consecutive auth failures/);
    assert.match(latchedErr.message, / Login state: CREDENTIALS_REJECTED: Airtable rejected the saved credentials 3 times /);
    assert.equal(auth.isSessionDead(), true);

    c.advance(31 * MINUTE);
    const before = airtable.requests.length;
    const err = await outcome(auth);
    assert.equal(err.code, 'CREDENTIALS_REJECTED', 'the probe says why: the guard refused the re-login');
    assert.equal(airtable.requests.length, before, 'no login request');
    assert.equal(airtable.passwordPosts.length, 4);
    assert.equal(auth.isSessionDead(), true, 're-latched');
    assert.equal(auth.getBreakerRetryAt(), new Date(c.t + 10 * MINUTE).toISOString());
  });
});

// ─── the breaker text: real reason, right advice ─────────────

describe('breaker messages name the right remedy for the mode and the login state', () => {
  async function latchedIn(mode, reply = () => ({ status: 401, body: '' })) {
    process.env.AIRTABLE_AUTH_MODE = mode;
    const c = clock();
    const auth = new AirtableAuth({ now: c.now });
    auth._sessionDeadAfter = 3;
    auth._rlSleep = async () => {};
    auth.ensureLoggedIn = async () => {};
    auth._recoverSession = async () => {};
    auth._credentials = { cookieHeader: 'c=1', csrfToken: 'z' };
    auth._rawApiCall = async () => reply();
    const atLatch = await outcome(auth);
    const refused = await outcome(auth);
    return { auth, atLatch, refused };
  }
  const retryNote = / An automatic retry will be attempted after \d{4}-\S+Z\.$/;

  for (const [mode, advice] of [
    ['browser', 'Re-authenticate (run `login`) and retry.'],
    ['direct-login', 'Re-enter the credentials in the Airtable Formula extension or with the airtable-user-mcp credentials command and retry.'],
    ['byo', 'Paste a fresh cookie in the Airtable Formula extension or with the airtable-user-mcp credentials command and retry.'],
  ]) {
    it(`${mode}: the latched error and the one at the moment of latching carry the advice`, async () => {
      const { atLatch, refused } = await latchedIn(mode);
      assert.ok(atLatch.message.includes(advice), atLatch.message);
      assert.ok(refused.message.includes(advice), refused.message);
      assert.match(refused.message, retryNote);
      if (mode !== 'browser') assert.doesNotMatch(refused.message, /run `login`/);
    });
  }

  it('the throttle latch message is mode-aware too (lower case inside the sentence)', async () => {
    const { atLatch } = await latchedIn('direct-login', () => ({ status: 429, body: '' }));
    assert.match(atLatch.message, /Let the limit reset \(wait\), or re-enter the credentials in the Airtable Formula extension or with the airtable-user-mcp credentials command, then retry\./);
    const byo = await latchedIn('byo', () => ({ status: 429, body: '' }));
    assert.match(byo.atLatch.message, /or paste a fresh cookie in the Airtable Formula extension or with the airtable-user-mcp credentials command, then retry\./);
    const browser = await latchedIn('browser', () => ({ status: 429, body: '' }));
    assert.match(browser.atLatch.message, /or re-authenticate \(run `login`\), then retry\./);
  });

  it('with no guard state (nothing failed, or a success) no "Login state" is appended', async () => {
    const { refused } = await latchedIn('direct-login');
    assert.doesNotMatch(refused.message, /Login state/);
  });

  for (const [label, record, expected] of [
    ['rejected', (g, key) => { for (let i = 0; i < 3; i++) g.recordFailure(key, Object.assign(new Error('DIRECT_LOGIN_BAD_CREDENTIALS: x'), { code: 'DIRECT_LOGIN_BAD_CREDENTIALS', loginFailureKind: 'rejected' })); }, /^LOGIN|CREDENTIALS_REJECTED/],
    ['blocked', (g, key) => g.recordFailure(key, Object.assign(new Error('DIRECT_LOGIN_2FA_REQUIRED: set it'), { code: 'DIRECT_LOGIN_2FA_REQUIRED', loginFailureKind: 'blocked' })), /LOGIN_BLOCKED: no further/],
    ['challenged', (g, key) => g.recordFailure(key, Object.assign(new Error('x'), { code: 'DIRECT_LOGIN_CHALLENGED', loginFailureKind: 'challenged' })), /LOGIN_CHALLENGED: Airtable is challenging/],
    ['backing-off', (g, key) => g.recordFailure(key, Object.assign(new Error('x'), { code: 'DIRECT_LOGIN_NETWORK', loginFailureKind: 'transient' })), /LOGIN_BACKOFF: could not complete/],
  ]) {
    it(`appends " Login state: <the guard's message>" while the guard is ${label}`, async () => {
      process.env.AIRTABLE_AUTH_MODE = 'direct-login';
      const c = clock();
      const auth = new AirtableAuth({ now: c.now });
      auth._sessionDeadAfter = 3;
      auth._rlSleep = async () => {};
      auth.ensureLoggedIn = async () => {};
      auth._recoverSession = async () => {};
      auth._credentials = { cookieHeader: 'c=1', csrfToken: 'z' };
      auth._rawApiCall = async () => ({ status: 401, body: '' });
      const key = 'k'.repeat(64);
      record(auth._loginGuard, key);
      const expectedText = auth._loginGuard.check(key).error.message;
      await outcome(auth);                                         // latches
      const refused = await outcome(auth);
      assert.ok(refused.message.includes(` Login state: ${expectedText}`), refused.message);
      assert.match(expectedText, expected);
    });
  }
});

// ─── guard errors keep their code on the re-login path ───────

describe('_recoverSession rethrows guard and classified errors unwrapped', () => {
  it('every code in GUARD_ERROR_CODES (incl. LOGIN_BLOCKED and LOGIN_BUDGET_EXHAUSTED) survives', async () => {
    assert.deepEqual([...GUARD_ERROR_CODES].sort(), ['CREDENTIALS_REJECTED', 'LOGIN_BACKOFF', 'LOGIN_BLOCKED', 'LOGIN_BUDGET_EXHAUSTED', 'LOGIN_CHALLENGED']);
    for (const code of GUARD_ERROR_CODES) {
      const { auth } = setup();
      auth._loginGuarded = async () => { throw Object.assign(new Error(`${code}: reason`), { code }); };
      const err = await auth._recoverSession().then(() => null, (e) => e);
      assert.equal(err.code, code);
      assert.doesNotMatch(err.message, /SESSION_INVALID/);
    }
  });

  it('LOGIN_BLOCKED from the real guard, after a 2FA account without a secret', async () => {
    const { auth, airtable } = setup();
    push(GOOD);
    airtable.passwordReply = { status: 302, location: '/2fa/tfaFAKE1' };
    assert.equal((await auth._recoverSession().then(() => null, (e) => e)).code, 'DIRECT_LOGIN_2FA_REQUIRED');
    const second = await auth._recoverSession().then(() => null, (e) => e);
    assert.equal(second.code, 'LOGIN_BLOCKED');
    assert.match(second.message, /^LOGIN_BLOCKED: /);
    assert.equal(airtable.passwordPosts.length, 1);
  });

  it('DIRECT_LOGIN_TOTP_SECRET_INVALID from the real login, then LOGIN_BLOCKED', async () => {
    const { auth, airtable } = setup({ realOtp: true });
    push({ ...GOOD, totpSecret: 'JBSWY3DPEHPK3PX1' });
    assert.equal((await auth._recoverSession().then(() => null, (e) => e)).code, 'DIRECT_LOGIN_TOTP_SECRET_INVALID');
    assert.equal((await auth._recoverSession().then(() => null, (e) => e)).code, 'LOGIN_BLOCKED');
    assert.equal(airtable.requests.length, 0);
  });

  it('an error nobody classified is still wrapped as SESSION_INVALID (the old behaviour)', async () => {
    const { auth } = setup();
    auth._loginGuarded = async () => { throw new Error('some plain failure'); };
    const err = await auth._recoverSession().then(() => null, (e) => e);
    assert.match(err.message, /^SESSION_INVALID: direct-login refresh failed — some plain failure/);
  });
});

// ─── the budget: at most 5 failed password submissions per hour, whatever anyone does ───

describe('the persisted budget is unconditional', () => {
  const budgetFile = () => path.join(tmpHome, 'login-guard.json');
  const state = (c) => readLoginBudgetState({ configDir: tmpHome, now: c.now });
  const WRONG_B = { email: 'user@example.test', password: 'a-second-wrong-fake-password' };

  /** No password POST may have more than 5 others inside the hour that ends with it. */
  function assertNeverMoreThanFivePerHour(posts) {
    const times = posts.map((p) => p.at);
    for (const t of times) {
      const inWindow = times.filter((x) => x > t - 60 * MINUTE && x <= t).length;
      assert.ok(inWindow <= 5, `${inWindow} password POSTs inside the hour ending at +${(t - times[0]) / MINUTE} min`);
    }
  }

  /** Three rejected attempts on one "process", two on the next ("a restart"). */
  async function spendFive(c, airtable) {
    const first = setup({ c, airtable });
    push(WRONG);
    for (let i = 0; i < 3; i++) { await outcome(first.auth); c.advance(3 * MINUTE); }
    assert.equal(airtable.passwordPosts.length, 3);
    const second = setup({ c, airtable });
    for (let i = 0; i < 2; i++) { assert.equal((await outcome(second.auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS'); c.advance(3 * MINUTE); }
    assert.equal(airtable.passwordPosts.length, 5);
  }

  it('5 failed attempts across two instances: the 6th, on a third, is refused without a request, whatever the credentials', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    await spendFive(c, airtable);
    const before = airtable.requests.length;
    const third = setup({ c, airtable });
    const err = await outcome(third.auth);
    assert.equal(err.code, 'LOGIN_BUDGET_EXHAUSTED');
    assert.match(err.message, /^LOGIN_BUDGET_EXHAUSTED: 5 Airtable login attempts from this machine failed in the last hour\. No further attempts will be made before \d{4}-\S+Z, to protect the account from a lockout; nothing lifts this earlier\. Do not retry: tell the user, and ask them to check their saved credentials in the meantime\.$/);
    assert.equal(airtable.requests.length, before);
    repush(third.auth, GOOD);                       // even the right password
    assert.equal((await outcome(third.auth)).code, 'LOGIN_BUDGET_EXHAUSTED');
    assert.equal(airtable.requests.length, before);
  });

  it('noteUserSuppliedCredentials() forgets this process\'s in-memory latches only; the file is never touched', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    const { auth } = setup({ c, airtable });
    push(WRONG);
    for (let i = 0; i < 3; i++) { await outcome(auth); c.advance(3 * MINUTE); }
    assert.equal((await outcome(auth)).code, 'CREDENTIALS_REJECTED');
    const fileBefore = fs.readFileSync(budgetFile(), 'utf8');

    auth.noteUserSuppliedCredentials();
    assert.equal(auth.getLoginGuardState().state, 'ok', 'the latch is gone');
    assert.equal(fs.readFileSync(budgetFile(), 'utf8'), fileBefore, 'the persisted file is byte for byte the same');
    assert.equal((await outcome(auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS', 'a fresh in-process sequence: a real attempt');
    assert.equal(state(c).recentFailures, 4);
  });

  it('an agent that "saves the credentials" before every call, across restarts, with the same wrong password: never more than 5 password POSTs in any rolling hour', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    push(WRONG);
    let inst = setup({ c, airtable });
    const calls = 540;                              // three simulated hours, a call every 20 s
    for (let i = 0; i < calls; i++) {
      if (i % 7 === 0) inst = setup({ c, airtable }); // a restart: same config dir, nothing in memory
      inst.auth.noteUserSuppliedCredentials();
      await outcome(inst.auth);
      c.advance(20 * SECOND);
    }
    assertNeverMoreThanFivePerHour(airtable.passwordPosts);
    assert.ok(airtable.passwordPosts.length >= 5, 'it did try');
    assert.ok(airtable.passwordPosts.length <= 15, `${airtable.passwordPosts.length} POSTs in three hours`);
  });

  it('alternating two wrong credential sets: the same bound', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    let inst = setup({ c, airtable });
    for (let i = 0; i < 360; i++) {                 // two simulated hours
      if (i % 5 === 0) inst = setup({ c, airtable });
      repush(inst.auth, i % 2 ? WRONG : WRONG_B);
      inst.auth.noteUserSuppliedCredentials();
      await outcome(inst.auth);
      c.advance(20 * SECOND);
    }
    assertNeverMoreThanFivePerHour(airtable.passwordPosts);
    assert.ok(airtable.passwordPosts.length <= 10);
    assert.ok(new Set(airtable.passwordPosts.map((p) => p.password)).size === 2, 'both sets were tried');
  });

  it('a 429 on the password POST in one instance: a second instance on the same config dir sends nothing until notBefore', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    airtable.passwordReply = { status: 429 };
    push(GOOD);
    const first = setup({ c, airtable });
    assert.equal((await outcome(first.auth)).code, 'DIRECT_LOGIN_RATE_LIMITED');
    const notBefore = c.t + 30 * SECOND;
    assert.equal(state(c).notBefore, new Date(notBefore).toISOString());

    const before = airtable.requests.length;
    const second = setup({ c, airtable });
    for (const wait of [0, 10 * SECOND, 30 * SECOND - 1]) {
      c.t = notBefore - 30 * SECOND + wait;
      const err = await outcome(second.auth);
      assert.equal(err.code, 'LOGIN_BACKOFF');
      assert.match(err.message, new RegExp(`Next automatic attempt after ${new Date(notBefore).toISOString()}; no request was sent now\\.$`));
    }
    assert.equal(airtable.requests.length, before, 'not one request');

    airtable.passwordReply = null;
    c.t = notBefore;
    assert.equal(await outcome(second.auth), null, 'the wait is over');
  });

  it('a challenged password POST in one instance: a fresh instance sends nothing until the cooldown passes', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    airtable.passwordReply = { status: 403 };
    push(GOOD);
    const first = setup({ c, airtable });
    assert.equal((await outcome(first.auth)).code, 'DIRECT_LOGIN_CHALLENGED');
    const until = c.t + 15 * MINUTE;
    assert.equal(state(c).notBefore, new Date(until).toISOString());

    const before = airtable.requests.length;
    for (let i = 0; i < 4; i++) {                    // four "restarts" during the cooldown
      c.advance(3 * MINUTE);
      const inst = setup({ c, airtable });
      assert.equal((await outcome(inst.auth)).code, 'LOGIN_BACKOFF');
    }
    assert.equal(airtable.requests.length, before, 'the new processes sent nothing');
    c.t = until;
    const inst = setup({ c, airtable });
    assert.equal((await outcome(inst.auth)).code, 'DIRECT_LOGIN_CHALLENGED', 'the cooldown is over: one real attempt');
    assert.equal(airtable.passwordPosts.length, 2);
  });

  it('a success does NOT shrink the log, and the window slides', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    const start = c.t;
    await spendFive(c, airtable);                    // five failures at start, +3, +6, +9, +12 min
    const third = setup({ c, airtable });
    repush(third.auth, GOOD);
    c.t = start + 60 * MINUTE - 1;
    assert.equal((await outcome(third.auth)).code, 'LOGIN_BUDGET_EXHAUSTED');
    assert.deepEqual(state(c), {
      recentFailures: 5, exhaustedUntil: new Date(start + 60 * MINUTE).toISOString(), notBefore: null, notBeforeKind: null,
    });
    c.t = start + 60 * MINUTE;
    assert.equal(await outcome(third.auth), null, 'one slot is free again; the good password logs in');
    assert.equal(state(c).recentFailures, 4, 'the success gave nothing back');
    assert.deepEqual(JSON.parse(fs.readFileSync(budgetFile(), 'utf8')).rejected.length, 5);
  });

  it('a corrupt or unreadable file counts as empty, and a failed write never fails a login', async () => {
    const c = clock();
    fs.writeFileSync(budgetFile(), 'not json {{{');
    const a = setup({ c });
    push(WRONG);
    assert.equal((await outcome(a.auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    assert.equal(JSON.parse(fs.readFileSync(budgetFile(), 'utf8')).rejected.length, 1, 'the junk was replaced by a valid file');

    fs.rmSync(budgetFile());
    fs.mkdirSync(budgetFile());                      // a directory where the file should be: read and write both fail quietly
    const b = setup({ c });
    c.advance(3 * MINUTE);
    assert.equal((await outcome(b.auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    fs.rmSync(budgetFile(), { recursive: true });
    for (const junk of ['[]', '{"v":2,"rejected":[1]}', '{"v":1,"rejected":"x"}', '{"v":1,"rejected":["a",null,5]}']) {
      fs.writeFileSync(budgetFile(), junk);
      const d = setup({ c });
      assert.notEqual((await outcome(d.auth)).code, 'LOGIN_BUDGET_EXHAUSTED', junk);
    }
  });

  it('the file holds { v, rejected, notBefore } and nothing derived from a credential', async () => {
    const c = clock();
    const airtable = makeAirtable(c);
    await spendFive(c, airtable);
    const text = fs.readFileSync(budgetFile(), 'utf8');
    const parsed = JSON.parse(text);
    assert.deepEqual(Object.keys(parsed).sort(), ['notBefore', 'rejected', 'v']);
    assert.equal(parsed.v, 1);
    assert.equal(parsed.rejected.length, 5);
    assert.ok(parsed.rejected.every((n) => Number.isFinite(n)));
    assert.equal(parsed.notBefore, null);
    for (const needle of [WRONG.email, WRONG.password, 'example', 'sha', 'usr']) assert.ok(!text.includes(needle), needle);
    assert.ok(!/[0-9a-f]{32}/.test(text.replace(/[0-9]{13}/g, '')), 'no hash');
    if (process.platform !== 'win32') assert.equal(fs.statSync(budgetFile()).mode & 0o777, 0o600);
  });
});

// ─── I3: credentials loaded from the secret store are re-read after they failed ───

describe('stored credentials that were rejected are re-read (the 30 second rule)', () => {
  const STORED_WRONG = { authMode: 'direct-login', ...WRONG };
  const STORED_GOOD = { authMode: 'direct-login', ...GOOD };

  it('direct-login: rejected stored credentials, the user saves new ones, 30 s later the next call uses them and the guard allows it', async () => {
    const c = clock();
    let stored = STORED_WRONG;
    resetStoredCredentialsForTest({ read: async () => stored, now: c.now });
    const { airtable, auth } = setup({ c });
    assert.equal((await outcome(auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    assert.equal(airtable.passwordPosts[0].password, WRONG.password);
    assert.equal(isStoredCredentialsStale(), true);

    stored = STORED_GOOD;                            // the user saved the right ones
    c.advance(10 * SECOND);
    const before = airtable.requests.length;
    assert.equal((await outcome(auth)).code, 'LOGIN_BACKOFF', 'not yet: within 30 s the old value stays in use (and the guard holds it)');
    assert.equal(airtable.requests.length, before);

    c.advance(STORED_REREAD_INTERVAL_MS);
    assert.equal(await outcome(auth), null, 'the new credentials are read, are a different set, and log in');
    assert.equal(airtable.passwordPosts.at(-1).password, GOOD.password);
    assert.equal(airtable.passwordPosts.length, 2);
    assert.equal(isStoredCredentialsStale(), false);
  });

  it('not marked stale when an in-memory push supplied the credentials', async () => {
    const c = clock();
    resetStoredCredentialsForTest({ read: async () => STORED_GOOD, now: c.now });
    const { auth } = setup({ c });
    push(WRONG);                                     // the push wins, so the stored copy is not what failed
    assert.equal((await outcome(auth)).code, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    assert.equal(isStoredCredentialsStale(), false);
  });

  it('a blocked login (2FA needed) marks it stale too', async () => {
    const c = clock();
    resetStoredCredentialsForTest({ read: async () => STORED_WRONG, now: c.now });
    const { airtable, auth } = setup({ c });
    airtable.passwordReply = { status: 302, location: '/2fa/tfaFAKE1' };
    assert.equal((await outcome(auth)).code, 'DIRECT_LOGIN_2FA_REQUIRED');
    assert.equal(isStoredCredentialsStale(), true);
  });

  it('byo: an expired stored cookie at init, the user saves a new one, 30 s later the next call uses it', async () => {
    process.env.AIRTABLE_AUTH_MODE = 'byo';
    const c = clock();
    let stored = { authMode: 'byo', cookie: 'brw=OLD', csrf: 'CSRF-1' };
    resetStoredCredentialsForTest({ read: async () => stored, now: c.now });
    const auth = new AirtableAuth({ now: c.now });
    const transport = fakeTransport();
    transport.next = (req) => (/OLD/.test(req.headers.Cookie || '') ? { status: 401, body: '' } : { status: 200, body: '{}' });
    auth._httpTransport = transport;
    auth._rlSleep = async () => {};

    assert.match((await outcome(auth)).message, /^BYO_CREDENTIALS_INVALID/);
    assert.equal(isStoredCredentialsStale(), true);
    stored = { authMode: 'byo', cookie: 'brw=NEW', csrf: 'CSRF-2' };
    c.advance(10 * SECOND);
    assert.match((await outcome(auth)).message, /^BYO_CREDENTIALS_EXPIRED/, 'within 30 s the old cookie is still what is loaded (the failed init left it in place, so this is the recovery path)');
    c.advance(STORED_REREAD_INTERVAL_MS);
    assert.equal(await outcome(auth), null);
    assert.match(transport.calls.at(-1).headers.Cookie, /NEW/);
  });

  it('byo: a session that expires mid-run (BYO_CREDENTIALS_EXPIRED), then a new cookie saved: recovered 30 s later', async () => {
    process.env.AIRTABLE_AUTH_MODE = 'byo';
    const c = clock();
    let stored = { authMode: 'byo', cookie: 'brw=OLD', csrf: 'CSRF-1' };
    resetStoredCredentialsForTest({ read: async () => stored, now: c.now });
    const auth = new AirtableAuth({ now: c.now });
    const transport = fakeTransport();
    let oldIsGood = true;
    transport.next = (req) => (/OLD/.test(req.headers.Cookie || '') && !oldIsGood ? { status: 401, body: '' } : { status: 200, body: '{}' });
    auth._httpTransport = transport;
    auth._rlSleep = async () => {};

    assert.equal(await outcome(auth), null);
    oldIsGood = false;                               // the cookie expires
    assert.match((await outcome(auth)).message, /^BYO_CREDENTIALS_EXPIRED/);
    assert.equal(isStoredCredentialsStale(), true);

    stored = { authMode: 'byo', cookie: 'brw=NEW', csrf: 'CSRF-2' };
    c.advance(STORED_REREAD_INTERVAL_MS + SECOND);
    assert.equal(await outcome(auth), null);
    assert.match(transport.calls.at(-1).headers.Cookie, /NEW/);
  });
});

// ─── diagnostics (F5) ────────────────────────────────────────

describe('manage_daemon status reports the guard and the breaker retry time', () => {
  it('session.login is the guard state (no key, no secret) and session.breakerRetryAt the next probe', async () => {
    const { c, airtable, auth } = setup();
    push(WRONG);
    await outcome(auth);

    const out = await manageDaemon({ action: 'status' }, { configDir: tmpHome, auth });
    assert.equal(out.session.login.state, 'rejected');
    assert.equal(out.session.login.failures, 1);
    assert.equal(out.session.login.lastCode, 'DIRECT_LOGIN_BAD_CREDENTIALS');
    assert.equal(out.session.login.retryAt, new Date(c.t + 15 * SECOND).toISOString());
    assert.equal(out.session.breakerRetryAt, null);
    const text = JSON.stringify(out);
    assert.ok(!text.includes(WRONG.password));
    assert.equal(airtable.passwordPosts.length, 1);

    // And is side-effect free: reading it again changes nothing.
    await manageDaemon({ action: 'status' }, { configDir: tmpHome, auth });
    assert.equal(airtable.passwordPosts.length, 1);
  });

  it('is null outside direct-login mode and while the auth object has no such method', async () => {
    process.env.AIRTABLE_AUTH_MODE = 'byo';
    const auth = new AirtableAuth();
    const out = await manageDaemon({ action: 'status' }, { configDir: tmpHome, auth });
    assert.equal(out.session.login, null);
    assert.equal(out.session.breakerRetryAt, null);

    const bare = { isSessionDead: () => false, getLastTrip: () => null, getBusyState: () => null };
    const out2 = await manageDaemon({ action: 'status' }, { configDir: tmpHome, auth: bare });
    assert.equal(out2.session.login, null);
    assert.equal(out2.session.breakerRetryAt, null);
  });

  it('breakerRetryAt carries the ISO time while the breaker is latched', async () => {
    const c = clock();
    const auth = new AirtableAuth({ now: c.now });
    auth._sessionDeadAfter = 1;
    auth._rlSleep = async () => {};
    auth.ensureLoggedIn = async () => {};
    auth._recoverSession = async () => {};
    auth._rawApiCall = async () => ({ status: 401, body: '' });
    await outcome(auth);
    const out = await manageDaemon({ action: 'status' }, { configDir: tmpHome, auth });
    assert.equal(out.session.sessionDead, true);
    assert.equal(out.session.breakerRetryAt, new Date(c.t + 5 * MINUTE).toISOString());
  });
});
