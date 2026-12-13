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
  CHALLENGED_LATCH_AT,
  MAX_LATCHED_KEYS,
  TRANSIENT_SENT_BASE_MS,
  TRANSIENT_SENT_FACTOR,
} from '../src/login-guard.js';
import { challengeAdvice } from '../src/challenge-advice.js';
import * as budgetModule from '../src/login-budget.js';
import { createLoginBudget, readLoginBudgetState, BUDGET_MAX, BUDGET_WINDOW_MS, budgetPath } from '../src/login-budget.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
const sent = (err, passwordSent = true) => Object.assign(err, { passwordSent });
const rejected = () => sent(failure('rejected', 'DIRECT_LOGIN_BAD_CREDENTIALS', 'DIRECT_LOGIN_BAD_CREDENTIALS: email/password rejected (status 200)'));
const challenged = () => sent(failure('challenged', 'DIRECT_LOGIN_CHALLENGED'));
// A transient failure BEFORE the password POST (the fast schedule), and one AFTER it (the slow one).
const transient = (code = 'DIRECT_LOGIN_NETWORK', message = 'DIRECT_LOGIN_NETWORK: could not reach Airtable to log in (ECONNREFUSED).') => sent(failure('transient', code, message), false);
const transientSent = (code = 'DIRECT_LOGIN_RATE_LIMITED', message = 'DIRECT_LOGIN_RATE_LIMITED: Airtable rate-limited the login request (status 429).') => sent(failure('transient', code, message), true);

describe('credentialKey', () => {
  it('is a 64-hex key, the same for the same input within the process', () => {
    const input = { email: 'a@example.test', password: 'pw', totpSecret: 'TOTP' };
    const key = credentialKey(input);
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(credentialKey({ ...input }), key);
    assert.notEqual(credentialKey({ ...input, password: 'pw2' }), key);
  });

  it('is NOT a plain sha256 of the input: a leaked key cannot be used to test password guesses', () => {
    const plain = crypto.createHash('sha256').update('a@example.test\0pw\0TOTP').digest('hex');
    assert.notEqual(credentialKey({ email: 'a@example.test', password: 'pw', totpSecret: 'TOTP' }), plain);
  });

  it('is keyed per process: a second instance of the module (a restart) derives a different key for the same input', async () => {
    const input = { email: 'a@example.test', password: 'pw', totpSecret: 'TOTP' };
    // A query string gives the loader a separate module instance, so a separate process secret.
    const fresh = await import(`../src/login-guard.js?second-instance=${Date.now()}`);
    assert.notEqual(fresh.credentialKey, credentialKey, 'really a second instance');
    assert.match(fresh.credentialKey(input), /^[0-9a-f]{64}$/);
    assert.notEqual(fresh.credentialKey(input), credentialKey(input));
    assert.equal(fresh.credentialKey(input), fresh.credentialKey({ ...input }), 'but stable inside it');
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
      'Do not retry: ask the user to check their Airtable email, password and 2FA secret, and to save them again in the Airtable Formula extension or with the airtable-user-mcp credentials command.',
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
  it('cools down 15 min, doubling per consecutive challenge (15, 30, 60, 120), and latches on the 5th', () => {
    assert.equal(CHALLENGED_BASE_MS, 15 * MINUTE);
    assert.equal(CHALLENGED_MAX_MS, 120 * MINUTE);
    assert.equal(CHALLENGED_LATCH_AT, 5);
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    for (const minutes of [15, 30, 60, 120]) {
      g.recordFailure(KEY, challenged());
      c.advance(minutes * MINUTE - 1);
      assert.equal(g.check(KEY).allowed, false, `still cooling at ${minutes} min - 1 ms`);
      c.advance(1);
      assert.equal(g.check(KEY).allowed, true, `open at ${minutes} min`);
    }
    g.recordFailure(KEY, challenged());           // the 5th consecutive challenge
    for (const wait of [0, 3 * 60 * MINUTE, 24 * 60 * MINUTE]) {
      c.advance(wait);
      const v = g.check(KEY);
      assert.equal(v.allowed, false, 'latched for good');
      assert.equal(v.error.code, 'LOGIN_CHALLENGED');
      assert.match(v.error.message, / No further attempts will be made automatically\. Do not retry: tell the user that Airtable is challenging logins from this machine; signing in to Airtable in a browser on the same network, or switching to AIRTABLE_AUTH_MODE=browser, usually clears it\.$/);
      assert.doesNotMatch(v.error.message, /Next automatic attempt after/);
    }
    assert.deepEqual(
      { state: g.describe().state, retryAt: g.describe().retryAt },
      { state: 'challenged', retryAt: null },
    );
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
      challengeAdvice(undefined, { command: false }),
    );
    assert.match(v.error.message, /restarting the server does not shorten the wait/);
    assert.doesNotMatch(v.error.message, /retry with/i);
  });

  it('the NO_CSRF challenge case is a challenge too', () => {
    const g = new LoginGuard({ now: clock().now });
    g.recordFailure(KEY, failure('challenged', 'DIRECT_LOGIN_NO_CSRF'));
    assert.equal(g.check(KEY).error.code, 'LOGIN_CHALLENGED');
  });
});

describe('LoginGuard — transient', () => {
  it('backs off 2 s doubling to a 30 minute cap, never latched', () => {
    assert.equal(TRANSIENT_BASE_MS, 2 * SECOND);
    assert.equal(TRANSIENT_MAX_MS, 30 * MINUTE);
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    const waits = [2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 1800, 1800, 1800];
    for (const seconds of waits) {
      g.recordFailure(KEY, transient());
      c.advance(seconds * SECOND - 1);
      assert.equal(g.check(KEY).allowed, false, `closed at ${seconds} s - 1 ms`);
      c.advance(1);
      assert.equal(g.check(KEY).allowed, true, `open at ${seconds} s`);
    }
  });

  it('after the password was sent: 30 s, then x4 each time, capped at 30 minutes (30 s, 2 min, 8 min, 30 min)', () => {
    assert.equal(TRANSIENT_SENT_BASE_MS, 30 * SECOND);
    assert.equal(TRANSIENT_SENT_FACTOR, 4);
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    for (const seconds of [30, 120, 480, 1800, 1800, 1800]) {
      g.recordFailure(KEY, transientSent());
      c.advance(seconds * SECOND - 1);
      assert.equal(g.check(KEY).allowed, false, `closed at ${seconds} s - 1 ms`);
      c.advance(1);
      assert.equal(g.check(KEY).allowed, true, `open at ${seconds} s`);
    }
  });

  it('LOGIN_BACKOFF text names the code and the cause', () => {
    const g = new LoginGuard({ now: clock().now });
    g.recordFailure(KEY, transientSent());
    const v = g.check(KEY);
    assert.equal(v.error.code, 'LOGIN_BACKOFF');
    assert.equal(
      v.error.message,
      'LOGIN_BACKOFF: could not complete the Airtable login (DIRECT_LOGIN_RATE_LIMITED: Airtable rate-limited the login request (status 429).). ' +
      'This looks temporary (network, rate limit or an Airtable error); next automatic attempt in 30 s.',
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
      'Do not retry: ask the user to fix that and save the credentials again.',
    );
  });

  it('does not double the full stop when the original message ends with one', () => {
    const g = new LoginGuard({ now: clock().now });
    g.recordFailure(KEY, blocked('DIRECT_LOGIN_SSO_UNSUPPORTED', 'DIRECT_LOGIN_SSO_UNSUPPORTED: this account uses SSO.'));
    assert.match(g.check(KEY).error.message, /uses SSO\. Do not retry: ask the user to fix that and save the credentials again\.$/);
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

describe('LoginGuard — an error nobody classified is treated as a rejection', () => {
  it('three spaced attempts, then latched: unknown is the safe case, not the unbounded one', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    g.recordFailure(KEY, new TypeError('something nobody expected'));
    assert.equal(g.check(KEY).error.code, 'LOGIN_BACKOFF');
    c.advance(15 * SECOND);
    g.recordFailure(KEY, new Error('again'));
    c.advance(2 * MINUTE);
    g.recordFailure(KEY, 'not even an Error');
    assert.equal(g.check(KEY).error.code, 'CREDENTIALS_REJECTED');
    assert.equal(g.describe().lastCode, 'UNKNOWN');
  });
});

describe('LoginGuard — config failures never block', () => {
  it('records them for describe() and always allows the next attempt', () => {
    const g = new LoginGuard({ now: clock().now });
    for (let i = 0; i < 20; i++) {
      g.recordFailure(KEY, failure('config', 'DIRECT_LOGIN_IMPIT_MISSING'));
      assert.deepEqual(g.check(KEY), { allowed: true });
    }
    assert.equal(g.describe().failures, 20);
    assert.equal(g.describe().lastCode, 'DIRECT_LOGIN_IMPIT_MISSING');
    assert.equal(g.describe().state, 'ok');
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

  const setKey = (i) => credentialKey({ email: `u${i}@example.test`, password: 'x' });

  it(`remembers at most ${MAX_KEYS} keys that are not latched: the one recorded longest ago is forgotten`, () => {
    assert.equal(MAX_KEYS, 8);
    const g = new LoginGuard({ now: clock().now });
    const keys = Array.from({ length: 10 }, (_, i) => setKey(i));
    for (const k of keys) g.recordFailure(k, rejected());
    assert.deepEqual(g.check(keys[0]), { allowed: true }, 'oldest evicted');
    assert.deepEqual(g.check(keys[1]), { allowed: true }, 'second oldest evicted');
    assert.equal(g.check(keys[2]).allowed, false, 'kept');
    assert.equal(g.check(keys[9]).allowed, false, 'kept');
  });

  it('touching a key again keeps it among the most recent', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    const keys = Array.from({ length: 8 }, (_, i) => setKey(i));
    for (const k of keys) g.recordFailure(k, rejected());
    c.advance(MINUTE);
    g.recordFailure(keys[0], rejected()); // now the most recent
    g.recordFailure(setKey(99), rejected()); // evicts keys[1]
    assert.equal(g.check(keys[0]).allowed, false, 'refreshed key survives');
    assert.deepEqual(g.check(keys[1]), { allowed: true }, 'the stalest was evicted');
  });

  it('a latched or blocked key is never evicted by newer failing sets', () => {
    const c = clock();
    const g = new LoginGuard({ now: c.now });
    const latched = setKey(1000);
    const blockedKey = setKey(1001);
    g.recordFailure(latched, rejected()); c.advance(15 * SECOND);
    g.recordFailure(latched, rejected()); c.advance(2 * MINUTE);
    g.recordFailure(latched, rejected());
    g.recordFailure(blockedKey, failure('blocked', 'DIRECT_LOGIN_2FA_REQUIRED'));
    for (let i = 0; i < 30; i++) g.recordFailure(setKey(i), rejected());
    c.advance(24 * 60 * MINUTE);
    assert.equal(g.check(latched).error.code, 'CREDENTIALS_REJECTED');
    assert.equal(g.check(blockedKey).error.code, 'LOGIN_BLOCKED');
    assert.deepEqual(g.check(setKey(0)), { allowed: true }, 'ordinary keys are still bounded');
  });

  it(`keeps up to ${MAX_LATCHED_KEYS} latched keys, then forgets the oldest of them`, () => {
    assert.equal(MAX_LATCHED_KEYS, 64);
    const g = new LoginGuard({ now: clock().now });
    for (let i = 0; i < 66; i++) g.recordFailure(setKey(i), failure('blocked', 'DIRECT_LOGIN_SSO_UNSUPPORTED'));
    assert.deepEqual(g.check(setKey(0)), { allowed: true });
    assert.deepEqual(g.check(setKey(1)), { allowed: true });
    assert.equal(g.check(setKey(2)).allowed, false);
    assert.equal(g.check(setKey(65)).allowed, false);
  });
});

describe('credentialKey — trivial variants do not buy a fresh budget', () => {
  const base = { email: 'user@example.test', password: 'Not-A-Real-Password', totpSecret: 'JBSWY3DPEHPK3PXP' };
  it('trims and lowercases the email', () => {
    assert.equal(credentialKey({ ...base, email: '  User@Example.TEST ' }), credentialKey(base));
  });
  it('removes spaces and dashes from the TOTP secret and uppercases it', () => {
    assert.equal(credentialKey({ ...base, totpSecret: 'jbsw y3dp-ehpk 3pxp' }), credentialKey(base));
  });
  it('uses the password exactly as given', () => {
    assert.notEqual(credentialKey({ ...base, password: 'not-a-real-password' }), credentialKey(base));
    assert.notEqual(credentialKey({ ...base, password: 'Not-A-Real-Password ' }), credentialKey(base));
    assert.notEqual(credentialKey({ ...base, password: ' Not-A-Real-Password' }), credentialKey(base));
  });
  it('still tells real differences apart', () => {
    assert.notEqual(credentialKey({ ...base, email: 'other@example.test' }), credentialKey(base));
    assert.notEqual(credentialKey({ ...base, totpSecret: 'JBSWY3DPEHPK3PXQ' }), credentialKey(base));
    assert.notEqual(credentialKey({ ...base, totpSecret: null }), credentialKey(base));
  });
});

// ─── the persisted, credential-free budget ───────────────────

/** A budget on an in-memory store, same rules as the file-backed one. */
function memoryBudget(c, store = { state: { rejected: [], notBefore: null }, read() { return this.state; }, write(next) { this.state = next; } }) {
  return { store, budget: createLoginBudget({ now: c.now, store }) };
}

describe('LoginGuard + login budget: at most 5 failed password submissions per hour', () => {
  const keyN = (i) => credentialKey({ email: `u${i}@example.test`, password: 'x' });
  const blockedSent = () => sent(failure('blocked', 'DIRECT_LOGIN_2FA_REQUIRED'));
  const unknownSent = () => new TypeError('nobody classified this');

  it('the numbers', () => {
    assert.equal(BUDGET_MAX, 5);
    assert.equal(BUDGET_WINDOW_MS, 60 * MINUTE);
  });

  it('five failures with the password sent, of ANY kind, exhaust it for every credential set: LOGIN_BUDGET_EXHAUSTED with the exact text', () => {
    const c = clock();
    const { budget } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    const first = c.t;
    const errs = [rejected(), blockedSent(), challenged(), transientSent(), unknownSent()];
    errs.forEach((err, i) => { g.recordFailure(keyN(i), err); c.advance(MINUTE); });

    const v = g.check(keyN(50));
    assert.equal(v.allowed, false);
    assert.equal(v.error.code, 'LOGIN_BUDGET_EXHAUSTED');
    assert.equal(
      v.error.message,
      'LOGIN_BUDGET_EXHAUSTED: 5 Airtable login attempts from this machine failed in the last hour. ' +
      `No further attempts will be made before ${new Date(first + 60 * MINUTE).toISOString()}, to protect the account from a lockout; nothing lifts this earlier. ` +
      'Do not retry: tell the user, and ask them to check their saved credentials in the meantime.',
    );
  });

  it('four is still fine', () => {
    const c = clock();
    const { budget } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    for (let i = 0; i < 4; i++) g.recordFailure(keyN(i), rejected());
    assert.deepEqual(g.check(keyN(50)), { allowed: true });
  });

  it('the window slides: one hour after the oldest failure a slot opens', () => {
    const c = clock();
    const { budget } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    const first = c.t;
    for (let i = 0; i < 5; i++) { g.recordFailure(keyN(i), rejected()); c.advance(MINUTE); }
    c.t = first + 60 * MINUTE - 1;
    assert.equal(g.check(keyN(50)).error.code, 'LOGIN_BUDGET_EXHAUSTED');
    c.t = first + 60 * MINUTE;
    assert.deepEqual(g.check(keyN(50)), { allowed: true });
    g.recordFailure(keyN(50), rejected());          // back to 5 in the window
    const v = g.check(keyN(51));
    assert.equal(v.error.code, 'LOGIN_BUDGET_EXHAUSTED');
    assert.ok(v.error.message.includes(new Date(first + MINUTE + 60 * MINUTE).toISOString()));
  });

  it('a failure BEFORE the password was sent (passwordSent: false) and a config failure spend nothing (a challenge only persists its wait, see below)', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    for (let i = 0; i < 10; i++) {
      g.recordFailure(keyN(i), sent(failure('rejected', 'DIRECT_LOGIN_X'), false));
      g.recordFailure(keyN(i), sent(failure('blocked', 'DIRECT_LOGIN_SSO_UNSUPPORTED'), false));
      g.recordFailure(keyN(i), transient());
      g.recordFailure(keyN(i), failure('config', 'DIRECT_LOGIN_IMPIT_MISSING'));
    }
    assert.deepEqual(store.state, { rejected: [], notBefore: null });
    // A challenge before the password adds no timestamp either (the hourly count stays "failed password submissions").
    g.recordFailure(keyN(99), sent(failure('challenged', 'DIRECT_LOGIN_NO_CSRF'), false));
    assert.deepEqual(store.state.rejected, []);
  });

  it('a success does NOT give attempts back', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    for (let i = 0; i < 5; i++) g.recordFailure(keyN(i), rejected());
    g.recordSuccess(keyN(50));
    assert.equal(store.state.rejected.length, 5);
    assert.equal(g.check(keyN(51)).error.code, 'LOGIN_BUDGET_EXHAUSTED');
  });

  it('reset() forgets the in-memory keys and nothing else', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    for (let i = 0; i < 5; i++) g.recordFailure(keyN(i), rejected());
    g.recordFailure(KEY, blockedSent());
    g.reset();
    assert.equal(store.state.rejected.length, 6);
    assert.equal(g.describe().state, 'ok');
    assert.equal(g.check(KEY).error.code, 'LOGIN_BUDGET_EXHAUSTED', 'only the budget stands now');
    assert.equal(budgetModule.clearLoginBudget, undefined, 'nothing exports a way to clear the log');
  });

  it('a transient or challenged failure with the password sent persists a cooldown that ANOTHER process honours', () => {
    const c = clock();
    const first = memoryBudget(c);
    const g1 = new LoginGuard({ now: c.now, budget: first.budget });
    g1.recordFailure(keyN(1), transientSent());
    assert.equal(first.store.state.notBefore, c.t + 30 * SECOND);

    // A "restarted process": a new guard over the same store.
    const g2 = new LoginGuard({ now: c.now, budget: createLoginBudget({ now: c.now, store: first.store }) });
    const v = g2.check(keyN(2));
    assert.equal(v.allowed, false);
    assert.equal(v.error.code, 'LOGIN_BACKOFF');
    assert.equal(
      v.error.message,
      'LOGIN_BACKOFF: an earlier Airtable login attempt from this machine did not succeed (a rate limit, a server error or a challenge). ' +
      `Next automatic attempt after ${new Date(c.t + 30 * SECOND).toISOString()}; no request was sent now.`,
    );
    c.advance(30 * SECOND - 1);
    assert.equal(g2.check(keyN(2)).allowed, false);
    c.advance(1);
    assert.deepEqual(g2.check(keyN(2)), { allowed: true });

    // A challenge: 15 minutes.
    const second = memoryBudget(c);
    new LoginGuard({ now: c.now, budget: second.budget }).recordFailure(keyN(3), challenged());
    assert.equal(second.store.state.notBefore, c.t + 15 * MINUTE);
  });

  it('only transient and challenged failures set a cooldown; the later notBefore wins', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    g.recordFailure(keyN(1), rejected());
    g.recordFailure(keyN(2), blockedSent());
    assert.equal(store.state.notBefore, null);
    g.recordFailure(keyN(3), challenged());                 // +15 min
    const long = store.state.notBefore;
    g.recordFailure(keyN(4), transientSent());              // +30 s: must not shorten it
    assert.equal(store.state.notBefore, long);
  });

  it('a latched challenge persists the longest cooldown', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    for (let i = 0; i < 5; i++) { g.recordFailure(KEY, challenged()); c.advance(2 * 60 * MINUTE); }
    assert.ok(store.state.notBefore >= c.t - 2 * 60 * MINUTE + 2 * 60 * MINUTE - 1, 'two hours from the fifth');
  });

  it('a key that is latched keeps its own, more specific message even when the budget is also exhausted', () => {
    const c = clock();
    const { budget } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    for (let i = 0; i < 3; i++) { g.recordFailure(KEY, rejected()); c.advance(3 * MINUTE); }
    for (let i = 0; i < 3; i++) g.recordFailure(keyN(i), rejected());
    assert.equal(g.check(KEY).error.code, 'CREDENTIALS_REJECTED');
  });

  it('no guard text teaches a model to defeat the limit: no restart, no command line, no "unchanged"', () => {
    const c = clock();
    const { budget } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    const messages = [];
    for (let i = 0; i < 5; i++) g.recordFailure(keyN(i), rejected());
    messages.push(g.check(keyN(50)).error.message, g.check(keyN(0)).error.message);
    for (let i = 0; i < 3; i++) { g.recordFailure(KEY, rejected()); c.advance(3 * MINUTE); }
    messages.push(g.check(KEY).error.message);
    g.recordFailure(OTHER, blockedSent());
    messages.push(g.check(OTHER).error.message);
    for (let i = 0; i < 5; i++) g.recordFailure(keyN(100), challenged());
    messages.push(g.check(keyN(100)).error.message);
    g.recordFailure(keyN(101), transientSent());
    messages.push(g.check(keyN(101)).error.message);
    for (const m of messages) {
      assert.doesNotMatch(m, /restart/i);
      assert.doesNotMatch(m, /unchanged/i);
      assert.doesNotMatch(m, /npx |airtable-user-mcp credentials (set|clear)/i, 'no command line');
    }
    assert.match(messages[2], /airtable-user-mcp credentials command/, 'the CLI is named, never spelled out');
  });
});

describe('login-budget file: readLoginBudgetState and the stored shape', () => {
  let dir;
  const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'at-budget-'));
  const file = () => budgetPath(dir);
  it('is empty with no file, and with a corrupt or wrong-shaped one', () => {
    dir = mk();
    const c = clock();
    const empty = { recentFailures: 0, exhaustedUntil: null, notBefore: null, notBeforeKind: null };
    assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), empty);
    for (const junk of ['not json {{{', '[]', '{"v":2,"rejected":[1]}', '{"v":1,"rejected":"x"}', '{"v":1}']) {
      fs.writeFileSync(file(), junk);
      assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), empty, junk);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports the recent failures, the exhaustion time and the cooldown, as ISO strings', () => {
    dir = mk();
    const c = clock();
    const budget = createLoginBudget({ configDir: dir, now: c.now });
    const t0 = c.t;
    budget.record();
    assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), { recentFailures: 1, exhaustedUntil: null, notBefore: null, notBeforeKind: null });
    c.advance(MINUTE);
    budget.record({ cooldownUntil: c.t + 15 * MINUTE });
    assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), {
      recentFailures: 2, exhaustedUntil: null, notBefore: new Date(c.t + 15 * MINUTE).toISOString(), notBeforeKind: null,
    });
    for (let i = 0; i < 3; i++) { c.advance(MINUTE); budget.record(); }
    assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), {
      recentFailures: 5, exhaustedUntil: new Date(t0 + 60 * MINUTE).toISOString(), notBefore: new Date(t0 + MINUTE + 15 * MINUTE).toISOString(), notBeforeKind: null,
    });
    // Time passes: the cooldown is over, then the window empties.
    c.t = t0 + 20 * MINUTE;
    assert.equal(readLoginBudgetState({ configDir: dir, now: c.now }).notBefore, null);
    c.t = t0 + 60 * MINUTE;
    assert.deepEqual(
      { n: readLoginBudgetState({ configDir: dir, now: c.now }).recentFailures, until: readLoginBudgetState({ configDir: dir, now: c.now }).exhaustedUntil },
      { n: 4, until: null },
    );
    c.t = t0 + 125 * MINUTE;
    assert.equal(readLoginBudgetState({ configDir: dir, now: c.now }).recentFailures, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('the file holds { v, rejected: [timestamps], notBefore } and nothing else; mode 0600; an old file without notBefore still loads', () => {
    dir = mk();
    const c = clock();
    const budget = createLoginBudget({ configDir: dir, now: c.now });
    budget.record({ cooldownUntil: c.t + SECOND });
    const parsed = JSON.parse(fs.readFileSync(file(), 'utf8'));
    assert.deepEqual(Object.keys(parsed).sort(), ['notBefore', 'rejected', 'v']);
    assert.equal(parsed.v, 1);
    assert.ok(parsed.rejected.every((n) => Number.isFinite(n)));
    assert.ok(Number.isFinite(parsed.notBefore));
    if (process.platform !== 'win32') assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
    fs.writeFileSync(file(), JSON.stringify({ v: 1, rejected: [c.t - MINUTE] }));
    assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), { recentFailures: 1, exhaustedUntil: null, notBefore: null, notBeforeKind: null });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is callable the way doctor and `credentials status` call it: now as a number, configDir optional, never throws, never touches the file', () => {
    dir = mk();
    const t = 1_700_000_000_000;
    const budget = createLoginBudget({ configDir: dir, now: () => t });
    budget.record({ cooldownUntil: t + 10 * MINUTE });
    const before = fs.readFileSync(file(), 'utf8');
    const mtime = fs.statSync(file()).mtimeMs;
    const state = readLoginBudgetState({ configDir: dir, now: t + MINUTE });             // a NUMBER
    assert.deepEqual(state, { recentFailures: 1, exhaustedUntil: null, notBefore: new Date(t + 10 * MINUTE).toISOString(), notBeforeKind: null });
    assert.equal(readLoginBudgetState({ configDir: dir, now: t + 11 * MINUTE }).notBefore, null, 'a past cooldown is null');
    assert.equal(fs.readFileSync(file(), 'utf8'), before);
    assert.equal(fs.statSync(file()).mtimeMs, mtime);
    // No file, no directory, garbage arguments: the empty state, and nothing is created.
    const missing = path.join(dir, 'does', 'not', 'exist');
    assert.deepEqual(readLoginBudgetState({ configDir: missing, now: t }), { recentFailures: 0, exhaustedUntil: null, notBefore: null, notBeforeKind: null });
    assert.equal(fs.existsSync(missing), false);
    assert.doesNotThrow(() => readLoginBudgetState({ configDir: dir, now: 'garbage' }));
    assert.doesNotThrow(() => readLoginBudgetState({ configDir: dir }));
    const savedHome = process.env.AIRTABLE_USER_MCP_HOME;
    process.env.AIRTABLE_USER_MCP_HOME = dir;                // the default dir is the home dir: keep it a temp one
    try {
      assert.equal(readLoginBudgetState({ now: t + MINUTE }).recentFailures, 1);
      assert.doesNotThrow(() => readLoginBudgetState());
    } finally {
      if (savedHome === undefined) delete process.env.AIRTABLE_USER_MCP_HOME; else process.env.AIRTABLE_USER_MCP_HOME = savedHome;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a failed write never throws', () => {
    dir = mk();
    fs.mkdirSync(file());                                   // a directory where the file should be
    const budget = createLoginBudget({ configDir: dir, now: clock().now });
    assert.doesNotThrow(() => budget.record({ cooldownUntil: Date.now() + 1000 }));
    fs.rmSync(dir, { recursive: true, force: true });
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

// ─── a challenge always persists its wait (task G1) ──────────

describe('a bot-protection challenge persists its wait whether or not the password went out', () => {
  const noCsrf = () => sent(failure('challenged', 'DIRECT_LOGIN_NO_CSRF', 'DIRECT_LOGIN_NO_CSRF: Airtable\'s bot protection answered GET /login with a challenge page.'), false);
  const keyN = (i) => credentialKey({ email: `u${i}@example.test`, password: 'x' });

  it('REPRODUCTION: a challenge on GET /login (no password sent) is honoured by a NEW process, with the challenged wording, and the hourly count stays 0', () => {
    const c = clock();
    const first = memoryBudget(c);
    new LoginGuard({ now: c.now, budget: first.budget }).recordFailure(KEY, noCsrf());
    assert.equal(first.store.state.notBefore, c.t + 15 * MINUTE, 'the wait is persisted');
    assert.deepEqual(first.store.state.rejected, [], 'no timestamp: nothing was sent that counts');

    // A restarted daemon: a new guard (empty memory) over the same store.
    const g2 = new LoginGuard({ now: c.now, budget: createLoginBudget({ now: c.now, store: first.store }) });
    const v = g2.check(OTHER);
    assert.equal(v.allowed, false);
    assert.equal(v.error.code, 'LOGIN_BACKOFF');
    const until = new Date(c.t + 15 * MINUTE).toISOString();
    assert.match(v.error.message, /bot protection/);
    assert.match(v.error.message, /challenged/);
    assert.ok(v.error.message.includes(until), 'names when the next automatic attempt may be made');
    assert.match(v.error.message, /no request was sent now/);
    assert.match(v.error.message, /restarting the server does not shorten the wait/i);
    assert.doesNotMatch(v.error.message, /retry with|saving the credentials|save the credentials again/i);
    assert.equal(createLoginBudget({ now: c.now, store: first.store }).count(), 0, 'the hourly count is still 0');
    c.advance(15 * MINUTE);
    assert.deepEqual(g2.check(OTHER), { allowed: true });
  });

  it('a challenge WITH the password sent: count +1, wait persisted, kind stored', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    new LoginGuard({ now: c.now, budget }).recordFailure(KEY, challenged());
    assert.equal(store.state.rejected.length, 1);
    assert.equal(store.state.notBefore, c.t + 15 * MINUTE);
    assert.equal(store.state.notBeforeKind, 'challenged');
    assert.equal(budget.notBeforeKind(), 'challenged');
  });

  it('a transient failure BEFORE the password stays in memory only; one after it persists with its own kind', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    g.recordFailure(KEY, transient());
    assert.deepEqual(store.state, { rejected: [], notBefore: null });
    g.recordFailure(OTHER, transientSent());
    assert.equal(store.state.notBefore, c.t + 30 * SECOND);
    assert.equal(store.state.notBeforeKind, 'transient');
  });

  it('rejected and blocked failures before the password still persist nothing', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    g.recordFailure(keyN(1), sent(failure('rejected', 'DIRECT_LOGIN_X'), false));
    g.recordFailure(keyN(2), sent(failure('blocked', 'DIRECT_LOGIN_SSO_UNSUPPORTED'), false));
    assert.deepEqual(store.state, { rejected: [], notBefore: null });
  });

  it('a latched challenge before the password persists the longest wait; the kind follows the later wait', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    g.recordFailure(keyN(1), transientSent());               // +30 s, transient
    assert.equal(store.state.notBeforeKind, 'transient');
    g.recordFailure(keyN(2), noCsrf());                      // +15 min: later, so challenged wins
    assert.equal(store.state.notBeforeKind, 'challenged');
    const long = store.state.notBefore;
    g.recordFailure(keyN(3), transientSent());               // +30 s: must not shorten it or change its kind
    assert.equal(store.state.notBefore, long);
    assert.equal(store.state.notBeforeKind, 'challenged');
    const counted = store.state.rejected.length;               // the two transient failures above sent the password
    for (let i = 0; i < 5; i++) g.recordFailure(keyN(50), noCsrf());
    assert.equal(store.state.rejected.length, counted, 'challenges before the password add no timestamp');
  });

  it('the guard texts for a challenged wait never promise that saving credentials lifts it and never tell a model to retry', () => {
    const c = clock();
    const { budget } = memoryBudget(c);
    const g = new LoginGuard({ now: c.now, budget });
    g.recordFailure(KEY, noCsrf());
    const inMemory = g.check(KEY).error.message;
    const persisted = new LoginGuard({ now: c.now, budget }).check(OTHER).error.message;
    for (const m of [inMemory, persisted]) {
      assert.doesNotMatch(m, /retry with|retry (now|again)|saving|save (them|the credentials)/i, m);
    }
  });
});

describe('login budget: the cooldown-only operation and the kind word', () => {
  it('setCooldown moves notBefore later only, adds no timestamp, and has no counterpart that clears', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    budget.setCooldown({ cooldownUntil: c.t + 10 * MINUTE, kind: 'challenged' });
    assert.deepEqual(store.state, { rejected: [], notBefore: c.t + 10 * MINUTE, notBeforeKind: 'challenged' });
    budget.setCooldown({ cooldownUntil: c.t + 5 * MINUTE, kind: 'transient' });   // earlier: ignored
    assert.deepEqual(store.state, { rejected: [], notBefore: c.t + 10 * MINUTE, notBeforeKind: 'challenged' });
    budget.setCooldown({ cooldownUntil: c.t + 20 * MINUTE, kind: 'transient' });  // later: wins, with its kind
    assert.deepEqual(store.state, { rejected: [], notBefore: c.t + 20 * MINUTE, notBeforeKind: 'transient' });
    budget.setCooldown({});                                                        // nothing to move
    budget.setCooldown({ cooldownUntil: NaN, kind: 'challenged' });
    assert.equal(store.state.notBefore, c.t + 20 * MINUTE);
    assert.equal(budget.count(), 0);
    assert.equal(budgetModule.clearLoginBudget, undefined);
    assert.equal(budget.clear, undefined);
  });

  it('record() keeps a standing wait and its kind when it has no later one; an unknown kind word is not stored', () => {
    const c = clock();
    const { budget, store } = memoryBudget(c);
    budget.setCooldown({ cooldownUntil: c.t + 10 * MINUTE, kind: 'challenged' });
    budget.record();
    assert.equal(store.state.notBefore, c.t + 10 * MINUTE);
    assert.equal(store.state.notBeforeKind, 'challenged');
    assert.equal(store.state.rejected.length, 1);
    const other = memoryBudget(c);
    other.budget.setCooldown({ cooldownUntil: c.t + MINUTE, kind: 'anything\nelse with a secret' });
    assert.equal(other.store.state.notBefore, c.t + MINUTE);
    assert.ok(!('notBeforeKind' in other.store.state) || other.store.state.notBeforeKind == null);
  });

  it('a notBefore more than 3 h ahead is not trusted, and neither is its kind; an expired wait has no kind', () => {
    const c = clock();
    const { budget } = memoryBudget(c, { state: { rejected: [], notBefore: c.t + 4 * 60 * MINUTE, notBeforeKind: 'challenged' }, read() { return this.state; }, write(n) { this.state = n; } });
    assert.equal(budget.notBefore(), null);
    assert.equal(budget.notBeforeKind(), null);
    const ok = memoryBudget(c, { state: { rejected: [], notBefore: c.t + MINUTE, notBeforeKind: 'challenged' }, read() { return this.state; }, write(n) { this.state = n; } });
    assert.equal(ok.budget.notBeforeKind(), 'challenged');
    c.advance(MINUTE);
    assert.equal(ok.budget.notBeforeKind(), null);
  });

  it('file: the kind is one word next to notBefore; an old file without it loads; readLoginBudgetState returns it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'at-budget-'));
    try {
      const c = clock();
      const file = budgetPath(dir);
      const budget = createLoginBudget({ configDir: dir, now: c.now });
      budget.setCooldown({ cooldownUntil: c.t + 15 * MINUTE, kind: 'challenged' });
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(Object.keys(parsed).sort(), ['notBefore', 'notBeforeKind', 'rejected', 'v']);
      assert.equal(parsed.notBeforeKind, 'challenged');
      assert.deepEqual(parsed.rejected, []);
      assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), {
        recentFailures: 0, exhaustedUntil: null, notBefore: new Date(c.t + 15 * MINUTE).toISOString(), notBeforeKind: 'challenged',
      });
      fs.writeFileSync(file, JSON.stringify({ v: 1, rejected: [], notBefore: c.t + MINUTE }));      // an old file
      assert.deepEqual(readLoginBudgetState({ configDir: dir, now: c.now }), {
        recentFailures: 0, exhaustedUntil: null, notBefore: new Date(c.t + MINUTE).toISOString(), notBeforeKind: null,
      });
      assert.equal(createLoginBudget({ configDir: dir, now: c.now }).notBefore(), c.t + MINUTE);
      fs.writeFileSync(file, JSON.stringify({ v: 1, rejected: [], notBefore: c.t + MINUTE, notBeforeKind: { x: 1 } }));
      assert.equal(readLoginBudgetState({ configDir: dir, now: c.now }).notBeforeKind, null, 'only a known word is read back');
      // No wait: null kind.
      fs.writeFileSync(file, JSON.stringify({ v: 1, rejected: [c.t - MINUTE], notBefore: null, notBeforeKind: 'challenged' }));
      assert.equal(readLoginBudgetState({ configDir: dir, now: c.now }).notBeforeKind, null);
      // The empty state carries the key too.
      assert.deepEqual(readLoginBudgetState({ configDir: path.join(dir, 'missing'), now: c.now }), { recentFailures: 0, exhaustedUntil: null, notBefore: null, notBeforeKind: null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
