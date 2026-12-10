import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  LoginGuard,
  credentialKey,
  MAX_KEYS,
  REJECTED_BACKOFF_MS,
  CHALLENGED_BASE_MS,
  CHALLENGED_MAX_MS,
  TRANSIENT_BASE_MS,
  TRANSIENT_MAX_MS,
} from '../src/login-guard.js';

/**
 * LoginGuard policy, per failure kind, on an injected clock (nothing sleeps).
 * Fake credentials only.
 */

function clock(start = 1_700_000_000_000) {
  const c = { t: start, now: () => c.t, advance(ms) { c.t += ms; } };
  return c;
}
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const KEY = credentialKey({ email: 'user@example.test', password: 'not-a-real-password', totpSecret: null });
const OTHER = credentialKey({ email: 'user@example.test', password: 'a-different-fake-password', totpSecret: null });

const failure = (kind, code, message = `${code}: something happened`) => {
  const e = new Error(message);
  e.code = code;
  e.loginFailureKind = kind;
  return e;
};
const rejected = () => failure('rejected', 'DIRECT_LOGIN_BAD_CREDENTIALS', 'DIRECT_LOGIN_BAD_CREDENTIALS: email/password rejected (status 200)');
const challenged = () => failure('challenged', 'DIRECT_LOGIN_CHALLENGED');
const transient = (code = 'DIRECT_LOGIN_NETWORK', message = 'DIRECT_LOGIN_NETWORK: could not reach Airtable to log in (ECONNREFUSED).') => failure('transient', code, message);

describe('credentialKey', () => {
  it('is the sha256 hex of email, password and TOTP secret separated by NUL', () => {
    const expected = crypto.createHash('sha256').update('a@example.test\0pw\0totp').digest('hex');
    assert.equal(credentialKey({ email: 'a@example.test', password: 'pw', totpSecret: 'totp' }), expected);
  });
  it('treats a missing TOTP secret as empty and distinguishes every field', () => {
    const base = { email: 'a@example.test', password: 'pw', totpSecret: null };
    assert.equal(credentialKey(base), credentialKey({ ...base, totpSecret: undefined }));
    assert.notEqual(credentialKey(base), credentialKey({ ...base, email: 'b@example.test' }));
    assert.notEqual(credentialKey(base), credentialKey({ ...base, password: 'pw2' }));
    assert.notEqual(credentialKey(base), credentialKey({ ...base, totpSecret: 'x' }));
    // The separator keeps ("ab","c") and ("a","bc") apart.
    assert.notEqual(
      credentialKey({ email: 'ab', password: 'c' }),
      credentialKey({ email: 'a', password: 'bc' }),
    );
  });
});

describe('LoginGuard — nothing recorded', () => {
  it('allows an unknown key', () => {
    assert.deepEqual(new LoginGuard({ now: clock().now }).check(KEY), { allowed: true });
  });
});

describe('LoginGuard — rejected', () => {
  it('waits 15 s after the 1st rejection, 2 min after the 2nd, and latches on the 3rd', () => {
    assert.deepEqual(REJECTED_BACKOFF_MS, [15_000, 120_000]);
    const c = clock();
    const g = new LoginGuard({ now: c.now });

    g.recordFailure(KEY, rejected());
    c.advance(15 * SECOND - 1);
    assert.equal(g.check(KEY).allowed, false, '1 ms before the 15 s window ends');
    c.advance(1);
    assert.equal(g.check(KEY).allowed, true, 'exactly at 15 s');

    g.recordFailure(KEY, rejected());
    c.advance(2 * MINUTE - 1);
    assert.equal(g.check(KEY).allowed, false, '1 ms before the 2 min window ends');
    c.advance(1);
    assert.equal(g.check(KEY).allowed, true, 'exactly at 2 min');

    g.recordFailure(KEY, rejected());
    for (const wait of [0, MINUTE, 60 * MINUTE, 24 * 60 * MINUTE]) {
      c.advance(wait);
      const v = g.check(KEY);
      assert.equal(v.allowed, false);
      assert.equal(v.error.code, 'CREDENTIALS_REJECTED', 'latched for good');
    }
  });

  it('LOGIN_BACKOFF text while waiting, counting down in whole seconds', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, rejected());
    let v = g.check(KEY);
    assert.equal(v.error.code, 'LOGIN_BACKOFF');
    assert.equal(
      v.error.message,
      'LOGIN_BACKOFF: the last Airtable login attempt was rejected (DIRECT_LOGIN_BAD_CREDENTIALS). Next automatic attempt in 15 s; no request was sent now.',
    );
    c.advance(5_500);
    v = g.check(KEY);
    assert.match(v.error.message, /Next automatic attempt in 10 s;/, 'rounded up: 9.5 s left shows as 10 s');
  });

  it('CREDENTIALS_REJECTED text names the count, the last code and the time', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, rejected()); c.advance(15 * SECOND);
    g.recordFailure(KEY, rejected()); c.advance(2 * MINUTE);
    g.recordFailure(KEY, failure('rejected', 'DIRECT_LOGIN_2FA_REJECTED'));
    const at = new Date(c.t).toISOString();
    c.advance(10 * MINUTE);
    const v = g.check(KEY);
    assert.equal(v.allowed, false);
    assert.equal(v.error.code, 'CREDENTIALS_REJECTED');
    assert.equal(
      v.error.message,
      `CREDENTIALS_REJECTED: Airtable rejected the saved credentials 3 times (last: DIRECT_LOGIN_2FA_REJECTED at ${at}). ` +
      'No further login attempts will be made with them, to protect the account from a lockout. ' +
      'Re-enter the credentials in the Airtable Formula extension (or fix AIRTABLE_EMAIL / AIRTABLE_PASSWORD / AIRTABLE_TOTP_SECRET), then retry.',
    );
  });

  it('a transient failure in between does not reset the rejection count', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, rejected()); c.advance(15 * SECOND);
    g.recordFailure(KEY, rejected()); c.advance(2 * MINUTE);
    g.recordFailure(KEY, transient()); c.advance(2 * SECOND);
    assert.equal(g.check(KEY).allowed, true);
    g.recordFailure(KEY, rejected());
    assert.equal(g.check(KEY).error.code, 'CREDENTIALS_REJECTED', 'the 3rd rejection latches even with a blip between');
  });
});

describe('LoginGuard — challenged', () => {
  it('cools down 15 min, doubling per consecutive challenge, capped at 2 h, never latched', () => {
    assert.equal(CHALLENGED_BASE_MS, 15 * MINUTE);
    assert.equal(CHALLENGED_MAX_MS, 120 * MINUTE);
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    for (const minutes of [15, 30, 60, 120, 120, 120]) {
      g.recordFailure(KEY, challenged());
      c.advance(minutes * MINUTE - 1);
      assert.equal(g.check(KEY).allowed, false, `still cooling at ${minutes} min - 1 ms`);
      c.advance(1);
      assert.equal(g.check(KEY).allowed, true, `open at ${minutes} min`);
    }
  });

  it('LOGIN_CHALLENGED text carries the code and the ISO time of the next attempt', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, challenged());
    const v = g.check(KEY);
    assert.equal(v.error.code, 'LOGIN_CHALLENGED');
    assert.equal(
      v.error.message,
      'LOGIN_CHALLENGED: Airtable is challenging automated logins from this machine (DIRECT_LOGIN_CHALLENGED). ' +
      `Next automatic attempt after ${new Date(c.t + 15 * MINUTE).toISOString()}; no request was sent now. ` +
      'Setting AIRTABLE_HTTP_CLIENT=impit or AIRTABLE_AUTH_MODE=browser may avoid the challenge.',
    );
  });

  it('the NO_CSRF challenge case is a challenge too', () => {
    const g = new LoginGuard({ now: clock().now });
    g.recordFailure(KEY, failure('challenged', 'DIRECT_LOGIN_NO_CSRF'));
    assert.equal(g.check(KEY).error.code, 'LOGIN_CHALLENGED');
  });
});

describe('LoginGuard — transient', () => {
  it('backs off 2 s doubling to a 5 minute cap, never latched', () => {
    assert.equal(TRANSIENT_BASE_MS, 2 * SECOND);
    assert.equal(TRANSIENT_MAX_MS, 5 * MINUTE);
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    const waits = [2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300];
    for (const seconds of waits) {
      g.recordFailure(KEY, transient());
      c.advance(seconds * SECOND - 1);
      assert.equal(g.check(KEY).allowed, false, `closed at ${seconds} s - 1 ms`);
      c.advance(1);
      assert.equal(g.check(KEY).allowed, true, `open at ${seconds} s`);
    }
  });

  it('LOGIN_BACKOFF text names the code and the cause', () => {
    const g = new LoginGuard({ now: clock().now });
    g.recordFailure(KEY, transient('DIRECT_LOGIN_RATE_LIMITED', 'DIRECT_LOGIN_RATE_LIMITED: Airtable rate-limited the login request (status 429).'));
    const v = g.check(KEY);
    assert.equal(v.error.code, 'LOGIN_BACKOFF');
    assert.equal(
      v.error.message,
      'LOGIN_BACKOFF: could not complete the Airtable login (DIRECT_LOGIN_RATE_LIMITED: Airtable rate-limited the login request (status 429).). ' +
      'This looks temporary (network, rate limit or an Airtable error); next automatic attempt in 2 s.',
    );
  });

  it('keeps only the first line of a long message, capped at 200 characters', () => {
    const g = new LoginGuard({ now: clock().now });
    g.recordFailure(KEY, transient('DIRECT_LOGIN_NETWORK', `DIRECT_LOGIN_NETWORK: ${'x'.repeat(500)}\nsecond line`));
    const { message } = g.check(KEY).error;
    assert.ok(!message.includes('second line'));
    assert.ok(!message.includes('x'.repeat(201)));
    assert.ok(message.includes('x'.repeat(100)));
  });
});

describe('LoginGuard — blocked', () => {
  const blocked = (code = 'DIRECT_LOGIN_2FA_REQUIRED', message = 'DIRECT_LOGIN_2FA_REQUIRED: set AIRTABLE_TOTP_SECRET (base32) for this account') =>
    failure('blocked', code, message);

  it('latches after the FIRST occurrence and never opens again, at any time', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    assert.deepEqual(g.check(KEY), { allowed: true });
    g.recordFailure(KEY, blocked());
    for (const wait of [0, SECOND, MINUTE, 60 * MINUTE, 24 * 60 * MINUTE]) {
      c.advance(wait);
      const v = g.check(KEY);
      assert.equal(v.allowed, false);
      assert.equal(v.error.code, 'LOGIN_BLOCKED');
    }
  });

  it('LOGIN_BLOCKED text names the last code, the time and the first line of the original message', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, blocked('DIRECT_LOGIN_2FA_REQUIRED', 'DIRECT_LOGIN_2FA_REQUIRED: set AIRTABLE_TOTP_SECRET (base32) for this account\nsecond line'));
    const at = new Date(c.t).toISOString();
    c.advance(10 * MINUTE);
    const v = g.check(KEY);
    assert.equal(
      v.error.message,
      `LOGIN_BLOCKED: no further Airtable login attempts will be made with the saved credentials (DIRECT_LOGIN_2FA_REQUIRED at ${at}): ` +
      'DIRECT_LOGIN_2FA_REQUIRED: set AIRTABLE_TOTP_SECRET (base32) for this account. ' +
      'Fix that, then retry; changing the saved credentials (for example adding the TOTP secret) lifts this at once.',
    );
  });

  it('does not double the full stop when the original message ends with one', () => {
    const g = new LoginGuard({ now: clock().now });
    g.recordFailure(KEY, blocked('DIRECT_LOGIN_SSO_UNSUPPORTED', 'DIRECT_LOGIN_SSO_UNSUPPORTED: this account uses SSO.'));
    assert.match(g.check(KEY).error.message, /uses SSO\. Fix that, then retry;/);
  });

  it('adding the TOTP secret is a different credential set with a clean slate', () => {
    const g = new LoginGuard({ now: clock().now });
    const noSecret = credentialKey({ email: 'user@example.test', password: 'not-a-real-password' });
    const withSecret = credentialKey({ email: 'user@example.test', password: 'not-a-real-password', totpSecret: 'JBSWY3DPEHPK3PXP' });
    g.recordFailure(noSecret, blocked());
    assert.equal(g.check(noSecret).error.code, 'LOGIN_BLOCKED');
    assert.deepEqual(g.check(withSecret), { allowed: true });
  });

  it('describe() reports state "blocked" with no further attempt scheduled', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, blocked());
    assert.deepEqual(g.describe(), {
      state: 'blocked', failures: 1, lastCode: 'DIRECT_LOGIN_2FA_REQUIRED',
      lastAt: new Date(c.t).toISOString(), retryAt: null,
    });
  });
});

describe('LoginGuard — config and unclassified failures never block', () => {
  it('records them for describe() and always allows the next attempt', () => {
    const g = new LoginGuard({ now: clock().now });
    for (let i = 0; i < 20; i++) {
      g.recordFailure(KEY, failure('config', 'DIRECT_LOGIN_IMPIT_MISSING'));
      assert.deepEqual(g.check(KEY), { allowed: true });
    }
    assert.equal(g.describe().failures, 20);
    assert.equal(g.describe().lastCode, 'DIRECT_LOGIN_IMPIT_MISSING');
    assert.equal(g.describe().state, 'ok');
    g.recordFailure(KEY, new Error('no kind, no code'));
    assert.deepEqual(g.check(KEY), { allowed: true });
    assert.equal(g.describe().lastCode, 'UNKNOWN');
  });

  it('a config failure does not erase an earlier rejection count', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, rejected()); c.advance(15 * SECOND);
    g.recordFailure(KEY, rejected()); c.advance(2 * MINUTE);
    g.recordFailure(KEY, failure('config', 'DIRECT_LOGIN_OTPAUTH_MISSING'));
    g.recordFailure(KEY, rejected());
    assert.equal(g.check(KEY).error.code, 'CREDENTIALS_REJECTED');
  });
});

describe('LoginGuard — success and isolation', () => {
  it('a success clears the key completely', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, rejected()); c.advance(15 * SECOND);
    g.recordFailure(KEY, rejected()); c.advance(2 * MINUTE);
    g.recordSuccess(KEY);
    assert.deepEqual(g.check(KEY), { allowed: true });
    g.recordFailure(KEY, rejected());
    assert.equal(g.check(KEY).error.code, 'LOGIN_BACKOFF', 'counting starts again from one');
  });

  it('two credential sets do not affect each other', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, rejected()); c.advance(15 * SECOND);
    g.recordFailure(KEY, rejected()); c.advance(2 * MINUTE);
    g.recordFailure(KEY, rejected());
    assert.equal(g.check(KEY).error.code, 'CREDENTIALS_REJECTED');
    assert.deepEqual(g.check(OTHER), { allowed: true });
    g.recordFailure(OTHER, challenged());
    assert.equal(g.check(OTHER).error.code, 'LOGIN_CHALLENGED');
    assert.equal(g.check(KEY).error.code, 'CREDENTIALS_REJECTED', 'still the rejection, not the challenge');
  });

  it(`remembers at most ${MAX_KEYS} keys: the least recently used is forgotten`, () => {
    assert.equal(MAX_KEYS, 8);
    const g = new LoginGuard({ now: clock().now });
    const keys = Array.from({ length: 10 }, (_, i) => credentialKey({ email: `u${i}@example.test`, password: 'x' }));
    for (const k of keys) g.recordFailure(k, rejected());
    assert.deepEqual(g.check(keys[0]), { allowed: true }, 'oldest evicted');
    assert.deepEqual(g.check(keys[1]), { allowed: true }, 'second oldest evicted');
    assert.equal(g.check(keys[2]).allowed, false, 'kept');
    assert.equal(g.check(keys[9]).allowed, false, 'kept');
  });

  it('touching a key again keeps it among the most recent', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    const keys = Array.from({ length: 8 }, (_, i) => credentialKey({ email: `u${i}@example.test`, password: 'x' }));
    for (const k of keys) g.recordFailure(k, rejected());
    c.advance(MINUTE);
    g.recordFailure(keys[0], rejected()); // now the most recent
    g.recordFailure(credentialKey({ email: 'new@example.test', password: 'x' }), rejected()); // evicts keys[1]
    assert.equal(g.check(keys[0]).allowed, false, 'refreshed key survives');
    assert.deepEqual(g.check(keys[1]), { allowed: true }, 'the stalest was evicted');
  });
});

describe('LoginGuard.describe()', () => {
  it('is ok with nothing recorded', () => {
    assert.deepEqual(new LoginGuard({ now: clock().now }).describe(), {
      state: 'ok', failures: 0, lastCode: null, lastAt: null, retryAt: null,
    });
  });

  it('reports each state for the most recent key', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });

    g.recordFailure(KEY, transient());
    assert.deepEqual(g.describe(), {
      state: 'backing-off', failures: 1, lastCode: 'DIRECT_LOGIN_NETWORK',
      lastAt: new Date(c.t).toISOString(), retryAt: new Date(c.t + 2 * SECOND).toISOString(),
    });

    c.advance(MINUTE);
    g.recordFailure(OTHER, challenged());
    assert.equal(g.describe().state, 'challenged');
    assert.equal(g.describe().lastCode, 'DIRECT_LOGIN_CHALLENGED');
    assert.equal(g.describe().retryAt, new Date(c.t + 15 * MINUTE).toISOString());

    g.recordFailure(OTHER, rejected());
    assert.equal(g.describe().state, 'rejected');
    assert.equal(g.describe().failures, 2);

    g.recordFailure(OTHER, rejected());
    g.recordFailure(OTHER, rejected());
    assert.equal(g.describe().state, 'rejected');
    assert.equal(g.describe().retryAt, null, 'latched: no further attempt is scheduled');

    g.recordSuccess(OTHER);
    assert.equal(g.describe().state, 'ok');
    assert.equal(g.describe().failures, 0);
  });

  it('contains no key and no credential material', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    const creds = { email: 'user@example.test', password: 'not-a-real-password', totpSecret: 'JBSWY3DPEHPK3PXP' };
    const key = credentialKey(creds);
    g.recordFailure(key, rejected());
    const text = JSON.stringify(g.describe()) + g.check(key).error.message;
    assert.ok(!text.includes(key), 'no key');
    for (const secret of Object.values(creds)) assert.ok(!text.includes(secret), 'no credential');
    assert.deepEqual(Object.keys(g.describe()).sort(), ['failures', 'lastAt', 'lastCode', 'retryAt', 'state']);
  });
});
