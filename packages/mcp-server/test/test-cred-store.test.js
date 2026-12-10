import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  setInjectedCredentials,
  getInjectedCredentials,
  clearInjectedCredentials,
  armPushGrace,
  waitForPushGrace,
} from '../src/daemon/cred-store.js';
import { keepEventLoopAlive } from './keep-alive.js';

keepEventLoopAlive();

/**
 * In-memory injected credential store (SECURITY-CRITICAL): the daemon's runtime
 * credential channel. These tests assert the set/get/clear contract and that
 * the store returns COPIES (mutating a get() result never corrupts the store).
 */

describe('cred-store', () => {
  afterEach(() => clearInjectedCredentials());

  it('starts empty (getInjectedCredentials returns null)', () => {
    clearInjectedCredentials();
    assert.equal(getInjectedCredentials(), null);
  });

  it('set → get round-trips every field', () => {
    const creds = {
      authMode: 'byo',
      cookie: 'brw=1; __Host-airtable-session=abc',
      csrf: 'CSRF-1',
      email: 'user@example.com',
      password: 'hunter2',
      totpSecret: 'JBSWY3DPEHPK3PXP',
    };
    setInjectedCredentials(creds);
    assert.deepEqual(getInjectedCredentials(), creds);
  });

  it('clear nulls the store', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    assert.ok(getInjectedCredentials());
    clearInjectedCredentials();
    assert.equal(getInjectedCredentials(), null);
  });

  it('a later set replaces the previous credentials wholesale', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=first' });
    setInjectedCredentials({ authMode: 'direct-login', email: 'e@x.com', password: 'p' });
    const out = getInjectedCredentials();
    assert.equal(out.authMode, 'direct-login');
    assert.equal(out.email, 'e@x.com');
    assert.equal(out.cookie, undefined); // not carried over from the first set
  });

  it('set stores a copy — mutating the caller object does not reach the store', () => {
    const input = { authMode: 'byo', cookie: 'brw=orig' };
    setInjectedCredentials(input);
    input.cookie = 'brw=TAMPERED';
    assert.equal(getInjectedCredentials().cookie, 'brw=orig');
  });

  it('get returns a copy — mutating the result does not corrupt the store', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=orig' });
    const first = getInjectedCredentials();
    first.cookie = 'brw=TAMPERED';
    assert.equal(getInjectedCredentials().cookie, 'brw=orig');
  });

  it('null / undefined / non-object clears the store', () => {
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    setInjectedCredentials(null);
    assert.equal(getInjectedCredentials(), null);

    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    setInjectedCredentials(undefined);
    assert.equal(getInjectedCredentials(), null);

    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    setInjectedCredentials('not-an-object');
    assert.equal(getInjectedCredentials(), null);
  });
});

/**
 * Push grace window: a freshly started daemon has no credentials for the ~1 s
 * until the editor extension notices its lockfile and pushes them. A tool call
 * landing in that gap waits for the push instead of failing.
 */
describe('cred-store push grace', () => {
  afterEach(() => clearInjectedCredentials());

  /** Resolves with elapsed ms once the promise settles. */
  async function timed(promise) {
    const t0 = Date.now();
    await promise;
    return Date.now() - t0;
  }

  it('never armed -> resolves immediately', async () => {
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('armed 5 s, credentials injected after 50 ms -> resolves at the push, not at 5 s', async () => {
    armPushGrace(5000);
    setTimeout(() => setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' }), 50);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms >= 30 && ms < 1000, `resolved after ${ms} ms`);
  });

  it('armed 150 ms, nothing injected -> resolves when the window ends', async () => {
    armPushGrace(150);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms >= 120 && ms < 1000, `resolved after ${ms} ms`);
  });

  it('armed, credentials already injected -> immediate', async () => {
    armPushGrace(5000);
    setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' });
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('window already ended -> immediate', async () => {
    armPushGrace(20);
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('several concurrent waiters all resolve on one push', async () => {
    armPushGrace(5000);
    setTimeout(() => setInjectedCredentials({ authMode: 'byo', cookie: 'brw=1' }), 50);
    const ms = await timed(Promise.all([waitForPushGrace(), waitForPushGrace(), waitForPushGrace()]));
    assert.ok(ms < 1000, `resolved after ${ms} ms`);
  });

  it('a set that clears the store (null) does not release waiters early', async () => {
    armPushGrace(150);
    setTimeout(() => setInjectedCredentials(null), 30);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms >= 120, `resolved after ${ms} ms`);
  });

  it('clearInjectedCredentials also clears the grace state', async () => {
    armPushGrace(5000);
    clearInjectedCredentials();
    assert.ok(await timed(waitForPushGrace()) < 250);
  });

  it('arming again replaces the window', async () => {
    armPushGrace(5000);
    armPushGrace(100);
    const ms = await timed(waitForPushGrace());
    assert.ok(ms < 1000, `resolved after ${ms} ms`);
  });
});
